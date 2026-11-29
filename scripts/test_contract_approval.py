import os
import subprocess
import tempfile
import unittest
from pathlib import Path
import yaml
from contract_approval import approved_on_push


class ContractApproval(unittest.TestCase):
    def setUp(self):
        self.label = {'name': 'engine-contract-breaking-approved'}
        self.pr = {'number': 7, 'merged_at': '2026-11-30T02:00:00Z', 'merge_commit_sha': 'head',
                   'base': {'ref': 'main', 'repo': {'full_name': 'org/repo'}}, 'labels': [self.label]}
        self.event = {'event': 'labeled', 'label': self.label, 'created_at': '2026-11-30T01:00:00Z',
                      'actor': {'login': 'approver'}}
        self.data = {'commits/head/pulls': [self.pr], 'issues/7/timeline': [self.event]}

    def resolve(self):
        return approved_on_push(self.data.__getitem__, 'org/repo', 'head')

    def test_workflow_executes_comparison_with_resolved_policy(self):
        doc = yaml.load(Path('.github/workflows/ci.yml').read_text(), Loader=yaml.BaseLoader)
        steps = doc['jobs']['build-test']['steps']
        decision = next(s for s in steps if s.get('id') == 'breaking')
        compare = next(s for s in steps if s.get('name') == 'oasdiff engine contract breaking')
        self.assertLess(steps.index(decision), steps.index(compare))
        self.assertEqual(decision['if'], "steps.producer.outputs.changed == 'true'")
        self.assertEqual(compare['if'], decision['if'])
        self.assertEqual(compare['with']['fail-on'], "${{ steps.breaking.outputs.approved != 'true' && 'ERR' || '' }}")
        with tempfile.TemporaryDirectory() as temp:
            output = Path(temp) / 'output'
            fake = Path(temp) / 'gh'
            fake.write_text('#!/bin/sh\nexit 1\n')
            fake.chmod(0o755)
            env = {**os.environ, 'PATH': temp + ':/usr/bin:/bin', 'GITHUB_OUTPUT': str(output),
                   'GITHUB_EVENT_NAME': 'pull_request', 'PR_APPROVED': 'true', 'GITHUB_SHA': 'head',
                   'GITHUB_REPOSITORY': 'org/repo'}
            subprocess.run(['bash', '-c', decision['run']], env=env, check=True)
            self.assertEqual(output.read_text(), 'approved=true\n')
            output.unlink()
            env['GITHUB_EVENT_NAME'] = 'push'
            result = subprocess.run(['bash', '-c', decision['run']], env=env, capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('Cannot resolve merged PR', result.stderr)
            self.assertFalse(output.exists())

    def test_approval(self):
        self.assertTrue(self.resolve())
        self.pr['labels'] = []
        self.assertFalse(self.resolve())

    def test_missing_or_unrelated_pr(self):
        self.pr['merge_commit_sha'] = 'other'
        with self.assertRaisesRegex(ValueError, 'merged PR'):
            self.resolve()
        self.data.clear()
        with self.assertRaises(Exception):
            self.resolve()

    def test_inconsistent_or_late_approval(self):
        for changes in ({'event': 'unlabeled'}, {'created_at': '2026-11-30T03:00:00Z'}, {'actor': None}):
            self.data['issues/7/timeline'] = [{**self.event, **changes}]
            with self.assertRaisesRegex(ValueError, 'approval'):
                self.resolve()
        del self.data['issues/7/timeline']
        with self.assertRaises(Exception):
            self.resolve()


if __name__ == '__main__':
    unittest.main()
