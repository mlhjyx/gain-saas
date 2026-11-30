"""Validate Actions topology and compare immutable Git trees using the base policy."""
import difflib
from functools import lru_cache
import json
import os
import tempfile
from itertools import product
import re
import subprocess
import sys
from pathlib import Path
import yaml


class UniqueLoader(yaml.BaseLoader):
    def construct_mapping(self, node, deep=False):
        result = super().construct_mapping(node, deep)
        if len(result) != len(node.value):
            raise ValueError('duplicate workflow key')
        return result


def read_yaml(source):
    return yaml.load(source, Loader=UniqueLoader)


REQUIRED = {'secret scan': 'secret-scan', 'build · test · contract': 'build-test', 'e2e': 'e2e'}
PROTECTED_CI_JOBS = ('classify', 'build-test', 'secret-scan', 'e2e-build', 'e2e-shard', 'e2e')
GATE_SCRIPTS = {
    'scripts/ci_integrity.py', 'scripts/e2e-gate.mjs', 'scripts/classify-ci.mjs',
    'scripts/verify-playwright-count.mjs', 'scripts/engine-call-surface.mjs',
    'scripts/check-action-pins.mjs', 'packages/engine-client/scripts/verify-pin.mjs',
    'scripts/contract_approval.py', 'docs/governance/ci-relaxation-keys.json',
    'scripts/governance-ci-relaxation.mjs', 'scripts/governance-ssh-signature.mjs',
}
PROTECTED_WORKFLOWS = {
    '.github/workflows/dual-main-patrol.yml',
    '.github/workflows/finance-crossdb.yml',
    '.github/workflows/saas-recovery-diagnostic.yml',
    '.github/workflows/real-stack-diagnostic.yml',
}
BASE_REQUIRED_PKG_SCRIPTS = {
    'test', 'lint:terms', 'lint:date', 'typecheck', 'build',
    'db:generate', 'preview', 'gen:types', 'verify:pin', 'e2e:nav',
}
LIFECYCLE_PKG_SCRIPTS = {'preinstall', 'install', 'postinstall', 'prepare'}
PM_VALUE_FLAGS = {
    '--filter', '-F', '--dir', '-C', '--prefix', '--reporter',
    '--test-pattern', '--workspace-concurrency', '--config',
}
PM_BUILTINS = {
    'install', 'i', 'add', 'remove', 'rm', 'unlink', 'link', 'exec', 'dlx',
    'create', 'store', 'cache', 'config', 'audit', 'outdated', 'list', 'ls',
    'why', 'rebuild', 'prune', 'fetch', 'patch', 'patch-commit', 'publish',
    'pack', 'init', 'setup', 'env', 'licenses', 'doctor', 'corepack',
}
POST_TEST_STEPS = {'Upload Playwright artifacts on failure'}
PLAYWRIGHT_FILTER_FIELDS = ('testDir', 'testMatch', 'testIgnore', 'grep', 'grepInvert')
VITEST_FILTER_FIELDS = ('include', 'exclude')
SHARDS = ['1', '2', '3', '4']


def inspect_values(value):
    if isinstance(value, list):
        for item in value:
            inspect_values(item)
    if isinstance(value, dict):
        if 'continue-on-error' in value:
            raise ValueError('continue-on-error is forbidden')
        ref = value.get('uses')
        if ref and not (ref.startswith('./') or re.fullmatch(r'[^@\s]+@[0-9a-f]{40}', ref)):
            raise ValueError('action must use a commit SHA')
        for child in value.values():
            inspect_values(child)


def context_names(key, job):
    name = job.get('name', key)
    if '$' + '{{' not in name:
        return [name]
    matrix = job.get('strategy', {}).get('matrix', {})
    if not isinstance(matrix, dict):
        raise ValueError('unresolved job name ' + name)
    axes = {k: v for k, v in matrix.items() if k not in ('include', 'exclude')}
    if any(not isinstance(v, list) for v in axes.values()):
        raise ValueError('unresolved matrix for ' + name)
    rows = [dict(zip(axes, values)) for values in product(*axes.values())] if axes else []
    rows.extend(matrix.get('include', []))
    names = []
    for row in rows:
        expanded = re.sub(r'\$\{\{\s*matrix\.(\w+)\s*\}\}',
                          lambda m: str(row.get(m[1], m[0])), name)
        if '$' + '{{' in expanded:
            raise ValueError('unresolved job name ' + name)
        names.append(expanded)
    if not names:
        raise ValueError('empty matrix for ' + name)
    return names


def topology(workflows):
    contexts = {name: [] for name in REQUIRED}
    for file, doc in workflows.items():
        inspect_values(doc)
        for key, job in doc['jobs'].items():
            for name in context_names(key, job):
                if name in contexts:
                    contexts[name].append((file, key))
    for name, key in REQUIRED.items():
        if contexts[name] != [('ci.yml', key)]:
            raise ValueError('missing or duplicate required context: ' + name)
    jobs = workflows['ci.yml']['jobs']
    if (sorted(jobs['e2e']['needs']) != sorted(['classify', 'build-test', 'secret-scan', 'e2e-shard'])
            or jobs['e2e']['if'] != chr(36) + '{{ always() }}'
            or 'exclude' in jobs['e2e-shard']['strategy']['matrix']
            or jobs['e2e-shard']['strategy']['matrix']['shard'] != SHARDS):
        raise ValueError('incomplete e2e aggregation')


def permission_increase(old, new):
    if old == new:
        return False
    if not isinstance(old, dict) or not isinstance(new, dict):
        return True  # Unbounded or inherited scopes cannot be compared locally.
    rank = {'none': 0, 'read': 1, 'write': 2}
    return any(value not in rank or rank[value] > rank[old.get(scope, 'none')]
               for scope, value in new.items())


def timeout_increase(old, new):
    if old == new:
        return False
    try:
        return int(new) > int(old)
    except (ValueError, TypeError):
        return True


def has_pull_request_target(doc):
    if not isinstance(doc, dict):
        return False
    on_val = doc.get('on')
    return (on_val == 'pull_request_target'
            or (isinstance(on_val, (list, dict)) and 'pull_request_target' in on_val))


def safe_cache_path(old_path, new_path):
    if not isinstance(new_path, str) or not new_path.strip():
        return False
    if new_path == old_path:
        return True
    lines = [line.strip() for line in new_path.splitlines() if line.strip()]
    return bool(lines) and all(line.startswith('~/.cache/') and '..' not in line.split('/') for line in lines)


def safe_node_version_bump(old_ver, new_ver):
    if not isinstance(old_ver, str) or not isinstance(new_ver, str):
        return False
    if not (re.fullmatch(r'\d+(?:\.\d+){0,2}', old_ver) and re.fullmatch(r'\d+(?:\.\d+){0,2}', new_ver)):
        return False
    return int(new_ver.split('.')[0]) >= int(old_ver.split('.')[0])


