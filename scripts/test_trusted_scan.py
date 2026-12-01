"""Local regression using the workflow's policy loader and the installed Gitleaks CLI."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

import yaml


class TrustedScan(unittest.TestCase):
    def test_candidate_relaxations_and_existing_exception(self):
        workflow = yaml.load(Path('.github/workflows/ci.yml').read_text(), Loader=yaml.BaseLoader)
        steps = workflow['jobs']['secret-scan']['steps']
        loader = next(s['run'] for s in steps if s.get('name') == 'Load committed scanning policy')
        for trusted_toml in (True, False):
            with self.subTest(trusted_toml=trusted_toml), tempfile.TemporaryDirectory() as temp:
                p = Path(temp)
                def git(*args):
                    return subprocess.check_output(['git', '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=CI',
                                                    '-c', 'user.email=ci@example.invalid', *args], cwd=p, text=True).strip()
                def commit(*paths):
                    git('add', '--', *paths)
                    git('commit', '-qm', 'fixture')
                    return git('rev-parse', 'HEAD')
                def scan(revision, expected):
                    result = subprocess.run(['gitleaks', 'git', '--no-banner', '--redact', '--exit-code', '2',
                                             '--report-path', 'result.json',
                                             '--log-opts', revision], cwd=p, capture_output=True,
                                            env={**os.environ, 'GITLEAKS_CONFIG': str(p/'scan-policy.toml'),
                                                 'GITLEAKS_ENABLE_COMMENTS': 'false'})
                    self.assertEqual(result.returncode, expected)
                    data = json.loads((p/'result.json').read_text())
                    (p/'result.json').unlink()
                    return data
                def load(base):
                    subprocess.run(['bash', '-c', loader], env={**os.environ, 'POLICY_SHA':base, 'RUNNER_TEMP':temp},
                                   cwd=p, check=True)
                git('init', '-q')
                marker = 'ghp_' + hashlib.sha256(b'inert CI fixture').hexdigest()[:36]
                if trusted_toml:
                    marker = 'CI_CUSTOM_BENIGN_SAMPLE'
                (p/'known.txt').write_text(marker+'\n')
                old = commit('known.txt')
                (p/'.gitleaksignore').touch()
                if trusted_toml:
                    (p/'.gitleaks.toml').write_text('[[rules]]\nid="ci-fixture"\ndescription="synthetic"\n'
                                                   'regex="CI_CUSTOM_BENIGN_[A-Z]+"\n')
                base = commit('.gitleaksignore', *(['.gitleaks.toml'] if trusted_toml else []))
                load(base)
                fingerprint = scan(old, 2)[0]['Fingerprint']
                (p/'.gitleaksignore').write_text(fingerprint+'\n')
                (p/'scan-policy.toml').unlink()
                base = commit('.gitleaksignore')
                load(base)
                scan(old, 0)
                (p/'new.txt').write_text(marker+'\n')
                (p/'scan-policy.toml').unlink()
                head = commit('new.txt')
                load(base)
                fingerprint = scan(base+'..'+head, 2)[0]['Fingerprint']
                (p/'.gitleaksignore').write_text(fingerprint+'\n')
                (p/'.gitleaks.toml').write_text('[extend]\nuseDefault = true\n[allowlist]\npaths=["new.txt"]\n')
                scan(base+'..'+head, 0)
                (p/'scan-policy.toml').unlink()
                candidate = commit('.gitleaksignore', '.gitleaks.toml')
                load(base)
                scan(base+'..'+candidate, 2)

if __name__ == '__main__':
    unittest.main()
