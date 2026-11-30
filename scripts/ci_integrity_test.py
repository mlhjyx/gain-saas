import copy
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from ci_integrity import (
    workflow, protected_workflow, topology, compare, read_yaml,
    is_protected_package_json, compute_protected_scripts, default_protected_scripts,
)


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
        for action in ('edited', 'labeled'):
            self.assertIn(action, triggers)
        self.assertIn("github.event_name == 'pull_request'", self.ci['concurrency']['cancel-in-progress'])

    def test_reviewed_policy_fields(self):
        for location, field, value in [
            ((), 'on', {'push': {'branches': ['main']}}),
            ((), 'permissions', {'contents': 'write'}),
            ((), 'env', {'CI_BYPASS': '1'}),
            ((), 'defaults', {'run': {'shell': 'sh'}}),
            (('jobs', 'secret-scan'), 'permissions', {'contents': 'write'}),
            (('jobs', 'build-test'), 'env', {'PATH': '/tmp:/usr/bin'}),
            (('jobs', 'build-test'), 'defaults', {'run': {'working-directory': '/tmp'}}),
            (('jobs', 'e2e-shard'), 'env', {'PLAYWRIGHT_SKIP': '1'}),
            (('jobs', 'e2e-shard'), 'defaults', {'run': {'shell': 'sh'}}),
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
        ci['jobs']['e2e-shard']['timeout-minutes'] = str(int(ci['jobs']['e2e-shard']['timeout-minutes']) - 1)
        ci['jobs']['secret-scan']['permissions'] = {'contents': 'read'}
        self.assertEqual(workflow(self.ci, ci), [])

    def test_auxiliary_steps_locked_while_safe_cache_and_node_version_pass(self):
        for job_key, step_name, patch in [
            ('build-test', 'Install', {'run': 'echo /tmp/fake >> "$GITHUB_PATH"'}),
            ('build-test', 'Ensure system workflow parser', {'run': 'true'}),
            ('build-test', 'Enable corepack (pnpm 11 per packageManager)', {'run': 'corepack enable'}),
            ('e2e-shard', 'Install', {'run': 'pnpm install'}),
            ('e2e-shard', 'Download web e2e bundle', {'with': {'name': 'different-bundle'}}),
            ('e2e-shard', 'Verify web e2e bundle', {'run': 'true'}),
            ('e2e-shard', 'Install Playwright chromium (full on cache miss)', {'run': 'true'}),
            ('e2e-shard', 'Install Playwright OS deps (on browser cache hit)', {'if': 'false'}),
            ('build-test', 'Cache pnpm store', {'with': {'path': '/home/runner/.local/bin', 'key': 'k'}}),
            ('e2e-shard', 'Cache Playwright browsers', {'with': {'path': '~/.cache/../.local/bin', 'key': 'k'}}),
        ]:
            ci = copy.deepcopy(self.ci)
            step = next(s for s in ci['jobs'][job_key]['steps'] if s.get('name') == step_name)
            step.update(patch)
            with self.subTest(job=job_key, step=step_name):
                self.assertTrue(workflow(self.ci, ci))

        ci_checkout = copy.deepcopy(self.ci)
        checkout_step = next(s for s in ci_checkout['jobs']['build-test']['steps'] if 'checkout@' in s.get('uses', ''))
        checkout_step['with'] = {'persist-credentials': 'true'}
        self.assertTrue(workflow(self.ci, ci_checkout))

        ci_node_down = copy.deepcopy(self.ci)
        node_step = next(s for s in ci_node_down['jobs']['build-test']['steps'] if 'setup-node@' in s.get('uses', ''))
        node_step['with']['node-version'] = '18'
        self.assertTrue(workflow(self.ci, ci_node_down))

        for bad_step in [
            {'name': 'Hijack github path', 'run': 'echo /tmp/bin >> "$GITHUB_PATH"'},
            {'name': 'Hijack github env', 'run': 'echo NODE_OPTIONS=--require=/tmp/x >> $GITHUB_ENV'},
            {'name': 'Mutate PATH inline', 'run': 'export PATH="/tmp/bin:$PATH"'},
            {'name': 'Step env PATH', 'env': {'PATH': '/tmp/bin:/usr/bin'}, 'run': 'echo hi'},
            {'name': 'Local composite action', 'uses': './.github/actions/hijack'},
        ]:
            ci = copy.deepcopy(self.ci)
            test_idx = next(i for i, s in enumerate(ci['jobs']['build-test']['steps']) if s.get('name') == 'Test')
            ci['jobs']['build-test']['steps'].insert(test_idx, bad_step)
            with self.subTest(inserted=bad_step['name']):
                self.assertTrue(workflow(self.ci, ci))

        ci_ok = copy.deepcopy(self.ci)
        pnpm_cache = next(s for s in ci_ok['jobs']['build-test']['steps'] if s.get('name') == 'Cache pnpm store')
        pnpm_cache['with']['key'] = "pnpm-store-v2-${{ runner.os }}-${{ hashFiles('pnpm-lock.yaml') }}"
        pnpm_cache['with']['restore-keys'] = 'pnpm-store-v2-${{ runner.os }}-\n'
        pw_cache = next(s for s in ci_ok['jobs']['e2e-shard']['steps'] if s.get('name') == 'Cache Playwright browsers')
        pw_cache['with']['path'] = '~/.cache/ms-playwright-v2'
        pw_cache['with']['key'] = "ms-playwright-v2-${{ runner.os }}-${{ hashFiles('pnpm-lock.yaml') }}"
        setup_node = next(s for s in ci_ok['jobs']['build-test']['steps'] if 'setup-node@' in s.get('uses', ''))
        setup_node['with']['node-version'] = '22.14.0'
        ci_ok['jobs']['e2e-shard']['steps'].insert(-1, {'name': 'Log disk usage', 'run': 'df -h'})
        self.assertEqual(workflow(self.ci, ci_ok), [])

    def test_e2e_build_protects_job_fields(self):
        for field, value, finding in [
            ('if', 'false', 'changed if'),
            ('needs', [], 'changed needs'),
            ('env', {'BUILD_ENV': 'other'}, 'changed env'),
            ('strategy', {'matrix': {'mode': ['other']}}, 'changed strategy'),
            ('defaults', {'run': {'shell': 'sh'}}, 'changed defaults'),
            ('permissions', {'contents': 'write'}, 'increased permissions'),
            ('timeout-minutes', '999', 'increased timeout'),
        ]:
            ci = copy.deepcopy(self.ci)
            ci['jobs']['e2e-build'][field] = value
            with self.subTest(field=field):
                self.assertIn('e2e-build ' + finding, workflow(self.ci, ci))

    def test_e2e_build_protects_steps_and_allows_safe_cache_key_change(self):
        for step_name, patch in [
            ('Build shared + web (e2e 产物)', {'run': 'true'}),
            ('Upload web e2e bundle', {'with': {'name': 'different-bundle'}}),
        ]:
            ci = copy.deepcopy(self.ci)
            step = next(s for s in ci['jobs']['e2e-build']['steps'] if s.get('name') == step_name)
            step.update(patch)
            with self.subTest(step=step_name):
                self.assertIn('e2e-build removed or modified ' + step_name, workflow(self.ci, ci))

        ci = copy.deepcopy(self.ci)
        cache = next(s for s in ci['jobs']['e2e-build']['steps'] if s.get('name') == 'Cache pnpm store')
        cache['with']['key'] = 'pnpm-store-v2-' + cache['with']['key']
        self.assertEqual(workflow(self.ci, ci), [])

    def test_e2e_build_comparison_skips_absent_baseline_job(self):
        base = copy.deepcopy(self.ci)
        del base['jobs']['e2e-build']
        self.assertEqual(workflow(base, self.ci), [])

    def test_e2e_build_reaches_package_scripts_and_hooks(self):
        manifests = {'package.json': {'scripts': {'assemble-e2e-bundle': 'node assemble-e2e-bundle.mjs'}}}
        ci = {'jobs': {'e2e-build': {'steps': [{'run': 'pnpm run assemble-e2e-bundle'}]}}}
        protected = compute_protected_scripts(manifests, ci)
        for name in ('assemble-e2e-bundle', 'preassemble-e2e-bundle', 'postassemble-e2e-bundle'):
            self.assertIn(name, protected)

    def test_legacy_shard_build_is_protected(self):
        # The shared producer replaces these two shard steps' local-build predecessor.
        legacy = copy.deepcopy(self.ci)
        steps = legacy['jobs']['e2e-shard']['steps']
        download = next(i for i, step in enumerate(steps) if step.get('name') == 'Download web e2e bundle')
        steps[:] = [step for step in steps if step.get('name') not in
                    {'Download web e2e bundle', 'Verify web e2e bundle'}]
        build_name = 'Build shared + web (e2e 产物)'
        steps.insert(download, {
            'name': build_name,
            'run': 'pnpm --filter @gain-saas/shared build\npnpm --filter @vben/web-antd build\n',
        })
        modified = copy.deepcopy(legacy)
        modified['jobs']['e2e-shard']['steps'][download]['run'] = 'true'
        finding = 'e2e-shard removed or modified ' + build_name
        self.assertIn(finding, workflow(legacy, modified))
        self.assertIn(finding, workflow(legacy, self.ci))

    def test_all_tracked_package_jsons_and_install_time_stub_scripts(self):
        tracked = [
            p for p in subprocess.check_output(['git', 'ls-files'], text=True).splitlines()
            if (p == 'package.json' or p.endswith('/package.json')) and 'node_modules' not in p.split('/')
        ]
        self.assertGreaterEqual(len(tracked), 41)
        for path in tracked:
            self.assertTrue(is_protected_package_json(path), path)
        self.assertFalse(is_protected_package_json('node_modules/foo/package.json'))

        protected = default_protected_scripts()
        self.assertIn('stub', protected)
        self.assertIn('prestub', protected)
        self.assertIn('poststub', protected)

        stub_packages = [p for p in tracked if 'stub' in json.loads(Path(p).read_text()).get('scripts', {})]
        self.assertEqual(len(stub_packages), 6)
        for path in stub_packages:
            raw = Path(path).read_text()
            pkg = json.loads(raw)
            # 1) Modifying existing stub script in any nested vben package blocks.
            mutated = copy.deepcopy(pkg)
            mutated['scripts']['stub'] = 'true'
            with self.subTest(action='modify_stub', path=path):
                self.assertTrue(compare(path, raw, json.dumps(mutated))[0])
            # 2) Deleting stub script in any nested vben package blocks.
            removed = copy.deepcopy(pkg)
            del removed['scripts']['stub']
            with self.subTest(action='delete_stub', path=path):
                self.assertTrue(compare(path, raw, json.dumps(removed))[0])
            # 3) Deleting the nested package.json itself blocks.
            with self.subTest(action='delete_manifest', path=path):
                self.assertTrue(compare(path, raw, None)[0])
            # 4) Updating unrelated dependency / dev script in the same nested package passes.
            benign = copy.deepcopy(pkg)
            benign['version'] = '9.9.9'
            benign['scripts']['dev:helper'] = 'echo ok'
            with self.subTest(action='benign_edit', path=path):
                self.assertEqual(compare(path, raw, json.dumps(benign)), ([], []))

        # 5) Adding stub or lifecycle hook to an existing nested package that had none blocks.
        icons_path = 'packages/vben/packages/icons/package.json'
        icons_raw = Path(icons_path).read_text()
        for added_script in ('stub', 'postinstall', 'preinstall', 'install', 'prepare', 'test'):
            icons_pkg = json.loads(icons_raw)
            icons_pkg.setdefault('scripts', {})[added_script] = 'node -e "process.exit(0)"'
            with self.subTest(added_script=added_script):
                self.assertTrue(compare(icons_path, icons_raw, json.dumps(icons_pkg))[0])

        # 6) Brand-new nested package.json with stub or lifecycle hook blocks; benign manifest passes.
        self.assertTrue(compare('packages/vben/internal/new-pkg/package.json', None,
                                json.dumps({'name': '@vben/new-pkg', 'scripts': {'stub': 'true'}}))[0])
        self.assertEqual(compare('packages/vben/internal/new-pkg/package.json', None,
                                 json.dumps({'name': '@vben/new-pkg', 'scripts': {'dev:local': 'echo ok'}})), ([], []))

        # 7) Fail-closed when a reachable script dynamically dispatches `pnpm run $TARGET`.
        dyn_protected = compute_protected_scripts({
            'package.json': {'scripts': {'postinstall': 'pnpm -r run $DYNAMIC_TARGET'}},
            'packages/x/package.json': {'scripts': {'custom_hook': 'node hook.js'}},
        })
        self.assertIn('custom_hook', dyn_protected)

        # 8) pnpm-workspace.yaml locks packages & allowBuilds while allowing catalog/overrides updates.
        ws_raw = Path('pnpm-workspace.yaml').read_text()
        self.assertEqual(compare('pnpm-workspace.yaml', ws_raw, ws_raw.replace('zod: ^4.4.3', 'zod: ^4.4.9')), ([], []))
        self.assertTrue(compare('pnpm-workspace.yaml', ws_raw, ws_raw.replace('  - apps/*\n', ''))[0])
        self.assertTrue(compare('pnpm-workspace.yaml', ws_raw, None)[0])

    def test_package_json_and_runner_configs(self):
        root_pkg = Path('package.json').read_text()
        web_pkg = Path('apps/web/package.json').read_text()
        server_pkg = Path('apps/server/package.json').read_text()
        pw_cfg = Path('playwright.config.ts').read_text()
        server_vt = Path('apps/server/vitest.config.ts').read_text()
        web_vt = Path('apps/web/vitest.config.ts').read_text()

        for key in ('test', 'lint:terms', 'lint:date', 'typecheck', 'build', 'postinstall'):
            data = json.loads(root_pkg)
            data['scripts'][key] = 'true'
            with self.subTest(root_script=key):
                self.assertTrue(compare('package.json', root_pkg, json.dumps(data))[0])
        data = json.loads(root_pkg)
        data['scripts']['preinstall'] = 'node hijack.js'
        self.assertTrue(compare('package.json', root_pkg, json.dumps(data))[0])
        self.assertTrue(compare('package.json', root_pkg, None)[0])
        self.assertTrue(compare('package.json', root_pkg, '{bad json')[0])
        self.assertTrue(compare('package.json', root_pkg, '{"name":"a","name":"b","scripts":{}}')[0])

        web_data = json.loads(web_pkg)
        web_data['scripts']['typecheck'] = 'true'
        self.assertTrue(compare('apps/web/package.json', web_pkg, json.dumps(web_data))[0])
        web_renamed = json.loads(web_pkg)
        web_renamed['name'] = '@vben/other'
        self.assertTrue(compare('apps/web/package.json', web_pkg, json.dumps(web_renamed))[0])
        server_data = json.loads(server_pkg)
        del server_data['scripts']['test']
        self.assertTrue(compare('apps/server/package.json', server_pkg, json.dumps(server_data))[0])

        dep_bump = json.loads(server_pkg)
        dep_bump['dependencies']['zod'] = '^4.4.99'
        dep_bump['scripts']['dev:debug'] = 'tsx src/main.ts'
        self.assertEqual(compare('apps/server/package.json', server_pkg, json.dumps(dep_bump)), ([], []))
        self.assertEqual(compare('README.md', '# old', '# new'), ([], []))
        vite_cfg = Path('apps/web/vite.config.ts').read_text()
        self.assertEqual(compare('apps/web/vite.config.ts', vite_cfg, vite_cfg + '\n// comment\n'), ([], []))

        # Blocking: playwright.config.ts protected fields changed or unparseable (including shorthand on protected field).
        pw_shorthand_retries = pw_cfg.replace(
            'export default defineConfig({',
            'const retries = 2;\nexport default defineConfig({\n  retries,',
        )
        pw_shorthand_projects = pw_cfg.replace(
            'export default defineConfig({',
            'const projects: any[] = [];\nexport default defineConfig({',
        ).replace(
            pw_cfg[pw_cfg.index('projects: ['):pw_cfg.rindex('],') + 2],
            'projects,',
        )
        for bad_pw in [
            pw_cfg.replace('timeout: 120_000,', 'timeout: 120_000,\n  retries: 2,'),
            pw_cfg.replace('timeout: 120_000,', 'timeout: 120_000,\n  grep: /smoke/,'),
            pw_cfg.replace('timeout: 120_000,', 'timeout: 120_000,\n  grepInvert: /slow/,'),
            pw_cfg.replace('timeout: 120_000,', "timeout: 120_000,\n  testIgnore: ['**/*.spec.ts'],"),
            pw_cfg.replace('timeout: 120_000,', "timeout: 120_000,\n  testMatch: ['**/none.spec.ts'],"),
            pw_cfg.replace("testDir: './apps/web/e2e',", "testDir: './apps/web/empty',"),
            pw_cfg.replace("{ name: 'dark', testMatch: ['**/dark-mode.spec.ts'] },\n", ''),
            pw_cfg.replace("'**/real-stack-smoke.spec.ts',", "'**/real-stack-smoke.spec.ts',\n        '**/auth.spec.ts',"),
            pw_cfg.replace("{ name: 'dark', testMatch: ['**/dark-mode.spec.ts'] }", "{ name: 'dark', retries: 1, testMatch: ['**/dark-mode.spec.ts'] }"),
            pw_cfg.replace('timeout: 120_000,', 'timeout: 120_000,\n  retries: process.env.CI ? 2 : 0,'),
            pw_shorthand_retries,
            pw_shorthand_projects,
            pw_cfg.replace('timeout: 120_000,', 'timeout: 120_000,\n  ...extra,'),
            'const defineConfig = (x: any) => ({ ...x, retries: 9 });\nexport default defineConfig({ testDir: "./apps/web/e2e" });\n',
            'import { defineConfig } from "@playwright/test";\nexport default defineConfig(() => ({ testDir: "./apps/web/e2e" }));\n',
        ]:
            with self.subTest(playwright_mutation=bad_pw[:60]):
                self.assertTrue(compare('playwright.config.ts', pw_cfg, bad_pw)[0])
        self.assertTrue(compare('playwright.config.ts', pw_cfg, None)[0])

        # Positive: extracting non-protected fields (e.g. reporter shorthand, workers expression, trace) passes!
        pw_reporter_shorthand = (
            pw_cfg.replace(
                "import { defineConfig } from '@playwright/test';",
                "import { defineConfig, type PlaywrightTestConfig } from '@playwright/test';",
            )
            .replace(
                'export default defineConfig({',
                "const reporter: PlaywrightTestConfig['reporter'] = [['list'], ['html', { open: 'never' }]];\nexport default defineConfig({",
            )
            .replace(
                "reporter: [['list'], ['html', { open: 'never' }]],",
                'reporter,',
            )
            .replace(
                "locale: 'zh-CN',",
                "locale: 'zh-CN',\n    trace: 'retain-on-failure',",
            )
        )
        self.assertEqual(compare('playwright.config.ts', pw_cfg, pw_reporter_shorthand), ([], []))

        # Blocking: vitest.config.ts protected fields changed or non-static (including shorthand on protected field).
        vt_shorthand_exclude = server_vt.replace(
            'export default defineConfig({',
            "const exclude = ['src/**'];\nexport default defineConfig({",
        ).replace("exclude: ['dist/**', 'node_modules/**'],", 'exclude,')
        for bad_vt in [
            server_vt.replace("include: ['src/**/*.{test,spec}.ts'],", "include: ['src/health.spec.ts'],"),
            server_vt.replace("exclude: ['dist/**', 'node_modules/**'],", "exclude: ['src/**', 'dist/**', 'node_modules/**'],"),
            server_vt.replace("exclude: ['dist/**', 'node_modules/**'],", "exclude: ['dist/**', 'node_modules/**'],\n    passWithNoTests: true,"),
            server_vt.replace("exclude: ['dist/**', 'node_modules/**'],", "exclude: getExcludes(),"),
            vt_shorthand_exclude,
            'const defineConfig = (x: any) => x;\nexport default defineConfig({ test: {} });\n',
        ]:
            with self.subTest(vitest_mutation=bad_vt[:60]):
                self.assertTrue(compare('apps/server/vitest.config.ts', server_vt, bad_vt)[0])
        self.assertTrue(compare('apps/server/vitest.config.ts', server_vt, None)[0])
        self.assertTrue(compare('packages/shared/vitest.config.ts', None,
                                "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { passWithNoTests: true } });\n")[0])

        # Positive: vitest non-protected fields using constants/shorthands/expressions pass cleanly.
        web_vt_ok = (
            web_vt.replace(
                'export default defineConfig({',
                "const reporters = ['default'];\nexport default defineConfig({",
            )
            .replace(
                "environment: 'happy-dom',",
                "environment: 'happy-dom',\n    reporters,\n    root: fileURLToPath(new URL('.', import.meta.url)),\n    testTimeout: 15_000,",
            )
        )
        self.assertEqual(compare('apps/web/vitest.config.ts', web_vt, web_vt_ok), ([], []))

    def test_other_workflows_and_pull_request_target(self):
        for wf_path in (
            '.github/workflows/dual-main-patrol.yml',
            '.github/workflows/finance-crossdb.yml',
            '.github/workflows/saas-recovery-diagnostic.yml',
            '.github/workflows/real-stack-diagnostic.yml',
        ):
            raw = Path(wf_path).read_text()
            doc = read_yaml(raw)
            self.assertEqual(protected_workflow(doc, copy.deepcopy(doc)), [])
            self.assertTrue(compare(wf_path, raw, None)[0])
            perm_up = copy.deepcopy(doc)
            perm_up['permissions'] = {'contents': 'write'}
            self.assertTrue(protected_workflow(doc, perm_up))

            job_key = next(iter(doc['jobs']))
            job_perm = copy.deepcopy(doc)
            job_perm['jobs'][job_key]['permissions'] = {'contents': 'read', 'actions': 'write'}
            self.assertTrue(protected_workflow(doc, job_perm))

            extra_job = copy.deepcopy(doc)
            extra_job['jobs']['sidecar'] = {'runs-on': 'ubuntu-latest', 'permissions': {'contents': 'write'}, 'steps': []}
            self.assertTrue(protected_workflow(doc, extra_job))

            step_del = copy.deepcopy(doc)
            step_del['jobs'][job_key]['steps'].pop()
            self.assertTrue(protected_workflow(doc, step_del))

            if_mod = copy.deepcopy(doc)
            if_mod['jobs'][job_key]['if'] = 'false'
            self.assertTrue(protected_workflow(doc, if_mod))

            prt = copy.deepcopy(doc)
            prt['on'] = {'pull_request_target': None}
            self.assertTrue(protected_workflow(doc, prt))

        fin_doc = read_yaml(Path('.github/workflows/finance-crossdb.yml').read_text())
        fin_cache = copy.deepcopy(fin_doc)
        cache_step = next(s for s in fin_cache['jobs']['finance-crossdb']['steps'] if s.get('name') == 'Cache pnpm store')
        cache_step['with']['key'] = "pnpm-store-v2-${{ runner.os }}-${{ hashFiles('saas/pnpm-lock.yaml') }}"
        self.assertEqual(protected_workflow(fin_doc, fin_cache), [])

        new_prt = (
            'name: Spoof\n'
            'on: [push, pull_request_target]\n'
            'permissions:\n  contents: read\n'
            'jobs:\n  noop:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n'
        )
        self.assertTrue(compare('.github/workflows/new-prt.yml', None, new_prt)[0])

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
        # Dropping real assertions to 0 or by >50% blocks (even if decoy strings/templates/comments remain).
        self.assertTrue(compare('src/x.test.ts', 'expect(x).toBe(1)', '')[0])
        self.assertTrue(compare('src/x.test.ts', 'expect(x).toBe(1)', '// expect(x).toBe(1)')[0])
        self.assertTrue(compare('src/x.test.ts', 'assert.ok(docs.length)',
                                'const decoy = "assert.ok(docs.length) and expect(x)";')[0])
        self.assertTrue(compare('src/x.test.ts', 'assert.ok(docs.length)',
                                'const decoy = `template assert.ok(docs.length)`;')[0])
        self.assertTrue(compare('src/x.test.ts',
                                'expect(a).toBe(1); expect(b).toBe(2); expect(c).toBe(3);',
                                'expect(a).toBe(1);')[0])
        # Positive: editing help/fixture strings containing call examples while keeping the single real assertion!
        before_help = (
            'const help = "examples: assert.ok(a) and expect(b).toBe(1)";\n'
            'const tpl = `more text: assert.equal(x, y) ${docs.length}`;\n'
            'assert.ok(docs.length);\n'
        )
        after_help = (
            'const help = "plain help description";\n'
            'const tpl = `plain template ${docs.length}`;\n'
            'assert.ok(docs.length);\n'
        )
        self.assertEqual(compare('src/x.test.ts', before_help, after_help), ([], []))
        # Template interpolation containing real code assertion is still counted as code.
        self.assertTrue(compare('src/x.test.ts', 'const s = `${expect(a).toBe(1)}`;', 'const s = `plain`;')[0])
        # Minor decrease (<= 50% and remaining > 0) stays a non-blocking note.
        errors, notes = compare('src/x.test.ts',
                                'expect(a).toBe(1); expect(b).toBe(2); expect(c).toBe(3);',
                                'expect(a).toBe(1); expect(b).toBe(2);')
        self.assertFalse(errors)
        self.assertIn('assertion count decreased', notes)
        errors_half, notes_half = compare('src/x.test.ts',
                                          'expect(a).toBe(1); expect(b).toBe(2);',
                                          'expect(a).toBe(1);')
        self.assertFalse(errors_half)
        self.assertIn('assertion count decreased', notes_half)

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
            case.write_text('expect(x).toBe(1); expect(y).toBe(2); expect(z).toBe(3);')
            base = commit()
            (root/'guard.py').write_text('exit(0)')
            case.write_text('expect(x).toBe(1); expect(y).toBe(2);')
            minor_drop = commit()
            trusted = root/'trusted.py'
            trusted.write_bytes(subprocess.check_output(['git', 'show', base + ':guard.py'], cwd=root))
            def run(head):
                return subprocess.run([sys.executable, '-I', str(trusted), base, head], cwd=root,
                                      text=True, capture_output=True)
            result = run(minor_drop)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('assertion count decreased', result.stdout)
            case.write_text('it("case", fn)')
            zero_drop = run(commit())
            self.assertNotEqual(zero_drop.returncode, 0)
            self.assertIn('assertion count dropped', zero_drop.stdout)
            case.unlink()
            result = run(commit())
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('deleted test', result.stdout)


if __name__ == '__main__':
    unittest.main()
