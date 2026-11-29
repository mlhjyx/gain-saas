# 文档目录与维护规则（gain-saas）

> 文档 ID：`DOC-DOCUMENTATION-RULES-GAIN-SAAS-001`
> 生命周期：`GUIDE`
> 制定日期：2026-10-25（2026-11-04 改为单一源引用，原副本与 backend 仅一行差异且含悬空链接）
> 最后核验：2026-11-30（PR 5a 核对 CI 的分类与必需步骤）
> 适用范围：gain-saas 仓的文档放置与维护。

本仓不再维护独立的文档目录规则副本。规则的唯一正文以 backend 仓 `docs/documentation-rules.md` 为准（含第 8 节「文档角色表」）；两仓规则若出现差异，以 backend 版本为准并回写本仓差异清单。

## 1. 本仓差异

- 文档根为 `docs/`，人类入口为 [docs/README.md](README.md)，当前状态页为 [docs/status/current.md](status/current.md)。当前 `docs/` 下目录为 `api/`、`prd/`、`status/`、`technical/`（含 `technical/adr/`）、`engineering/`、`evidence/`、`changelog.d/`、`superpowers/plans/`、`archive/`（`archive/status/` 收状态页外移的历史原文）；随代码原位维护的文档包括 `apps/web/PRODUCT.md`、`deploy/*.md` 与 `packages/*/README.md`。文档导航列出现役入口，各目录仍保留自己的专题和历史记录。本仓没有 `modules/`、`shared/`。
- 发布顺序与阶段目标不在本仓维护；产品发布顺序的唯一来源是 backend 的 [docs/status/release-plan.md](https://github.com/mlhjyx/global-backend/blob/main/docs/status/release-plan.md)，本仓不建 `roadmap/`。
- 历史文档（含一期 `DRAFT` PRD/技术方案、旧交付读数与历史证据）保留原文与原日期，只标注时效与 successor 指针，不在多处复制实时状态或运行开关值。
- 本仓暂无 `docs-verification` 机器政策；新增文档沿用 backend 规则的生命周期元数据约定（`> 文档 ID`、`> 生命周期`、`> 最后核验`）。
- PR 和 main push 按同一规则检查两个 Git tree。已登记的纯说明改动可跳过 workspace 构建、测试、术语与日期检查及浏览器分片。代码包内的 Markdown、分类器本身、特殊文件模式和未知路径运行完整检查。具体路径见[分类器](../scripts/classify-ci.mjs)。
- 每次 CI 都从已提交的策略扫描秘密。PR 使用事件基线的策略。构建任务校验工作流拓扑、固定合同、生成类型及[实际引擎调用清单](../packages/engine-client/used-operations.json)。接口调用变化后运行 `node scripts/engine-call-surface.mjs --write` 更新清单。代码改动还运行 Web 类型检查与真库测试。
- `e2e` 汇聚读取同 workflow、同 head 的各次执行。适用时须有四个不同分片，每片至少一个实际通过的用例。必需测试首败后重跑时，PR 须保留晚于最近失败的 `ci-test-rerun-approved` 标签，当前执行的必需步骤也须全部成功。历史 attempt 经 API 确认为取消且没有 job 时跳过，取消前已有的失败仍计入。合同 breaking 检查使用专用审批标签。合入 main 后如合同变化，按提交查找合入的 PR，核对标签与合入前的时间线记录。
- PR 的门禁降级检查从事件 base 提取脚本。仅在基线及其历史从未包含守卫时作首次引入提示。后续删除测试、添加跳过或独占标记、弱化受保护步骤会阻断。扫描策略加载与扫描器须相邻。守卫和门禁脚本的改动单独列出，独立审查人须在 PR 中明确确认；单改脚本只报告，命中门禁放宽规则时阻断并按 O-C 核对负责人签名回执。测试文件内的断言数下降会报告给审查人。[CI 工作流](../.github/workflows/ci.yml)

纯文档变更须人工核对入口链接、锚点与事实来源，也可在工作区运行跨仓只读检查，命令见 [Backend 文档自动校验](https://github.com/mlhjyx/global-backend/blob/main/docs/governance/docs-verification.md)。

## 2. 引用

- 规则正文（本机）：`/global/backend/docs/documentation-rules.md`
- 规则正文（GitHub）：[global-backend/docs/documentation-rules.md](https://github.com/mlhjyx/global-backend/blob/main/docs/documentation-rules.md)
- 跨仓文档门户（GitHub）：[global-backend/docs/README.md](https://github.com/mlhjyx/global-backend/blob/main/docs/README.md)
- 跨仓校验说明（GitHub）：[global-backend/docs/governance/docs-verification.md](https://github.com/mlhjyx/global-backend/blob/main/docs/governance/docs-verification.md)