def step_matches(old_step, new_step):
    if old_step == new_step:
        return True
    if not isinstance(old_step, dict) or not isinstance(new_step, dict):
        return False
    old_uses = old_step.get('uses')
    if not isinstance(old_uses, str) or old_uses != new_step.get('uses'):
        return False
    old_rest = {k: v for k, v in old_step.items() if k != 'with'}
    new_rest = {k: v for k, v in new_step.items() if k != 'with'}
    if old_rest != new_rest:
        return False
    old_with = old_step.get('with')
    new_with = new_step.get('with')
    if not isinstance(old_with, dict) or not isinstance(new_with, dict):
        return False
    if re.fullmatch(r'actions/cache@[0-9a-f]{40}', old_uses):
        allowed = {'key', 'restore-keys', 'path'}
        if ({k: v for k, v in old_with.items() if k not in allowed}
                != {k: v for k, v in new_with.items() if k not in allowed}):
            return False
        key_val = new_with.get('key')
        if not isinstance(key_val, str) or not key_val.strip():
            return False
        if 'restore-keys' in new_with and not isinstance(new_with['restore-keys'], str):
            return False
        return safe_cache_path(old_with.get('path'), new_with.get('path'))
    if re.fullmatch(r'actions/setup-node@[0-9a-f]{40}', old_uses):
        if ({k: v for k, v in old_with.items() if k != 'node-version'}
                != {k: v for k, v in new_with.items() if k != 'node-version'}):
            return False
        return safe_node_version_bump(old_with.get('node-version'), new_with.get('node-version'))
    return False


def inserted_step_mutates_env_or_path(step):
    if not isinstance(step, dict):
        return True
    uses = step.get('uses')
    if isinstance(uses, str) and uses.startswith('./'):
        return True
    env = step.get('env')
    if isinstance(env, dict) and any(k in env for k in ('PATH', 'GITHUB_PATH', 'GITHUB_ENV', 'NODE_OPTIONS', 'LD_PRELOAD')):
        return True
    run_cmd = step.get('run')
    if isinstance(run_cmd, str):
        if re.search(r'\bGITHUB_(?:PATH|ENV)\b', run_cmd):
            return True
        if re.search(r'(?:^|[\s;|&(])(?:export\s+)?PATH\s*=|\b(?:os\.environ|process\.env)\b[^\n]*\bPATH\b', run_cmd):
            return True
    return False


def check_job_steps(key, old_steps, new_steps):
    if not isinstance(old_steps, list) or not isinstance(new_steps, list):
        return [key + ' invalid steps']
    problems = []
    pos = 0
    matched = {}
    for old_idx, step in enumerate(old_steps):
        while pos < len(new_steps) and not step_matches(step, new_steps[pos]):
            pos += 1
        if pos == len(new_steps):
            label = step.get('name', step.get('uses', 'step')) if isinstance(step, dict) else 'step'
            problems.append(key + ' removed or modified ' + str(label))
            return problems
        matched[old_idx] = pos
        pos += 1
    required_old = [i for i, s in enumerate(old_steps)
                    if not (isinstance(s, dict) and s.get('name') in POST_TEST_STEPS)]
    if required_old:
        cutoff = matched[required_old[-1]]
        matched_positions = set(matched.values())
        for idx in range(cutoff):
            if idx not in matched_positions and inserted_step_mutates_env_or_path(new_steps[idx]):
                label = new_steps[idx].get('name', new_steps[idx].get('uses', 'step')) if isinstance(new_steps[idx], dict) else 'step'
                problems.append(key + ' inserted step mutates PATH or environment before required checks: ' + str(label))
                break
    return problems


def workflow(before, after):
    problems = []
    if has_pull_request_target(after):
        problems.append('pull_request_target trigger is forbidden')
    # Additional PR activities preserve existing coverage. Other changes to event
    # predicates cannot be assumed equivalent (branch/path filters use glob syntax).
    old_on, new_on = before.get('on'), after.get('on')
    if old_on != new_on:
        old_pr = old_on.get('pull_request') if isinstance(old_on, dict) else None
        new_pr = new_on.get('pull_request') if isinstance(new_on, dict) else None
        widened_activities = (
            isinstance(old_pr, dict) and isinstance(new_pr, dict)
            and isinstance(old_pr.get('types'), list) and isinstance(new_pr.get('types'), list)
            and set(old_pr['types']).issubset(new_pr['types'])
            and old_on == {**new_on, 'pull_request': {**new_pr, 'types': old_pr['types']}}
        )
        if not widened_activities:
            problems.append('workflow changed event triggers')
    if permission_increase(before.get('permissions'), after.get('permissions')):
        problems.append('workflow increased permissions')
    for field in ('env', 'defaults'):
        if after.get(field) != before.get(field):
            problems.append('workflow changed ' + field)

    after_jobs = after.get('jobs') if isinstance(after.get('jobs'), dict) else {}
    for key in PROTECTED_CI_JOBS:
        old = before['jobs'].get(key)
        if not old:
            continue
        new = after_jobs.get(key, {})
        if not isinstance(new, dict):
            problems.append(key + ' invalid job')
            continue
        if permission_increase(old.get('permissions', before.get('permissions')),
                               new.get('permissions', after.get('permissions'))):
            problems.append(key + ' increased permissions')
        if timeout_increase(old.get('timeout-minutes', '360'), new.get('timeout-minutes', '360')):
            problems.append(key + ' increased timeout')
        for field in ('name', 'if', 'needs', 'strategy', 'env', 'defaults'):
            if new.get(field) != old.get(field):
                problems.append(key + ' changed ' + field)
        if key == 'secret-scan':
            # Keep the policy loader and scanner adjacent and preserve checkout inputs.
            steps = new.get('steps', [])
            old_names = [step.get('name') for step in old['steps']]
            names = [step.get('name') for step in steps] if isinstance(steps, list) else []
            loader, scanner = 'Load committed scanning policy', 'Gitleaks'
            if loader in old_names and (names.count(loader) != 1 or names.count(scanner) != 1
                                        or names.index(scanner) != names.index(loader) + 1):
                problems.append('secret-scan requires scanner immediately after policy load')
        problems.extend(check_job_steps(key, old.get('steps', []), new.get('steps', [])))
    for key, new in after_jobs.items():
        if key not in before['jobs'] and isinstance(new, dict):
            if permission_increase(before.get('permissions'), new.get('permissions', after.get('permissions'))):
                problems.append(key + ' increased permissions')
    return problems


