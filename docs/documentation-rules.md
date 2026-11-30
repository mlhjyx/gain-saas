# 文档目录与维护规则（gain-saas）

> 文档 ID：`DOC-DOCUMENTATION-RULES-GAIN-SAAS-001`
> 生命周期：`GUIDE`
> 制定日期：2026-10-25（2026-11-04 改为单一源引用，原副本与 backend 仅一行差异且含悬空链接）
> 最后核验：2026-12-01（收紧门禁降级检测范围并补齐检查运行注释分页与私有仓权限说明）
> 适用范围：gain-saas 仓的文档放置与维护。

本仓不再维护独立的文档目录规则副本。规则的唯一正文以 backend 仓 `docs/documentation-rules.md` 为准（含第 8 节「文档角色表」）；两仓规则若出现差异，以 backend 版本为准并回写本仓差异清单。

## 1. 本仓差异

- 文档根为 `docs/`，人类入口为 [docs/README.md](README.md)，当前状态页为 [docs/status/current.md](status/current.md)。当前 `docs/` 下目录为 `api/`、`prd/`、`status/`、`technical/`（含 `technical/adr/`）、`engineering/`、`evidence/`、`changelog.d/`、`superpowers/plans/`、`archive/`（`archive/status/` 收状态页外移的历史原文）；随代码原位维护的文档包括 `apps/web/PRODUCT.md`、`deploy/*.md` 与 `packages/*/README.md`。文档导航列出现役入口，各目录仍保留自己的专题和历史记录。本仓没有 `modules/`、`shared/`。
- 发布顺序与阶段目标不在本仓维护；产品发布顺序的唯一来源是 backend 的 [docs/status/release-plan.md](https://github.com/mlhjyx/global-backend/blob/main/docs/status/release-plan.md)，本仓不建 `roadmap/`。
- 历史文档（含一期 `DRAFT` PRD/技术方案、旧交付读数与历史证据）保留原文与原日期，只标注时效与 successor 指针，不在多处复制实时状态或运行开关值。
- 本仓暂无 `docs-verification` 机器政策；新增文档沿用 backend 规则的生命周期元数据约定（`> 文档 ID`、`> 生命周期`、`> 最后核验`）。
- PR 和 main push 按同一规则检查两个 Git tree。已登记的纯说明改动可跳过 workspace 构建、测试、术语与日期检查及浏览器分片。代码包内的 Markdown、分类器本身、特殊文件模式和未知路径运行完整检查。具体路径见[分类器](../scripts/classify-ci.mjs)。
- 每次 CI 都从已提交的策略扫描秘密。PR 使用事件基线的策略。构建任务校验工作流拓扑、固定合同、生成类型及[实际引擎调用清单](../packages/engine-client/used-operations.json)。接口调用变化后运行 `node scripts/engine-call-surface.mjs --write` 更新清单。代码改动还运行 Web 类型检查与真库测试。
- `e2e` 汇聚读取同 workflow、同 head 的各次执行。适用时须有四个不同分片，每片至少一个实际通过的用例。必需测试首败后重跑时，PR 须保留晚于最近失败的 `ci-test-rerun-approved` 标签，当前执行的必需步骤也须全部成功。历史 attempt 经 API 确认为取消且没有 job 时跳过，取消前已有的失败仍计入。作业被取消且其中已开始的非准备步骤被中断时，分页读取该作业全部检查运行注释判定：含平台超时注释（`has exceeded the maximum execution time`）即计为测试失败（GitHub 对超时作业只报 `cancelled`），手动或并发取消不计；注释取不到即拒绝（公开仓可直接读取检查运行注释，若转为私有仓须为 `e2e` 汇聚作业补 `checks: read` 权限）。合同 breaking 检查使用专用审批标签。合入 main 后如合同变化，按提交查找合入的 PR，核对标签与合入前的时间线记录。
- PR 的门禁降级检查从事件 base 提取脚本。仅在基线及其历史从未包含守卫时作首次引入提示。后续删除测试、添加跳过或独占标记、弱化受保护步骤或工作流环境（`ci.yml` 的 `env`/`defaults`、辅助步骤命令及测试前注入 `PATH`/`GITHUB_PATH`/`GITHUB_ENV`，以及巡检/对账/诊断/恢复工作流的权限提升、步骤删改与任何工作流新增 `pull_request_target`）、改动 `pnpm-workspace.yaml` 成员声明或仓内任意层级 `package.json` 的生命周期脚本与从根生命周期及必需步骤可达的脚本（含 `postinstall` 递归调用的 `stub` 等，调用链动态不明时按同名脚本全部纳入）、放宽或删减 `playwright.config.ts`（`retries`、`testDir`、`testMatch`/`testIgnore`、`grep`/`grepInvert`、`projects`）与 Vitest 配置（`include`/`exclude`/`passWithNoTests`，仅要求上述受保护字段可静态解析，无法静态可靠解析同样拒绝）均会阻断。扫描策略加载与扫描器须相邻。守卫和门禁脚本的改动单独列出，独立审查人须在 PR 中明确确认；单改脚本只报告，命中门禁放宽规则时阻断并按 O-C 核对负责人签名回执。测试文件剥离注释与字符串/模板字面量正文（保留模板插值代码）后统计有效断言调用：单文件断言数降为 0 或降幅超过 50%（剩余断言少于原有一半）会直接阻断，其余小幅下降仅输出提示供审查人核对（兼顾正常重构合并断言时的小幅波动，同时拦截清空断言或大面积删减断言保留空壳用例的静默弱化）。[CI 工作流](../.github/workflows/ci.yml)
- O-C 回执由负责人在可信 Backend checkout 运行 `node scripts/sign-ci-relaxation.mjs --repository mlhjyx/gain-saas --pr "$PR" --checkout "$SAAS_CHECKOUT" --reason "$REASON" --review-ref "$REVIEW_URL" --expires-at "$EXPIRES_UTC" --key "$OWNER_SSH_KEY"` 签发。先在 SaaS checkout 执行 `git fetch --no-tags origin main "refs/pull/$PR/merge"`，确认阻断项与独立审查，再把工具生成的 JSON 与 .sig 文件按打印命令提交至 SaaS 专用分支 `ci-relaxation-receipts` 并重跑。回执路径为 `receipts/<base_sha>/<findings_sha256>.json`，摘要按检测器原顺序对命中数组执行 ECMAScript `JSON.stringify` 后取 UTF-8 SHA-256。专用签名域 `gainos-ci-gate-relaxation`，有效期自签发起最多七天。每轮按 base 公钥登记、真实 PR head 与测试合并结果核对。缺失、超期、签名或绑定错误均阻断。删除专用分支中的回执可撤销后续重跑的授权。[Backend 签发说明](https://github.com/mlhjyx/global-backend/blob/main/docs/backend/ci-merge-automation.md)


纯文档变更须人工核对入口链接、锚点与事实来源，也可在工作区运行跨仓只读检查，命令见 [Backend 文档自动校验](https://github.com/mlhjyx/global-backend/blob/main/docs/governance/docs-verification.md)。

## 2. main 合并保护与紧急处理流程

跨仓合并保护原则与紧急处置规范以 `global-backend` 的 [`docs/backend/ci-merge-automation.md`](https://github.com/mlhjyx/global-backend/blob/main/docs/backend/ci-merge-automation.md) 为准，本节同步记录 `gain-saas` 自身的 `main` ruleset 真实状态与同口径紧急处理流程。

### 2026-11-30 ruleset 切换状态（产品负责人授权 O-A/O-B）

经产品负责人 2026-11-30 04:00 CST 批准 O-A 与 O-B 按推荐执行，并在隔离演练通过且 `main` 连续 6 次推送四片 `e2e` 全绿后，主控于 `2026-11-30T10:55:36.947+08:00` 切换 `mlhjyx/gain-saas` 的 `protect-main`（ruleset ID `27093506`，`enforcement: active`，作用于 `~DEFAULT_BRANCH`）并读回确认：

| 项目 | 切换前（`saas-ruleset-before-20261130T105516.json`） | 切换后读回（`saas-protect-main-after.json`） |
| --- | --- | --- |
| `strict_required_status_checks_policy` | `false` | `true`（合并前必须同步最新 `main`） |
| `allowed_merge_methods` | `["squash"]` | `["squash"]`（仅允许 squash） |
| `bypass_actors` / `current_user_can_bypass` | `RepositoryRole` `actor_id: 5` `bypass_mode: "always"` / `"always"` | `[]` / `"never"`（移除管理员常设绕过） |
| `required_status_checks` | `build · test · contract`、`secret scan`（2 项，未绑定来源） | `build · test · contract`、`secret scan`、`e2e`（3 项，全部绑定 `integration_id: 15368` GitHub Actions） |

其余规则保持不变：禁止 deletion 与 non-fast-forward、`required_approving_review_count: 0`、`require_code_owner_review: false`、`dismiss_stale_reviews_on_push: true`、`required_review_thread_resolution: true`、`require_extra_approval_for_unattributed_changes: true`。

- **读回证据位置**：切换前导出、目标载荷、PUT 回执、切换后读回与回退载荷存放在工作区 `/global/deliverables/ci-cd-engineering-reconstruction/cicd-20261130/evidence/ruleset-switch/`（`saas-ruleset-before-20261130T105516.json`、`saas-protect-main-target.json`、`saas-protect-main-put-response.json`、`saas-protect-main-after.json`、`saas-protect-main-rollback.json`）。
- **真实 PR 证据**：切换后在途的 Dependabot PR #281 合并状态立即变为 `BEHIND`（要求先同步最新 `main`）。
- **旧演练 ruleset**：本仓另有 2026-11-11 的旧演练 ruleset `27039581`（`ci-f03-rehearsal-20261111`）仍处于 `active`，不属本次切换范围，仅如实提及、不做改动。

### 紧急处理流程

去掉管理员常设绕过（`bypass_actors: []`）后，若遇紧急情况（例如 GitHub Actions 平台故障导致必需检查无法产生结果、需要紧急止血或回退），按以下流程由产品负责人本人执行（与 Backend [`ci-merge-automation.md#紧急处理流程`](https://github.com/mlhjyx/global-backend/blob/main/docs/backend/ci-merge-automation.md#%E7%B4%A7%E6%80%A5%E5%A4%84%E7%90%86%E6%B5%81%E7%A8%8B) 保持一致，如有细则更新以 Backend 文档为准）；**研发 Agent 不得自行修改 ruleset、仓库设置或分支保护权限**：

1. 先暂停受影响仓的常规合并与发布。
2. 记录故障现象、精确对象 SHA、唯一必要动作、授权者、操作者和恢复截止时间。
3. 由产品负责人本人先备份当前 ruleset 完整配置，再在 GitHub 网页临时修改该仓 `protect-main` ruleset，只做完成该动作所需的最小变更，只执行已登记的这一项必要动作。
4. 临时修改生效后，无论紧急动作成功、失败还是中止，都立即用备份恢复原 ruleset 配置；到达登记的恢复截止时间仍未完成的，立即停止该动作并同样进入恢复。恢复后读回确认（`strict_required_status_checks_policy: true`、三项必需检查全部绑定 `integration_id: 15368`、仅 `squash`、`bypass_actors: []`、`current_user_can_bypass: "never"`）。
5. 核对 GitHub rule-suite 记录、主线最新状态以及至少一个应被规则拒绝的反例，确认保护有效后再解除合并与发布冻结。
6. 若无法恢复原 ruleset 或核对不通过，必须维持冻结并立即通知产品负责人处理，不得在保护缺失状态下恢复常规合并。

## 3. 引用

- 规则正文（本机）：`/global/backend/docs/documentation-rules.md`
- 规则正文（GitHub）：[global-backend/docs/documentation-rules.md](https://github.com/mlhjyx/global-backend/blob/main/docs/documentation-rules.md)
- 跨仓 CI、合并保护与紧急处理权威规范（GitHub）：[global-backend/docs/backend/ci-merge-automation.md](https://github.com/mlhjyx/global-backend/blob/main/docs/backend/ci-merge-automation.md)
- 跨仓文档门户（GitHub）：[global-backend/docs/README.md](https://github.com/mlhjyx/global-backend/blob/main/docs/README.md)
- 跨仓校验说明（GitHub）：[global-backend/docs/governance/docs-verification.md](https://github.com/mlhjyx/global-backend/blob/main/docs/governance/docs-verification.md)
