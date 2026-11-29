"""Validate Actions topology and compare immutable Git trees using the base policy."""
import difflib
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
            or jobs['e2e-shard']['strategy']['matrix']['shard'] != SHARDS):
        raise ValueError('incomplete e2e aggregation')


def workflow(before, after):
    problems = []
    for key in ('classify', 'build-test', 'secret-scan', 'e2e-shard', 'e2e'):
        old = before['jobs'].get(key)
        if not old:
            continue
        new = after['jobs'].get(key, {})
        for field in ('name', 'if', 'needs', 'strategy'):
            if new.get(field) != old.get(field):
                problems.append(key + ' changed ' + field)
        # Preserve the required test commands and their predicates, including the
        # inputs to the final decision. Cache paths and dependency setup can evolve.
        auxiliary = {'Ensure system workflow parser', 'Enable corepack (pnpm 11 per packageManager)',
                     'Cache pnpm store', 'Install', 'Cache Playwright browsers',
                     'Install Playwright chromium (full on cache miss)',
                     'Install Playwright OS deps (on browser cache hit)', 'Upload Playwright artifacts on failure',
                     'Build shared + web (e2e 产物)'}
        remaining = iter(new.get('steps', []))
        for step in old.get('steps', []):
            if step.get('name') in auxiliary or ('uses' in step and 'name' not in step):
                continue
            if not any(step == candidate for candidate in remaining):
                problems.append(key + ' removed or modified ' + step.get('name', step.get('uses', 'step')))
                break
    return problems


def compare(path, before, after):
    errors, notes = [], []
    if path.startswith('.github/workflows/') and path.endswith(('.yml', '.yaml')):
        if after is not None:
            inspect_values(read_yaml(after))
        if path == '.github/workflows/ci.yml' and before:
            errors.extend(workflow(read_yaml(before), read_yaml(after) if after else {'jobs': {}}))
    if re.search(r'(?:\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|/)(?:test_[^/]+|[^/]+_test)\.py$)', path):
        if after is None:
            errors.append('deleted test')
        else:
            lines = difflib.unified_diff((before or '').splitlines(), after.splitlines(), n=0)
            for line in lines:
                if line.startswith('+') and re.search(r'(?:\.\s*(?:only|skip|skipIf|fixme)\b|\bskipIf\s*\()', line):
                    errors.append('new test restriction')
                    break
            matcher = r'\b(?:expect|assert)\s*[.(]'
            if len(re.findall(matcher, after)) < len(re.findall(matcher, before or '')):
                notes.append('assertion count decreased')
    return errors, notes


def git(*args):
    return subprocess.check_output(['git', *args])


def inspect_range(base, head):
    for sha in (base, head):
        if not re.fullmatch('[0-9a-f]{40}', sha):
            raise ValueError('expected immutable Git object')
        git('cat-file', '-e', sha + '^{commit}')
    paths = git('ls-tree', '-r', '--name-only', '-z', head, '--', '.github/workflows').decode().split('\0')
    topology({path.rsplit('/', 1)[1]: read_yaml(git('show', head + ':' + path).decode())
              for path in paths if path.count('/') == 2 and path.endswith(('.yml', '.yaml'))})
    fields = git('diff', '--no-renames', '--name-status', '-z', base, head, '--').decode().split('\0')[:-1]
    failed = False
    for status, path in zip(fields[::2], fields[1::2], strict=True):
        if not (path.startswith('.github/workflows/') or re.search(r'\.(?:[cm]?[tj]sx?|py)$', path)):
            continue
        before = None if status == 'A' else git('show', base + ':' + path).decode()
        after = None if status == 'D' else git('show', head + ':' + path).decode()
        errors, notes = compare(path, before, after)
        for reason in notes + errors:
            print(repr(path), reason)
        failed |= bool(errors)
    return int(failed)


if __name__ == '__main__':
    if len(sys.argv) == 3:
        sys.exit(inspect_range(*sys.argv[1:]))
    topology({p.name: read_yaml(p.read_text()) for p in Path('.github/workflows').iterdir()
              if p.suffix in ('.yaml', '.yml')})