def protected_workflow(before, after):
    if not isinstance(before, dict) or not isinstance(after, dict):
        return ['invalid workflow structure']
    problems = []
    if has_pull_request_target(after):
        problems.append('pull_request_target trigger is forbidden')
    if permission_increase(before.get('permissions'), after.get('permissions')):
        problems.append('workflow increased permissions')
    old_jobs = before.get('jobs') if isinstance(before.get('jobs'), dict) else {}
    new_jobs = after.get('jobs') if isinstance(after.get('jobs'), dict) else {}
    for key, old in old_jobs.items():
        if key not in new_jobs or not isinstance(new_jobs[key], dict):
            problems.append(key + ' removed job')
            continue
        new = new_jobs[key]
        if permission_increase(old.get('permissions', before.get('permissions')),
                               new.get('permissions', after.get('permissions'))):
            problems.append(key + ' increased permissions')
        if new.get('if') != old.get('if'):
            problems.append(key + ' changed if')
        problems.extend(check_job_steps(key, old.get('steps', []), new.get('steps', [])))
    for key, new in new_jobs.items():
        if key not in old_jobs and isinstance(new, dict):
            if permission_increase(before.get('permissions'), new.get('permissions', after.get('permissions'))):
                problems.append(key + ' increased permissions')
    return problems


def is_protected_package_json(path):
    parts = path.split('/')
    return bool(parts) and parts[-1] == 'package.json' and 'node_modules' not in parts


def is_playwright_config(path):
    return bool(re.search(r'(?:^|/)playwright(?:[.-][^/]*)?\.config\.[cm]?[jt]s$', path))


def is_vitest_config(path):
    return bool(re.search(r'(?:^|/)vitest(?:[.-][^/]*)?\.(?:config|workspace)\.[cm]?[jt]s$', path))


def parse_strict_json(text):
    def no_dups(pairs):
        out = {}
        for k, v in pairs:
            if k in out:
                raise ValueError('duplicate JSON key: ' + k)
            out[k] = v
        return out
    data = json.loads(text, object_pairs_hook=no_dups)
    if not isinstance(data, dict):
        raise ValueError('expected JSON object')
    return data


def extract_invoked_scripts(command):
    extracted = set()
    uncertain = False
    for seg in re.split(r'&&|\|\||;|\||\n', command):
        words = [w.strip('\'"') for w in seg.strip().split() if w.strip()]
        while words and re.match(r'^[A-Za-z_][A-Za-z0-9_]*=', words[0]):
            words.pop(0)
        if not words:
            continue
        if words[0] == 'eval' and any(pm in words for pm in ('pnpm', 'npm', 'yarn')):
            uncertain = True
            continue
        if words[0] not in ('pnpm', 'npm', 'yarn'):
            continue
        idx = 1
        while idx < len(words):
            tok = words[idx]
            if tok in PM_VALUE_FLAGS:
                idx += 2
            elif tok.startswith('-'):
                idx += 1
            else:
                break
        if idx >= len(words):
            continue
        sub = words[idx]
        if '$' in sub or '`' in sub:
            uncertain = True
            continue
        if sub in ('run', 'run-script'):
            idx += 1
            while idx < len(words) and words[idx].startswith('-'):
                idx += 1
            if idx >= len(words) or '$' in words[idx] or '`' in words[idx]:
                uncertain = True
            else:
                extracted.add(words[idx])
        elif sub in ('test', 't', 'tst'):
            extracted.add('test')
        elif sub in PM_BUILTINS:
            continue
        else:
            extracted.add(sub)
    return extracted, uncertain


def compute_protected_scripts(manifests, ci_doc=None):
    all_defined = set()
    for pkg in manifests.values():
        scripts = pkg.get('scripts') if isinstance(pkg, dict) else None
        if isinstance(scripts, dict):
            all_defined.update(k for k in scripts if isinstance(k, str))
    seeds = set(LIFECYCLE_PKG_SCRIPTS) | set(BASE_REQUIRED_PKG_SCRIPTS)
    if isinstance(ci_doc, dict) and isinstance(ci_doc.get('jobs'), dict):
        for job_key in PROTECTED_CI_JOBS:
            job = ci_doc['jobs'].get(job_key)
            if not isinstance(job, dict):
                continue
            for step in job.get('steps') or []:
                if isinstance(step, dict) and isinstance(step.get('run'), str):
                    ext, unc = extract_invoked_scripts(step['run'])
                    seeds.update(ext)
                    if unc:
                        seeds.update(all_defined)
    protected = set()
    queue = list(seeds)
    seen = set()
    while queue:
        name = queue.pop()
        if name in seen:
            continue
        seen.add(name)
        hooks = (name, 'pre' + name, 'post' + name)
        protected.update(hooks)
        for pkg in manifests.values():
            scripts = pkg.get('scripts') if isinstance(pkg, dict) else None
            if not isinstance(scripts, dict):
                continue
            for hook in hooks:
                cmd = scripts.get(hook)
                if not isinstance(cmd, str):
                    continue
                ext, unc = extract_invoked_scripts(cmd)
                if unc:
                    for defined in all_defined:
                        if defined not in seen:
                            queue.append(defined)
                for nxt in ext:
                    if nxt not in seen:
                        queue.append(nxt)
    return frozenset(protected)


@lru_cache(maxsize=1)
def default_protected_scripts():
    manifests = {}
    ci_doc = None
    try:
        tracked = git('ls-files', '-z').decode().split('\0')
        for path in tracked:
            if is_protected_package_json(path) and Path(path).is_file():
                try:
                    manifests[path] = parse_strict_json(Path(path).read_text())
                except (OSError, ValueError):
                    return frozenset(LIFECYCLE_PKG_SCRIPTS | BASE_REQUIRED_PKG_SCRIPTS | {'stub'})
        ci_path = Path('.github/workflows/ci.yml')
        if ci_path.is_file():
            ci_doc = read_yaml(ci_path.read_text())
    except (OSError, subprocess.SubprocessError, yaml.YAMLError, ValueError):
        return frozenset(LIFECYCLE_PKG_SCRIPTS | BASE_REQUIRED_PKG_SCRIPTS | {'stub'})
    return compute_protected_scripts(manifests, ci_doc)


def collect_range_protected_scripts(base, head):
    manifests = {}
    uncertain = False
    all_names = set()
    ci_docs = []
    for sha in (base, head):
        entries = git('ls-tree', '-r', '--name-only', '-z', sha).decode().split('\0')
        for path in entries:
            if is_protected_package_json(path):
                try:
                    pkg = parse_strict_json(git('show', f'{sha}:{path}').decode())
                    manifests[f'{sha}:{path}'] = pkg
                    if isinstance(pkg.get('scripts'), dict):
                        all_names.update(k for k in pkg['scripts'] if isinstance(k, str))
                except (subprocess.SubprocessError, UnicodeDecodeError, ValueError):
                    uncertain = True
            elif path == '.github/workflows/ci.yml':
                try:
                    ci_docs.append(read_yaml(git('show', f'{sha}:{path}').decode()))
                except (subprocess.SubprocessError, UnicodeDecodeError, yaml.YAMLError, ValueError):
                    uncertain = True
    protected = set(compute_protected_scripts(manifests, ci_docs[0] if ci_docs else None))
    for extra_ci in ci_docs[1:]:
        protected.update(compute_protected_scripts(manifests, extra_ci))
    if uncertain:
        protected.update(all_names)
    return frozenset(protected)


