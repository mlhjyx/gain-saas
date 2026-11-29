import copy
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from ci_integrity import workflow, topology, compare, read_yaml


class Gates(unittest.TestCase):
    def setUp(self):
        self.ci = read_yaml(Path('.github/workflows/ci.yml').read_text())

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
