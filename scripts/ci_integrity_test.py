import copy
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from ci_integrity import workflow, topology, compare, read_yaml


class Gates(unittest.TestCase):
    def setUp(self):
        self.ci = read_yaml(Path('.github/workflows/ci.yml').read_text())

    def test_signed_relaxation(self):
        subprocess.run([sys.executable, '-I', 'scripts/test_ci_relaxation.py', 'saas'], check=True)

    def test_topology(self):
        topology({'ci.yml': self.ci})
        for changed in ('duplicate', 'dynamic collision', 'missing shard', 'soft failure', 'floating action'):
            ci = copy.deepcopy(self.ci)
            workflows = {'ci.yml': ci}
            if changed == 'duplicate':
                workflows['extra.yaml'] = {'jobs': {'other': {'name': 'secret scan'}}}
            elif changed == 'dynamic collision':
                workflows['extra.yaml'] = {'jobs': {'other': {'name': '$' + '{{ matrix.context }}',
                    'strategy': {'matrix': {'context': ['e2e']}}}}}
            elif changed == 'missing shard':
                ci['jobs']['e2e']['needs'].remove('e2e-shard')
            elif changed == 'soft failure':
                ci['jobs']['build-test']['continue-on-error'] = True
            else:
                ci['jobs']['classify']['steps'][0]['uses'] = 'actions/checkout@main'
            with self.subTest(changed=changed), self.assertRaises(ValueError):
                topology(workflows)

    def test_step_env_and_condition(self):
        for job, field in [('e2e', 'if'), ('build-test', 'if')]:
            ci = copy.deepcopy(self.ci)
            ci['jobs'][job][field] = 'false'
            self.assertTrue(workflow(self.ci, ci))
        ci = copy.deepcopy(self.ci)
        ci['jobs']['e2e']['steps'][0]['env']['SHARD_RESULT'] = 'success'
        self.assertTrue(workflow(self.ci, ci))

    def test_pr_metadata_actions_use_concurrency(self):
        triggers = self.ci['on']['pull_request']['types']
        for action in ('labeled', 'unlabeled'):
            self.assertIn(action, triggers)
        # Title/body edits and draft transitions change no gate input; listening to them
        # reran the full suite and cancelled in-flight runs on every edit.
        for action in ('edited', 'ready_for_review', 'converted_to_draft'):
            self.assertNotIn(action, triggers)
        self.assertIn("github.event_name == 'pull_request'", self.ci['concurrency']['cancel-in-progress'])

    def test_reviewed_policy_fields(self):
        for location, field, value in [
            ((), 'on', {'push': {'branches': ['main']}}),
            ((), 'permissions', {'contents': 'write'}),
            (('jobs', 'secret-scan'), 'permissions', {'contents': 'write'}),
            (('jobs', 'e2e-shard'), 'timeout-minutes', '999'),
        ]:
            ci = copy.deepcopy(self.ci)
            target = ci
            for part in location:
                target = target[part]
            target[field] = value
            with self.subTest(field=field, location=location):
                self.assertTrue(workflow(self.ci, ci))
        ci = copy.deepcopy(self.ci)
        ci['jobs']['secret-scan']['steps'].insert(-1, {'name': 'extra', 'run': 'true'})
        self.assertTrue(workflow(self.ci, ci))
        ci = copy.deepcopy(self.ci)
        ci['jobs']['e2e-shard']['strategy']['matrix']['exclude'] = [{'shard': '4'}]
        with self.assertRaises(ValueError):
            topology({'ci.yml': ci})

    def test_tighter_limits_and_extra_pr_activity(self):
        ci = copy.deepcopy(self.ci)
        ci['on']['pull_request']['types'].append('assigned')
        ci['jobs']['e2e-shard']['timeout-minutes'] = '14'
        ci['jobs']['secret-scan']['permissions'] = {'contents': 'read'}
        self.assertEqual(workflow(self.ci, ci), [])

    def test_gate_scripts_require_review_only(self):
        for path in ('scripts/ci_integrity.py', 'scripts/e2e-gate.mjs', 'scripts/classify-ci.mjs',
                     'scripts/verify-playwright-count.mjs', 'scripts/engine-call-surface.mjs',
                     'scripts/check-action-pins.mjs', 'packages/engine-client/scripts/verify-pin.mjs',
                     'scripts/contract_approval.py'):
            for content in (None, 'updated'):
                errors, notes = compare(path, 'old', content)
                self.assertFalse(errors)
                self.assertIn('independent review', ' '.join(notes))

    def test_aggregate_bootstrap_checks_path_history(self):
        command = self.ci['jobs']['e2e']['steps'][0]['run']
        with tempfile.TemporaryDirectory() as temp:
            gh = Path(temp) / 'gh'
            gh.write_text("""#!/bin/sh
case "$*" in
  *git/trees/*) echo '{"truncated":false,"tree":[]}' ;;
  *commits?*) echo "$HISTORY" ;;
  *contents/*) echo 'process.exit(0)' ;;
  *) exit 2 ;;
esac
""")
            gh.chmod(0o755)
            env = {'PATH': temp + ':' + os.environ['PATH'], 'BUILD_RESULT': 'success', 'SCAN_RESULT': 'success',
                   'BASE_SHA': 'base', 'CANDIDATE_SHA': 'head', 'GITHUB_REPOSITORY': 'org/repo', 'RUNNER_TEMP': temp}
            for history, should_pass in [('[]', True), ('[{"sha":"old"}]', False), ('{}', False)]:
                result = subprocess.run(['bash', '-c', command], env={**env, 'HISTORY': history},
                                        capture_output=True, text=True)
                self.assertEqual(result.returncode == 0, should_pass, history)

    def test_deleted_guard_never_bootstraps_again(self):
        steps = self.ci['jobs']['build-test']['steps']
        command = next(s['run'] for s in steps if s.get('name') == 'Compare candidate gates with event base')
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            def git(*args):
                return subprocess.check_output(['git', '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=CI',
                    '-c', 'user.email=ci@example.invalid', *args], cwd=root, text=True).strip()
            def commit():
                git('add', '.')
                git('commit', '--allow-empty', '-qm', 'fixture')
                return git('rev-parse', 'HEAD')
            git('init', '-q')
            first = commit()
            (root/'scripts').mkdir()
            guard = root/'scripts/ci_integrity.py'
            guard.write_text('pass')
            installed = commit()
            guard.unlink()
            deleted = commit()
            guard.write_text('pass')
            def check(base):
                return subprocess.run(['bash', '-c', command], cwd=root, env={
                    'PATH': '/usr/bin:/bin', 'BASE_SHA': base, 'HEAD_SHA': installed, 'RUNNER_TEMP': temp,
                    'GITHUB_STEP_SUMMARY': str(root/'summary')}, capture_output=True, text=True)
            self.assertEqual(check(first).returncode, 0)
            self.assertEqual(check(installed).returncode, 0)
            self.assertNotEqual(check(deleted).returncode, 0)

    def test_test_file_changes(self):
        self.assertTrue(compare('src/x.test.ts', 'it("x", f)', None)[0])
        for modifier in ['.only', '.skip', '.skipIf', '.fixme']:
            self.assertTrue(compare('src/x.spec.ts', '', 'test'+modifier+'("x", f)')[0])
        errors, notes = compare('src/x.test.ts', 'expect(x).toBe(1)', '')
        self.assertFalse(errors)
        self.assertTrue(notes)

    def test_immutable_base_guard_survives_candidate_replacement(self):
        policy = Path('scripts/ci_integrity.py').read_bytes()
        ci = Path('.github/workflows/ci.yml').read_bytes()
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            def git(*args):
                return subprocess.check_output(['git', '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=CI',
                    '-c', 'user.email=ci@example.invalid', *args], cwd=root, text=True).strip()
            def commit():
                git('add', '.')
                git('commit', '-qm', 'fixture')
                return git('rev-parse', 'HEAD')
            git('init', '-q')
            (root/'.github/workflows').mkdir(parents=True)
            (root/'.github/workflows/ci.yml').write_bytes(ci)
            (root/'guard.py').write_bytes(policy)
            case = root/'feature.test.ts'
            case.write_text('expect(x).toBe(1)')
            base = commit()
            (root/'guard.py').write_text('exit(0)')
            case.write_text('it("case", fn)')
            report = commit()
            trusted = root/'trusted.py'
            trusted.write_bytes(subprocess.check_output(['git', 'show', base + ':guard.py'], cwd=root))
            def run(head):
                return subprocess.run([sys.executable, '-I', str(trusted), base, head], cwd=root,
                                      text=True, capture_output=True)
            result = run(report)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('assertion count decreased', result.stdout)
            case.unlink()
            result = run(commit())
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('deleted test', result.stdout)


if __name__ == '__main__':
    unittest.main()