def compare_workspace_manifest(before, after):
    if after is None:
        return ['deleted pnpm-workspace.yaml']
    try:
        new_doc = read_yaml(after)
        old_doc = read_yaml(before) if before is not None else {}
    except (yaml.YAMLError, ValueError):
        return ['unparseable pnpm-workspace.yaml']
    if not isinstance(new_doc, dict) or not isinstance(old_doc, dict):
        return ['unparseable pnpm-workspace.yaml']
    if before is None:
        return []
    problems = []
    for field in ('packages', 'allowBuilds'):
        if new_doc.get(field) != old_doc.get(field):
            problems.append('pnpm-workspace.yaml changed ' + field)
    return problems


def compare_package_json(before, after, protected_scripts=None):
    protected = default_protected_scripts() if protected_scripts is None else protected_scripts
    if after is None:
        if before is None:
            return []
        try:
            old_pkg = parse_strict_json(before)
        except ValueError:
            return ['unparseable package.json']
        old_scripts = old_pkg.get('scripts') if isinstance(old_pkg.get('scripts'), dict) else {}
        if any(k in old_scripts for k in protected):
            return ['deleted package.json with protected scripts']
        return []
    try:
        new_pkg = parse_strict_json(after)
        old_pkg = parse_strict_json(before) if before is not None else None
    except ValueError:
        return ['unparseable package.json']
    new_scripts = new_pkg.get('scripts', {})
    if not isinstance(new_scripts, dict):
        return ['unparseable package.json scripts']
    if old_pkg is None:
        return ['package.json added protected script ' + key
                for key in sorted(protected) if key in new_scripts]
    old_scripts = old_pkg.get('scripts', {})
    if not isinstance(old_scripts, dict):
        return ['unparseable package.json scripts']
    problems = []
    if any(k in old_scripts or k in new_scripts for k in protected) and new_pkg.get('name') != old_pkg.get('name'):
        problems.append('package.json changed package name')
    for key in sorted(protected):
        if new_scripts.get(key) != old_scripts.get(key):
            problems.append('package.json changed script ' + key)
    return problems


class ConfigParseError(Exception):
    pass


DYNAMIC = ('dynamic',)
UNDEF = ('undef',)
REGEX_PREFIX_WORDS = {
    'return', 'throw', 'case', 'typeof', 'void', 'delete', 'in',
    'instanceof', 'new', 'yield', 'await', 'export', 'default', 'of', 'as', 'satisfies',
}
MULTI_PUNCT = ('...', '===', '!==', '>>>', '&&', '||', '??', '==', '!=', '<=', '>=', '=>', '++', '--', '<<', '>>')


class ParsedObj:
    def __init__(self, fields):
        self.fields = fields


def tokenize_ts(source):
    tokens = []
    i, n = 0, len(source)
    allows_regex = True

    def scan_string(pos, quote):
        pos += 1
        buf = []
        while pos < n:
            ch = source[pos]
            if ch == '\\':
                if pos + 1 >= n:
                    raise ConfigParseError('unterminated escape')
                buf.append(source[pos + 1])
                pos += 2
            elif ch == quote:
                return ('string', ''.join(buf)), pos + 1
            elif ch in '\r\n':
                raise ConfigParseError('unterminated string')
            else:
                buf.append(ch)
                pos += 1
        raise ConfigParseError('unterminated string')

    def scan_template(pos):
        pos += 1
        buf = []
        has_expr = False
        while pos < n:
            ch = source[pos]
            if ch == '\\':
                if pos + 1 >= n:
                    raise ConfigParseError('unterminated template escape')
                buf.append(source[pos + 1])
                pos += 2
            elif ch == '`':
                tok = ('template_expr', None) if has_expr else ('string', ''.join(buf))
                return tok, pos + 1
            elif ch == '$' and pos + 1 < n and source[pos + 1] == '{':
                has_expr = True
                pos += 2
                depth = 1
                while pos < n and depth > 0:
                    c = source[pos]
                    if c in ('"', "'"):
                        _, pos = scan_string(pos, c)
                    elif c == '`':
                        _, pos = scan_template(pos)
                    elif c == '/' and pos + 1 < n and source[pos + 1] == '/':
                        nl = source.find('\n', pos + 2)
                        pos = n if nl == -1 else nl + 1
                    elif c == '/' and pos + 1 < n and source[pos + 1] == '*':
                        end = source.find('*/', pos + 2)
                        if end == -1:
                            raise ConfigParseError('unterminated comment')
                        pos = end + 2
                    elif c == '{':
                        depth += 1
                        pos += 1
                    elif c == '}':
                        depth -= 1
                        pos += 1
                    else:
                        pos += 1
                if depth != 0:
                    raise ConfigParseError('unterminated template expression')
            else:
                buf.append(ch)
                pos += 1
        raise ConfigParseError('unterminated template')

    while i < n:
        ch = source[i]
        if ch in ' \t\r\n':
            i += 1
            continue
        if ch == '/' and i + 1 < n and source[i + 1] == '/':
            nl = source.find('\n', i + 2)
            i = n if nl == -1 else nl + 1
            continue
        if ch == '/' and i + 1 < n and source[i + 1] == '*':
            end = source.find('*/', i + 2)
            if end == -1:
                raise ConfigParseError('unterminated block comment')
            i = end + 2
            continue
        if ch in ('"', "'"):
            tok, i = scan_string(i, ch)
            tokens.append(tok)
            allows_regex = False
            continue
        if ch == '`':
            tok, i = scan_template(i)
            tokens.append(tok)
            allows_regex = False
            continue
        if ch == '/' and allows_regex:
            i += 1
            pat = []
            in_class = False
            while i < n:
                c = source[i]
                if c == '\\':
                    if i + 1 >= n or source[i + 1] in '\r\n':
                        raise ConfigParseError('unterminated regex')
                    pat.append(source[i:i + 2])
                    i += 2
                elif c == '[':
                    in_class = True
                    pat.append(c)
                    i += 1
                elif c == ']':
                    in_class = False
                    pat.append(c)
                    i += 1
                elif c == '/' and not in_class:
                    i += 1
                    m_flags = re.match(r'[a-zA-Z]*', source[i:])
                    flags = m_flags.group(0)
                    i += len(flags)
                    tokens.append(('regex', (''.join(pat), flags)))
                    allows_regex = False
                    break
                elif c in '\r\n':
                    raise ConfigParseError('unterminated regex')
                else:
                    pat.append(c)
                    i += 1
            else:
                raise ConfigParseError('unterminated regex')
            continue
        m_num = re.match(r'(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*(?:\.[\d_]*)?(?:[eE][+-]?[\d_]+)?)', source[i:])
        if m_num:
            raw = m_num.group(0).replace('_', '')
            try:
                val = float(raw) if ('.' in raw or ('e' in raw.lower() and not raw.lower().startswith('0x'))) else int(raw, 0)
            except ValueError as exc:
                raise ConfigParseError('invalid number') from exc
            tokens.append(('number', val))
            i += len(m_num.group(0))
            allows_regex = False
            continue
        m_id = re.match(r'[A-Za-z_$][A-Za-z0-9_$]*', source[i:])
        if m_id:
            word = m_id.group(0)
            tokens.append(('ident', word))
            i += len(word)
            allows_regex = word in REGEX_PREFIX_WORDS
            continue
        matched_punct = next((p for p in MULTI_PUNCT if source.startswith(p, i)), None)
        if matched_punct:
            tokens.append(('punct', matched_punct))
            i += len(matched_punct)
            allows_regex = matched_punct not in ('++', '--')
            continue
        if ch in '{}[]().,:;?!+-*/%&|^~<>=':
            tokens.append(('punct', ch))
            i += 1
            allows_regex = ch not in (')', ']', '}')
            continue
        raise ConfigParseError('unexpected character: ' + ch)
    return tokens


