"""Exercise both base-extracted detector entry points with disposable Git and SSH identities."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from datetime import datetime, timedelta, timezone

SOURCE = Path.cwd()
BACKEND = sys.argv[1] == 'backend'
REPO = 'mlhjyx/global-backend' if BACKEND else 'mlhjyx/gain-saas'
ENTRY = 'governance-ci-downgrade.mjs' if BACKEND else 'ci_integrity.py'
NAMESPACE = 'gainos-ci-gate-relaxation'


def utc(time):
    return time.isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def exercise(root):
    repo, origin = root / 'repo', root / 'origin'
    repo.mkdir()
    origin.mkdir()
    env = {k: v for k, v in os.environ.items() if not k.startswith(('GIT_', 'GITHUB_'))}
    env.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull,
               GIT_AUTHOR_NAME='test', GIT_COMMITTER_NAME='test',
               GIT_AUTHOR_EMAIL='test@example.invalid', GIT_COMMITTER_EMAIL='test@example.invalid')

    def run(args, cwd=repo, input=None):
        return subprocess.check_output(args, cwd=cwd, env=env, input=input, stderr=subprocess.PIPE).decode().strip()

    def git(*args, cwd=repo):
        return run(['git', *args], cwd)

    for path in (repo, origin):
        git('init', '-q', cwd=path)
    git('remote', 'add', 'origin', origin.as_uri())
    key = root / 'fixture'
    run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', str(key)])
    public = Path(str(key) + '.pub').read_text().strip()
    registry = repo / 'docs/governance' / ('release-authority-keys.json' if BACKEND else 'ci-relaxation-keys.json')
    registry.parent.mkdir(parents=True)
    identity = dict(key_id='test', principal='owner', public_key=public, revoked_at=None)
    registry.write_text(json.dumps(dict(schema_version='release-authority-keys/v1',
                                        keys=[identity, dict(identity, key_id='old', revoked_at='yesterday')])))
    (repo / 'scripts').mkdir()
    for name in (ENTRY, 'governance-ci-relaxation.mjs', 'governance-ssh-signature.mjs'):
        shutil.copy(SOURCE / 'scripts' / name, repo / 'scripts')
    # The workflow extracts only the detector; helper modules must come from Git.
    entry = root / ENTRY
    shutil.copy(repo / 'scripts' / ENTRY, entry)
    if not BACKEND:
        (repo / '.github/workflows').mkdir(parents=True)
        shutil.copy(SOURCE / '.github/workflows/ci.yml', repo / '.github/workflows')
    for name in ('a.test.ts', 'b.test.ts'):
        (repo / name).write_text('test("hello", () => {});\n')
    git('add', '.')
    git('commit', '-qm', 'base')
    base = git('rev-parse', 'HEAD')
    for name in ('a.test.ts', 'b.test.ts'):
        (repo / name).unlink()
    registry.write_text('{}')
    (repo / 'scripts/governance-ci-relaxation.mjs').write_text('throw Error("candidate executed")')
    git('add', '.')
    git('commit', '-qm', 'candidate')
    head = git('rev-parse', 'HEAD')
    tree = git('rev-parse', 'HEAD^{tree}')
    merge = git('commit-tree', tree, '-p', base, '-p', head, '-m', 'test merge')
    push = git('commit-tree', tree, '-p', base, '-m', 'fixture (#7)')
    wrong_title = git('commit-tree', tree, '-p', base, '-m', 'fixture')
    args = ['node', str(entry)] if BACKEND else ['/usr/bin/python3', '-I', str(entry)]
    collect = subprocess.run([*args, base, merge, '--print-findings'], cwd=repo, env=env, capture_output=True)
    assert collect.returncode == 1, collect.stderr
    findings = json.loads(collect.stdout)
    assert len(findings) == 2, findings
    checksum = hashlib.sha256(json.dumps(findings, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()
    path = Path('receipts', base, checksum + '.json')
    file = origin / path
    file.parent.mkdir(parents=True)
    now = datetime.now(timezone.utc)
    valid = dict(schema_version='ci-gate-relaxation/v1', repository=REPO, pull_request=7, pr_head_sha=head,
                 base_sha=base, result_tree=tree, findings=findings, findings_sha256=checksum, reason='test',
                 review_ref='fixture-review', issued_at=utc(now-timedelta(minutes=1)),
                 expires_at=utc(now+timedelta(hours=1)), key_id='test', nonce='unit-test-nonce-1')

    def publish(changes=None, namespace=NAMESPACE, tamper=False):
        file.write_text(json.dumps(dict(valid, **(changes or {}))) + '\n')
        Path(str(file) + '.sig').unlink(missing_ok=True)
        run(['ssh-keygen', '-q', '-Y', 'sign', '-n', namespace, '-f', str(key), str(file)])
        if tamper:
            with file.open('a') as output:
                output.write(' ')
        git('add', 'receipts', cwd=origin)
        git('commit', '--allow-empty', '-qm', 'fixture receipt', cwd=origin)
        git('update-ref', 'refs/heads/ci-relaxation-receipts', git('rev-parse', 'HEAD', cwd=origin), cwd=origin)

    event_path, summary = root / 'event', root / 'summary'

    def check(expected, reason, target=merge, event_name='pull_request', number=7):
        event = dict(repository=dict(full_name=REPO), number=number,
                     pull_request=dict(base=dict(sha=base), head=dict(sha=head)),
                     ref='refs/heads/main', before=base, after=target)
        event_path.write_text(json.dumps(event))
        summary.write_text('')
        result = subprocess.run([*args, base, target], cwd=repo, env=dict(env, GITHUB_EVENT_PATH=str(event_path),
                                GITHUB_STEP_SUMMARY=str(summary), GITHUB_EVENT_NAME=event_name,
                                GITHUB_SHA=target, GITHUB_REPOSITORY=REPO), capture_output=True, text=True)
        assert result.returncode == expected and reason in result.stdout and reason in summary.read_text(), (
            result.returncode, reason, result.stdout, result.stderr)

    publish()
    check(0, 'nonce ' + valid['nonce'])
    check(1, 'PR number', number=8)
    if BACKEND:
        check(0, 'authorized', push, 'push')
        check(1, 'squash parent or PR title mismatch', wrong_title, 'push')
    else:
        check(1, 'push range mismatch', push, 'push')
    for changes, reason in [
        ({'pr_head_sha': base}, 'head mismatch'), ({'base_sha': head}, 'base mismatch'),
        ({'repository': 'other/repo'}, 'repository or base'), ({'pull_request': 9}, 'PR number'),
        ({'expires_at': utc(now-timedelta(seconds=5))}, 'expired'),
        ({'expires_at': utc(now+timedelta(days=7))}, 'seven days'),
        ({'findings': findings[:-1]}, 'findings mismatch'), ({'findings': findings+['extra']}, 'findings mismatch'),
        ({'findings': findings[::-1]}, 'findings mismatch'), ({'findings_sha256': '0'*64}, 'findings mismatch'),
        ({'key_id': 'unknown'}, 'unknown'), ({'key_id': 'old'}, 'revoked'),
        ({'result_tree': head}, 'result tree mismatch')
    ]:
        publish(changes)
        check(1, reason)
    publish(namespace='release-authorization')
    check(1, 'invalid SSH signature')
    publish(tamper=True)
    check(1, 'invalid SSH signature')
    publish()
    check(0, str(path))
    git('update-ref', '-d', 'refs/heads/ci-relaxation-receipts', cwd=origin)
    check(1, 'receipt branch unavailable')  # Even though the previous fetch succeeded.
    print(REPO, 'signed receipt cases passed')


if __name__ == '__main__':
    with tempfile.TemporaryDirectory() as tmp:
        exercise(Path(tmp))
