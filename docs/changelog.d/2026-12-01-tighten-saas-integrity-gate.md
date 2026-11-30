---
date: 2026-12-01
title: 收紧门禁降级检测器并补齐检查运行注释分页读取
---

- 起因：CI-P9 Gemini 终审发现 `scripts/ci_integrity.py` 未覆盖工作区 `package.json` 测试与安装期递归脚本、`playwright.config.ts`/`vitest.config.ts` 过滤与重试配置、`ci.yml` 辅助步骤命令与测试前 `PATH`/`GITHUB_PATH`/`GITHUB_ENV` 注入、工作流与必需作业 `env`/`defaults`、测试文件清空或过半删减断言，以及巡检/对账/诊断/恢复工作流的权限提升、步骤删改与 `pull_request_target` 触发（NEW-P1-2 S-Gate-1/2/3、NEW-P3-3）；同时 `scripts/e2e-gate.mjs` 读取检查运行注释未走分页扁平化。
- 改动：在 `scripts/ci_integrity.py` 枚举仓内全部非 `node_modules` 的 `package.json` 与 `pnpm-workspace.yaml` 成员声明，保护全部生命周期脚本及从根生命周期与必需步骤命令可达的脚本闭包（含 `postinstall` 递归触发的 6 个嵌套成员包 `stub`，动态不明时按同名脚本全部纳入）；新增静态配置解析锁定 `playwright.config.ts` 与 Vitest 配置的受保护字段（非保护字段支持常量、表达式与属性简写，受保护字段无法静态解析即阻断）；取消辅助步骤整段免检并拦截测试前环境变量/路径注入及 `env`/`defaults` 变化；剥离注释与字符串/模板静态字面量（保留插值代码）统计有效断言，单文件降为 0 或降幅超过 50% 升级为阻断；为四份非主工作流补齐权限提升、步骤子序列与全局 `pull_request_target` 拦截；`scripts/e2e-gate.mjs` 将检查运行注释改为 `get(path, "annotations")` 分页扁平化读取；同步更新 `docs/documentation-rules.md`。
- 测试：在临时副本复现基线版放行与独立审查指出的 6 个嵌套 `stub` 安装脚本反例、字符串文案误报与 `reporter` 属性简写误报，验证新版全部精确阻断或放行，并在 `scripts/ci_integrity_test.py` 与 `scripts/e2e-gate.test.mjs` 补齐正反例单测；用 `main` 版 `ci_integrity.py` 复算本分支差异确认 0 阻断。
- 未做：同一 PR 同时修改工作流启动段、检测器与自测仍属已接受并由独立审查兜底的 P1 边界；若仓库改为私有需同步为 `e2e` 汇聚作业补充 `checks: read`；#291 亦改动 `e2e-gate.mjs` 与 `playwright.config.ts`，后合入者需同步重算。