def find_matching_bracket(tokens, start):
    pairs = {'{': '}', '[': ']', '(': ')'}
    closing = pairs[tokens[start][1]]
    stack = [closing]
    idx = start + 1
    while idx < len(tokens):
        kind, val = tokens[idx]
        if kind == 'punct':
            if val in pairs:
                stack.append(pairs[val])
            elif val in ('}', ']', ')'):
                if not stack or stack[-1] != val:
                    raise ConfigParseError('mismatched bracket')
                stack.pop()
                if not stack:
                    return idx
        idx += 1
    raise ConfigParseError('unclosed bracket')


def split_top_level_commas(tokens):
    items = []
    cur = []
    depth = 0
    for tok in tokens:
        if tok[0] == 'punct' and tok[1] in ('{', '[', '('):
            depth += 1
            cur.append(tok)
        elif tok[0] == 'punct' and tok[1] in ('}', ']', ')'):
            depth -= 1
            if depth < 0:
                raise ConfigParseError('mismatched bracket')
            cur.append(tok)
        elif tok == ('punct', ',') and depth == 0:
            if not cur:
                raise ConfigParseError('empty comma item')
            items.append(cur)
            cur = []
        else:
            cur.append(tok)
    if depth != 0:
        raise ConfigParseError('unclosed bracket')
    if cur:
        items.append(cur)
    return items


def eval_ts_expr(tokens):
    if not tokens:
        raise ConfigParseError('empty expression')
    if len(tokens) == 1:
        kind, val = tokens[0]
        if kind == 'string':
            return ('str', val)
        if kind == 'number':
            return ('num', val)
        if kind == 'regex':
            return ('regex', val[0], val[1])
        if kind == 'ident':
            if val == 'true':
                return ('bool', True)
            if val == 'false':
                return ('bool', False)
            if val == 'null':
                return ('null',)
            if val == 'undefined':
                return UNDEF
        return DYNAMIC
    if len(tokens) == 2 and tokens[0] == ('punct', '-') and tokens[1][0] == 'number':
        return ('num', -tokens[1][1])
    if tokens[0] == ('punct', '[') and find_matching_bracket(tokens, 0) == len(tokens) - 1:
        inner = tokens[1:-1]
        if not inner:
            return ('list', ())
        out = []
        for elem in split_top_level_commas(inner):
            if elem[0] == ('punct', '...'):
                return DYNAMIC
            parsed = eval_ts_expr(elem)
            if parsed == DYNAMIC:
                return DYNAMIC
            out.append(parsed)
        return ('list', tuple(out))
    if tokens[0] == ('punct', '{') and find_matching_bracket(tokens, 0) == len(tokens) - 1:
        try:
            return parse_object_tokens(tokens[1:-1])
        except ConfigParseError:
            return DYNAMIC
    return DYNAMIC


def parse_object_tokens(inner_tokens):
    fields = {}
    if not inner_tokens:
        return ParsedObj(fields)
    for prop in split_top_level_commas(inner_tokens):
        if prop[0] == ('punct', '...'):
            raise ConfigParseError('object spread is not statically verifiable')
        if prop[0] == ('punct', '['):
            raise ConfigParseError('computed object key is not statically verifiable')
        if len(prop) == 1 and prop[0][0] == 'ident':
            key_val = prop[0][1]
            if key_val in fields:
                raise ConfigParseError('duplicate object key: ' + key_val)
            fields[key_val] = DYNAMIC
            continue
        if len(prop) >= 3 and prop[0][0] in ('ident', 'string') and prop[1] == ('punct', '('):
            key_val = prop[0][1]
            if key_val in fields:
                raise ConfigParseError('duplicate object key: ' + key_val)
            fields[key_val] = DYNAMIC
            continue
        if (len(prop) >= 4 and prop[0] in (('ident', 'async'), ('ident', 'get'), ('ident', 'set'))
                and prop[1][0] in ('ident', 'string') and prop[2] == ('punct', '(')):
            key_val = prop[1][1]
            if key_val in fields:
                raise ConfigParseError('duplicate object key: ' + key_val)
            fields[key_val] = DYNAMIC
            continue
        if len(prop) < 3 or prop[1] != ('punct', ':'):
            raise ConfigParseError('unsupported object property syntax')
        key_kind, key_val = prop[0]
        if key_kind not in ('ident', 'string'):
            raise ConfigParseError('computed or non-literal key')
        if key_val in fields:
            raise ConfigParseError('duplicate object key: ' + key_val)
        fields[key_val] = eval_ts_expr(prop[2:])
    return ParsedObj(fields)


def verify_define_config_import(tokens, expected_module):
    total_refs = sum(1 for tok in tokens if tok == ('ident', 'defineConfig'))
    if total_refs != 2:
        raise ConfigParseError('defineConfig shadowing or unexpected reference')
    i = 0
    while i < len(tokens):
        if tokens[i] == ('ident', 'import') and i + 1 < len(tokens) and tokens[i + 1] == ('punct', '{'):
            close_brace = find_matching_bracket(tokens, i + 1)
            specs = split_top_level_commas(tokens[i + 2:close_brace])
            has_define = False
            for spec in specs:
                cleaned = spec[1:] if spec and spec[0] == ('ident', 'type') else spec
                if cleaned == [('ident', 'defineConfig')]:
                    has_define = True
                elif any(tok == ('ident', 'defineConfig') for tok in spec):
                    raise ConfigParseError('aliased defineConfig import')
            if has_define:
                if (close_brace + 2 < len(tokens)
                        and tokens[close_brace + 1] == ('ident', 'from')
                        and tokens[close_brace + 2] == ('string', expected_module)):
                    return
                raise ConfigParseError('defineConfig imported from unexpected module')
            i = close_brace + 1
        else:
            i += 1
    raise ConfigParseError('missing trusted defineConfig import')


def parse_ts_config(source, expected_module):
    tokens = tokenize_ts(source)
    export_positions = [idx for idx, tok in enumerate(tokens) if tok == ('ident', 'export')]
    if len(export_positions) != 1:
        raise ConfigParseError('expected single export default')
    exp_idx = export_positions[0]
    depth = 0
    for tok in tokens[:exp_idx]:
        if tok[0] == 'punct' and tok[1] in ('{', '[', '('):
            depth += 1
        elif tok[0] == 'punct' and tok[1] in ('}', ']', ')'):
            depth -= 1
    if depth != 0 or exp_idx + 2 >= len(tokens) or tokens[exp_idx + 1] != ('ident', 'default'):
        raise ConfigParseError('invalid export default placement')
    pos = exp_idx + 2
    if tokens[pos] == ('ident', 'defineConfig'):
        verify_define_config_import(tokens, expected_module)
        if pos + 1 >= len(tokens) or tokens[pos + 1] != ('punct', '('):
            raise ConfigParseError('expected defineConfig call')
        close_paren = find_matching_bracket(tokens, pos + 1)
        call_inner = tokens[pos + 2:close_paren]
        if not call_inner or call_inner[0] != ('punct', '{') or find_matching_bracket(call_inner, 0) != len(call_inner) - 1:
            raise ConfigParseError('defineConfig must wrap a plain object literal')
        obj = parse_object_tokens(call_inner[1:-1])
        tail = tokens[close_paren + 1:]
    elif tokens[pos] == ('punct', '{'):
        if any(tok == ('ident', 'defineConfig') for tok in tokens):
            raise ConfigParseError('unexpected defineConfig identifier')
        close_brace = find_matching_bracket(tokens, pos)
        obj = parse_object_tokens(tokens[pos + 1:close_brace])
        tail = tokens[close_brace + 1:]
    else:
        raise ConfigParseError('export default must be an object literal or defineConfig({...})')
    if tail not in ([], [('punct', ';')]) and not (tail and tail[0] == ('ident', 'satisfies')):
        raise ConfigParseError('unexpected tokens after export default')
    return obj


def contains_dynamic_or_obj(val):
    if val == DYNAMIC or isinstance(val, ParsedObj):
        return True
    if isinstance(val, tuple) and val and val[0] == 'list':
        return any(contains_dynamic_or_obj(item) for item in val[1])
    return False


def require_static_field(obj, key, label):
    if key not in obj.fields:
        return UNDEF
    val = obj.fields[key]
    if contains_dynamic_or_obj(val):
        raise ConfigParseError(f'non-static {label}.{key}')
    return val


def parse_retries_value(val):
    if val == UNDEF:
        return 0
    if isinstance(val, tuple) and val[0] == 'num' and isinstance(val[1], int) and not isinstance(val[1], bool) and val[1] >= 0:
        return val[1]
    raise ConfigParseError('invalid retries value')


def parse_playwright_projects(cfg):
    if 'projects' not in cfg.fields or cfg.fields['projects'] == UNDEF:
        return None
    raw = cfg.fields['projects']
    if not (isinstance(raw, tuple) and raw[0] == 'list'):
        raise ConfigParseError('non-static playwright projects')
    projects = {}
    for item in raw[1]:
        if not isinstance(item, ParsedObj):
            raise ConfigParseError('non-object playwright project')
        name_val = require_static_field(item, 'name', 'project')
        if not (isinstance(name_val, tuple) and name_val[0] == 'str' and name_val[1]):
            raise ConfigParseError('playwright project missing static string name')
        name = name_val[1]
        if name in projects:
            raise ConfigParseError('duplicate playwright project: ' + name)
        projects[name] = item
    return projects


def compare_playwright_config(before, after):
    if after is None:
        return ['deleted playwright config']
    try:
        new_cfg = parse_ts_config(after, '@playwright/test')
        old_cfg = parse_ts_config(before, '@playwright/test') if before is not None else None
        new_retries = parse_retries_value(require_static_field(new_cfg, 'retries', 'playwright'))
        new_filters = {f: require_static_field(new_cfg, f, 'playwright') for f in PLAYWRIGHT_FILTER_FIELDS}
        new_projects = parse_playwright_projects(new_cfg)
        if old_cfg is None:
            problems = []
            if new_retries > 0:
                problems.append('playwright config increased retries')
            for f in ('testMatch', 'testIgnore', 'grep', 'grepInvert'):
                if new_filters[f] != UNDEF:
                    problems.append('playwright config set ' + f)
            if new_projects is not None:
                for name, proj in new_projects.items():
                    if parse_retries_value(require_static_field(proj, 'retries', name)) > 0:
                        problems.append(f'playwright project {name} increased retries')
            return problems
        old_retries = parse_retries_value(require_static_field(old_cfg, 'retries', 'playwright'))
        old_filters = {f: require_static_field(old_cfg, f, 'playwright') for f in PLAYWRIGHT_FILTER_FIELDS}
        old_projects = parse_playwright_projects(old_cfg)
        problems = []
        if new_retries > old_retries:
            problems.append('playwright config increased retries')
        for f in PLAYWRIGHT_FILTER_FIELDS:
            if new_filters[f] != old_filters[f]:
                problems.append('playwright config changed ' + f)
        if (old_projects is None) != (new_projects is None):
            problems.append('playwright config changed projects')
        elif old_projects is not None and new_projects is not None:
            for name, old_proj in old_projects.items():
                if name not in new_projects:
                    problems.append('playwright config removed project ' + name)
                    continue
                new_proj = new_projects[name]
                if 'retries' in old_proj.fields or 'retries' in new_proj.fields:
                    old_p_ret = parse_retries_value(require_static_field(old_proj, 'retries', name)) if 'retries' in old_proj.fields else old_retries
                    new_p_ret = parse_retries_value(require_static_field(new_proj, 'retries', name)) if 'retries' in new_proj.fields else new_retries
                    if new_p_ret > old_p_ret:
                        problems.append(f'playwright project {name} increased retries')
                for f in PLAYWRIGHT_FILTER_FIELDS:
                    if require_static_field(new_proj, f, name) != require_static_field(old_proj, f, name):
                        problems.append(f'playwright project {name} changed {f}')
            for name, new_proj in new_projects.items():
                if name not in old_projects:
                    for f in PLAYWRIGHT_FILTER_FIELDS:
                        require_static_field(new_proj, f, name)
                    new_p_ret = parse_retries_value(require_static_field(new_proj, 'retries', name)) if 'retries' in new_proj.fields else new_retries
                    if new_p_ret > old_retries:
                        problems.append(f'playwright project {name} increased retries')
        return problems
    except ConfigParseError as exc:
        return ['unparseable playwright config: ' + str(exc)]


def extract_vitest_test_obj(cfg):
    if 'test' not in cfg.fields or cfg.fields['test'] == UNDEF:
        return ParsedObj({})
    test_obj = cfg.fields['test']
    if not isinstance(test_obj, ParsedObj):
        raise ConfigParseError('non-static vitest test block')
    return test_obj


def parse_pass_with_no_tests(test_obj):
    val = require_static_field(test_obj, 'passWithNoTests', 'vitest.test')
    if val == UNDEF:
        return False
    if isinstance(val, tuple) and val[0] == 'bool':
        return val[1]
    raise ConfigParseError('non-boolean vitest passWithNoTests')


def compare_vitest_config(before, after):
    if after is None:
        return ['deleted vitest config']
    try:
        new_cfg = parse_ts_config(after, 'vitest/config')
        new_test = extract_vitest_test_obj(new_cfg)
        new_filters = {f: require_static_field(new_test, f, 'vitest.test') for f in VITEST_FILTER_FIELDS}
        new_pass_empty = parse_pass_with_no_tests(new_test)
        if before is None:
            problems = []
            for f in VITEST_FILTER_FIELDS:
                if new_filters[f] != UNDEF:
                    problems.append('vitest config set ' + f)
            if new_pass_empty:
                problems.append('vitest config enabled passWithNoTests')
            return problems
        old_cfg = parse_ts_config(before, 'vitest/config')
        old_test = extract_vitest_test_obj(old_cfg)
        old_filters = {f: require_static_field(old_test, f, 'vitest.test') for f in VITEST_FILTER_FIELDS}
        old_pass_empty = parse_pass_with_no_tests(old_test)
        problems = []
        for f in VITEST_FILTER_FIELDS:
            if new_filters[f] != old_filters[f]:
                problems.append('vitest config changed ' + f)
        if new_pass_empty and not old_pass_empty:
            problems.append('vitest config enabled passWithNoTests')
        return problems
    except ConfigParseError as exc:
        return ['unparseable vitest config: ' + str(exc)]


def _scan_js_code_only(source, i=0, stop_at_closing_brace=False):
    out = []
    n = len(source)
    brace_depth = 0
    prev_sig = ''
    while i < n:
        ch = source[i]
        if ch in ' \t\r\n':
            out.append(ch)
            i += 1
        elif ch == '/' and i + 1 < n and source[i + 1] == '/':
            nl = source.find('\n', i + 2)
            i = n if nl == -1 else nl
        elif ch == '/' and i + 1 < n and source[i + 1] == '*':
            out.append(' ')
            end = source.find('*/', i + 2)
            i = n if end == -1 else end + 2
        elif ch in ("'", '"'):
            q = ch
            out.append('""')
            i += 1
            while i < n:
                if source[i] == '\\' and i + 1 < n:
                    i += 2
                elif source[i] == q:
                    i += 1
                    break
                else:
                    i += 1
            prev_sig = 'val'
        elif ch == '`':
            out.append('""')
            i += 1
            while i < n:
                if source[i] == '\\' and i + 1 < n:
                    i += 2
                elif source[i] == '`':
                    i += 1
                    break
                elif source[i] == '$' and i + 1 < n and source[i + 1] == '{':
                    expr_code, i = _scan_js_code_only(source, i + 2, stop_at_closing_brace=True)
                    out.append(' (' + expr_code + ') ')
                else:
                    i += 1
            prev_sig = 'val'
        elif stop_at_closing_brace and ch == '{':
            brace_depth += 1
            out.append(ch)
            prev_sig = '{'
            i += 1
        elif stop_at_closing_brace and ch == '}':
            if brace_depth == 0:
                return ''.join(out), i + 1
            brace_depth -= 1
            out.append(ch)
            prev_sig = '}'
            i += 1
        elif ch == '/' and (prev_sig in ('', 'kw_prefix') or prev_sig in '([{:;,=?!&|+-*%^~>'):
            j = i + 1
            in_class = False
            closed = -1
            while j < n and source[j] not in '\r\n':
                c = source[j]
                if c == '\\' and j + 1 < n and source[j + 1] not in '\r\n':
                    j += 2
                elif c == '[':
                    in_class = True
                    j += 1
                elif c == ']':
                    in_class = False
                    j += 1
                elif c == '/' and not in_class:
                    closed = j + 1
                    break
                else:
                    j += 1
            if closed != -1:
                m_flags = re.match(r'[a-zA-Z]*', source[closed:])
                i = closed + (len(m_flags.group(0)) if m_flags else 0)
                out.append(' / / ')
                prev_sig = 'val'
            else:
                out.append(ch)
                prev_sig = '/'
                i += 1
        else:
            m_id = re.match(r'[A-Za-z_$][A-Za-z0-9_$]*', source[i:])
            if m_id:
                word = m_id.group(0)
                out.append(word)
                i += len(word)
                prev_sig = 'kw_prefix' if word in REGEX_PREFIX_WORDS else 'val'
            else:
                out.append(ch)
                prev_sig = 'val' if ch.isdigit() else ch
                i += 1
    return ''.join(out), i


def _scan_py_code_only(source):
    out = []
    i, n = 0, len(source)
    while i < n:
        m_str = re.match(r'([rRuUbBfF]{0,2})("""|\'\'\'|"|\')', source[i:])
        if m_str:
            prefix, quote = m_str.group(1), m_str.group(2)
            is_fstr = 'f' in prefix.lower()
            i += len(prefix) + len(quote)
            out.append('""')
            while i < n:
                if source.startswith(quote, i):
                    i += len(quote)
                    break
                if source[i] == '\\' and i + 1 < n:
                    i += 2
                elif is_fstr and source[i] == '{':
                    if i + 1 < n and source[i + 1] == '{':
                        i += 2
                    else:
                        depth = 1
                        i += 1
                        expr = []
                        while i < n and depth > 0:
                            if source[i] == '{':
                                depth += 1
                                expr.append(source[i])
                            elif source[i] == '}':
                                depth -= 1
                                if depth > 0:
                                    expr.append(source[i])
                            else:
                                expr.append(source[i])
                            i += 1
                        out.append(' (' + _scan_py_code_only(''.join(expr)) + ') ')
                elif len(quote) == 1 and source[i] == '\n':
                    out.append('\n')
                    i += 1
                    break
                else:
                    i += 1
        elif source[i] == '#':
            nl = source.find('\n', i + 1)
            i = n if nl == -1 else nl
        else:
            out.append(source[i])
            i += 1
    return ''.join(out)


def strip_non_code_for_assertions(source, is_python):
    if is_python:
        return _scan_py_code_only(source)
    cleaned, _ = _scan_js_code_only(source)
    return cleaned


def count_assertions(source, path):
    if not source:
        return 0
    is_py = path.endswith('.py')
    cleaned = strip_non_code_for_assertions(source, is_py)
    if is_py:
        return len(re.findall(r'\b(?:self\.assert\w+\s*\(|assert\b)', cleaned))
    return len(re.findall(r'\b(?:expect|assert)\s*[.(]', cleaned))


def compare(path, before, after, protected_scripts=None):
    errors, notes = [], []
    if path in GATE_SCRIPTS:
        notes.append('::warning::Gate script changed: ' + path + ' — independent review must confirm this change in the PR')
    if path == 'pnpm-workspace.yaml':
        errors.extend(compare_workspace_manifest(before, after))
    if path.startswith('.github/workflows/') and path.endswith(('.yml', '.yaml')):
        after_doc = read_yaml(after) if after is not None else None
        if after_doc is not None:
            inspect_values(after_doc)
        if path == '.github/workflows/ci.yml' and before:
            errors.extend(workflow(read_yaml(before), after_doc if after_doc is not None else {'jobs': {}}))
        elif path in PROTECTED_WORKFLOWS and before:
            if after_doc is None:
                errors.append('deleted protected workflow')
            else:
                errors.extend(protected_workflow(read_yaml(before), after_doc))
        elif after_doc is not None:
            if has_pull_request_target(after_doc):
                errors.append('pull_request_target trigger is forbidden')
            if before:
                before_doc = read_yaml(before)
                if isinstance(before_doc, dict) and permission_increase(before_doc.get('permissions'), after_doc.get('permissions')):
                    errors.append('workflow increased permissions')
    if is_protected_package_json(path):
        errors.extend(compare_package_json(before, after, protected_scripts))
    if is_playwright_config(path):
        errors.extend(compare_playwright_config(before, after))
    if is_vitest_config(path):
        errors.extend(compare_vitest_config(before, after))
    if re.search(r'(?:\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|/)(?:test_[^/]+|[^/]+_test)\.py$)', path):
        if after is None:
            errors.append('deleted test')
        else:
            lines = difflib.unified_diff((before or '').splitlines(), after.splitlines(), n=0)
            for line in lines:
                if line.startswith('+') and re.search(r'(?:\.\s*(?:only|skip|skipIf|fixme)\b|\bskipIf\s*\()', line):
                    errors.append('new test restriction')
                    break
            old_assertions = count_assertions(before or '', path)
            new_assertions = count_assertions(after, path)
            if new_assertions < old_assertions:
                if new_assertions == 0 or new_assertions * 2 < old_assertions:
                    errors.append('assertion count dropped to zero or by more than half')
                else:
                    notes.append('assertion count decreased')
    return errors, notes


def clean_env():
    return {k: v for k, v in os.environ.items() if not k.startswith('GIT_') and k not in ('NODE_OPTIONS', 'NODE_PATH')}


def git(*args):
    return subprocess.check_output(['git', *args], env=clean_env())


def check_receipt(base, head, findings):
    with tempfile.TemporaryDirectory(prefix='base-gate-') as directory:
        try:
            for name in ('governance-ci-relaxation.mjs', 'governance-ssh-signature.mjs'):
                Path(directory, name).write_bytes(git('show', base + ':scripts/' + name))
            result = subprocess.run(['node', str(Path(directory, 'governance-ci-relaxation.mjs'))],
                                    input=json.dumps(dict(repository='mlhjyx/gain-saas', base=base, head=head,
                                                          findings=findings)), env=clean_env(),
                                    text=True, capture_output=True)
            return result.returncode == 0, result.stdout.strip() or 'receipt verifier failed'
        except (OSError, subprocess.SubprocessError):
            return False, 'receipt denied: base verifier unavailable'


def inspect_range(base, head, print_findings=False):
    for sha in (base, head):
        if not re.fullmatch('[0-9a-f]{40}', sha):
            raise ValueError('expected immutable Git object')
        git('cat-file', '-e', sha + '^{commit}')
    paths = git('ls-tree', '-r', '--name-only', '-z', head, '--', '.github/workflows').decode().split('\0')
    topology({path.rsplit('/', 1)[1]: read_yaml(git('show', head + ':' + path).decode())
              for path in paths if path.count('/') == 2 and path.endswith(('.yml', '.yaml'))})
    protected_scripts = collect_range_protected_scripts(base, head)
    fields = git('diff', '--no-renames', '--name-status', '-z', base, head, '--').decode().split('\0')[:-1]
    findings = []
    for status, path in zip(fields[::2], fields[1::2], strict=True):
        if not (path in GATE_SCRIPTS or path == 'pnpm-workspace.yaml' or path.startswith('.github/workflows/')
                or is_protected_package_json(path) or re.search(r'\.(?:[cm]?[tj]sx?|py)$', path)):
            continue
        before = None if status == 'A' else git('show', base + ':' + path).decode()
        after = None if status == 'D' else git('show', head + ':' + path).decode()
        errors, notes = compare(path, before, after, protected_scripts)
        findings.extend(repr(path) + " " + reason for reason in errors)
        if print_findings:
            continue
        for reason in notes + errors:
            if reason.startswith('::warning::'):
                print(reason, flush=True)
            else:
                print(repr(path), reason)
    if print_findings:
        print(json.dumps(findings))
        return int(bool(findings))
    if not findings:
        return 0
    allowed, message = check_receipt(base, head, findings)
    print(message, flush=True)
    if os.environ.get('GITHUB_STEP_SUMMARY'):
        with open(os.environ['GITHUB_STEP_SUMMARY'], 'a', encoding='utf-8') as summary:
            print('### Gate integrity', *findings, message, sep='\n', file=summary)
    return int(not allowed)


if __name__ == '__main__':
    if len(sys.argv) == 4 and sys.argv[3] == '--print-findings':
        sys.exit(inspect_range(sys.argv[1], sys.argv[2], True))
    if len(sys.argv) == 3:
        sys.exit(inspect_range(*sys.argv[1:]))
    topology({p.name: read_yaml(p.read_text()) for p in Path('.github/workflows').iterdir()
              if p.suffix in ('.yaml', '.yml')})
