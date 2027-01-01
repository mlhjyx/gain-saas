# GainOS SaaS AI 开发工作流

> 通用任务路由、反手搓十二步、提示词资产（`P01–P10` / `E01–E07` / `X01–X05`）、跨体系独审与验收规范见 `/global/local-config/ai-workflow/README.md`；按模块速查验证入口见 [模块验证地图](../verification-map.md)。本文件仅保留 Gain-SaaS 仓库专属约束、本地检查脚本与长期回归清单。

## SaaS 约束

- 保持纯入站归单、同一客户多笔采购和运营身份独立。
- 退订、禁联、外发许可、渠道合同和真实发送规则由相关模块和现有检查守护。
- 主库与渠道库分别核对迁移授权、目标库和旧版兼容性。
- 遵循反手搓与禁硬编码规则：先复用已装依赖与原生 API，严禁引入 AGPL/GPL/LGPL/ODbL/CC BY-SA/CC BY-NC 依赖或内嵌数据集，禁止前后端双写限额/国家/语言/免费邮箱硬编码表。
- 页面、服务、Worker 和构建行为变更后运行仓库现有验证入口；真实外发、发布、迁移、权限、生产、付费和其他不可逆动作保留人工门。

## 代码与文档索引（gainos-index + QMD）

- 代码定位、调用链、字段追踪或跨仓影响面优先用 `gainos-index` MCP（`gainos_need`、`gainos_batch`、`gainos_field`、`detect_changes`、`trace_path`）或 CLI `/global/gainos-index` 完成首轮检索，再精确读源码核实。
- 在独立 worktree 中可用 `/global/gainos-index` 查主线基线并结合本树 `git diff` 核对未提交改动；QMD 命中仅作 `reference_only` 静态参考。
- 跨仓已拍板定稿以 `/global/docs/README.md` 为准，未拍板草案位于 `/global/proposals/`，一次性执行留证按月落入 `/global/deliverables/runs/YYYY-MM/`。

## 本地检查与回执

在本仓库里用当前工作树的 [检查脚本](../../scripts/agent-check.mjs)。先按根 package.json 选择 Node 与 pnpm，目录名可以与项目名不同。

- 快速检查使用 `node scripts/agent-check.mjs --mode fast --json`，覆盖基线差异和改动的 JavaScript 语法。只检查这些内容，不能证明 TypeScript、功能或集成正确。
- 应用变更需要本地完整检查时使用 `node scripts/agent-check.mjs --mode full --json`，会生成 Prisma Client、构建服务端与全部前端（含 `apps/web`、`apps/web-next` 与 `apps/admin-web`）、运行工作区类型检查，并执行下文登记的全部长期回归。缺少必需依赖时应先恢复锁定依赖。迁移、渠道或发布变更另查 `scripts/check-migration-policy.mjs`、`scripts/check-outreach-contracts.mjs` 和 `scripts/check-publish-contracts.mjs`。
- 以明确范围进行审查时，传入 `--base <完整提交号>`。用 `--out <任务证据路径>` 保留回执。退出码 0 表示所选检查通过，1 表示失败，2 表示证据不完整。远端 CI 另计。

[Codex](../../.codex/hooks.json) 和 [Antigravity](../../.agents/hooks.json) 从各自项目入口调用同一个 [Stop 脚本](../../scripts/agent-stop-hook.mjs)，统一使用当前 `PATH` 中的仓库认可 `node` 运行时（不在仓库 Hook 中硬编码个人目录路径）。工作树无未提交或未跟踪改动时直接跳过且不写回执；有改动时仅检查 `fast`（`git diff --check` 与 `.js/.mjs/.cjs` 语法，不覆盖 TS/Vue/Prisma），首个确定失败最多请求一次续修，保留原任务权限。续修后仍失败、检查不完整或工具不可用时，报告剩余问题。默认回执目录为 `/tmp/gainos-agent-check`，可用 `AGENT_CHECK_RECEIPT_DIR` 指定独立目录。宿主退出成功时仍需核对回执。

从工作区父目录启动、宿主未加载项目配置或 Hook 尚未受信任时，在目标仓库手动运行对应检查。新工作树先核对项目规则、脚本和信任状态。需要回滚时先停用受影响的项目 Hook，再按本次版本和差异恢复对应文件，保留其他工作。

## 合并前的候选验证

1. 主控从原始需求写出要观察的业务结果和不能破坏的行为。结合差异、依赖、历史故障和现有回归，决定验证的角色、入口、正常路径与反例。实现中先复现和定向检查，影响共享能力、权限、数据结构或范围不清时扩大到相关消费者。纯说明文档核对内容和链接，规则及可执行配置实测行为。
2. 在独立工作树用 `node scripts/agent-check.mjs --mode candidate --base <目标主干提交> --json --out <仓外新文件>` 取得本次构建。需要下述固定回归或现有双仓配对工具时，直接把模式改为 `full`，不用先执行一次 candidate。普通文档跳过应用构建。未提交输入只产生草稿。共享主机上用 `gctl job run "$PWD" --` 托管重任务，交互验收期间释放构建队列。用合成身份和隔离数据，不能将预览地址当作数据隔离凭证。
3. AI 在与风险相称的隔离环境中亲自走通实际受影响的业务。有页面时从界面进入并刷新复核，后台工作需触发任务并追到最终结果。以存储和下游读回交叉核对。子任务交回原始需求、预期、实际、版本和未测项。保持有效通过项，失败先区分业务、代码、测试与环境，改动后重建受影响部分并复测。同因再失败时重查假设，不能降标、盲目重跑或无关重构。
4. [候选检查](../../scripts/candidate-check.mjs)在构建前选范围。CI 校验本次合并候选、受影响制品和必要工程回归，汇总核对提交。构建回执为 `built`，文档为 `documentation`，不签发业务结果。固定场景只由显式的本地完整检查执行。[反例测试](../../scripts/regression/candidate-check.test.mjs)覆盖范围、身份与错版拒绝。
5. 合入前核对最终提交、目标主线、实际制品、环境、测试证据和适用的非作者独审。双仓变更按真实依赖核对配对版本。共享完整实例从部署到验收和异步写入结束由一位主控持有，交还后才能换版。证据失效只重验受影响的结论，缺证先补齐。合并和生产发布分别授权。

CI 仅在改动全部位于同一个前端的 `src` 且文件类型可识别时，只构建和检查该前端及所需共享包。跨应用、服务端、依赖、配置和未知范围仍执行全仓构建、类型与服务端回归。合同与密钥检查保留。

AI 自主浏览器验收可在本机工作树前台执行 `node scripts/regression/candidate-e2e.test.mjs --interactive --receipt <完整路径>`，复用刚才的构建。它为现有员工场景启动独立数据库和仅回环可达的临时服务。临时登录信息仅供本次合成身份，禁止记录到报告。保持标准输入，按业务目标自行操作，输入 `read` 从数据库独立读回，输入 `quit` 结束并回收。没有回执仅供探索。启动、读回和退出均不自动判定通过。其他角色、配对服务和后台任务应按实际影响补测。

[工作台旅程](../../scripts/regression/candidate-e2e.test.mjs)需要本机 Chrome 和锁定的 Playwright 驱动。先用仓内 `apps/web/.env.example` 在隔离工作树准备公开构建参数，不加载生产配置。单仓路径使用临时 PostgreSQL、真实构建的服务端和 SPA。浏览器检查匿名拒绝、员工登录、修改自己的采购项目、刷新和持久化读回、退出后拒绝及页面错误。管理后台、其他业务入口和上游引擎须按实际改动另验。

## 方法与证据

本机详细提示词和研究步骤可从 `/global/local-config/ai-workflow/README.md` 按需读取。外部研究受阻时保留已查证的项目事实，写明缺口。不能由一次检索无结果推断需要自研。用户要求大胆探索时，给出可衡量目标、反例、最小实验和停止条件。把希望实现的结果与已有证据分开。

检索列表、标题和摘要只能帮助发现候选。重要结论应给出实际打开的原文链接或源码位置，写清它支持的具体事实、适用版本和反例。未读原文时保留候选状态。仅有一个来源时标记已观察，独立交叉核对或项目实验支持的部分才可标记已验证。外部方案可行与本项目已通过验证要分别报告。

通过 T3 接手时，用本次实际运行的提供方实例、执行模型和工具回执确认能力。独立终端可能使用不同账号。遇到额度或认证问题，先核对相应实例的身份和用量，不跨账号推断，不在交付文件中记录完整账号或凭据。

## 长期维护与回归

以[工作台产品定义](../../apps/web/PRODUCT.md)和[文档索引](../README.md)为长期依据。变更前查调用方、历史决定和失败案例，先说明必须保留的用户行为。重要取舍在对应模块现有文档记录日期、问题、替代路线、依据、代价和复审条件，关联真实回归，避免另立重复总纲。

除上述候选检查外，以下长期回归在本地 `agent-check --mode full` 和涉及服务端的 CI 中执行，仅使用合成数据。`fast` 仅作差异与 JS 语法快检。

- [mail-evidence.test.mjs](../../scripts/regression/mail-evidence.test.mjs)：退订识别与单收件人退信分类回归；
- [admin-cost.test.mjs](../../scripts/regression/admin-cost.test.mjs)：管理端费用快照精度与口径回归；
- [admin-search.test.mjs](../../scripts/regression/admin-search.test.mjs)：管理端客户目录检索与权限边界回归；
- [available-admin.test.mjs](../../scripts/regression/available-admin.test.mjs)：工作空间可用管理员校验回归；
- [health-recovery.test.mjs](../../scripts/regression/health-recovery.test.mjs) 通过回环 HTTP 核对主站就绪状态码、渠道心跳故障隔离和独立管理进程的恢复锁。
- [employment.test.mjs](../../scripts/regression/employment.test.mjs)：企业身份、员工任职与持续个人授权（F04/F05）回归；
- [pending-owner.test.mjs](../../scripts/regression/pending-owner.test.mjs)：待交接负责人冻结与受限邮件来源保护回归；
- [purchase-handover.test.mjs](../../scripts/regression/purchase-handover.test.mjs)：采购项目单人交接（E03-F）与关联跟进一致性回归；
- [linkedin-account.test.mjs](../../scripts/regression/linkedin-account.test.mjs) 覆盖公司页授权、固定页变更和共享档案解绑。
- [linkedin-distribution.test.mjs](../../scripts/regression/linkedin-distribution.test.mjs) 覆盖平台开关、素材、混合草稿及历史筛选。
- [linkedin-execution.test.mjs](../../scripts/regression/linkedin-execution.test.mjs) 覆盖 Worker 发前核验、目标身份与原单回执核对。
- [employee-customer-read.test.mjs](../../scripts/regression/employee-customer-read.test.mjs) 覆盖员工客户、交付与联系人权限、来源和返回前复核。
- [employee-task-read.test.mjs](../../scripts/regression/employee-task-read.test.mjs) 覆盖任务责任历史、分项读取许可与员工任务、运行摘要的权限边界。
- [employee-organization.test.mjs](../../scripts/regression/employee-organization.test.mjs) 覆盖部门、调岗、指定下属、失权与恢复。与任务读取共用[独立 PostgreSQL 夹具](../../scripts/regression/employee-postgres-fixture.mjs)，每套测试使用单独的临时库。
- [employee-operation-review.test.mjs](../../scripts/regression/employee-operation-review.test.mjs) 用隔离 PostgreSQL 分别复核员工原始请求、当前管理范围、原单审计、调岗和暂停后的状态。固定请求号不能替代原办理人和请求内容。清单及在途业务无证据时保持待核。
- [employee-run-identification.test.mjs](../../scripts/regression/employee-run-identification.test.mjs) 用独立数据库连接核对暂停决定和手动调查原单，覆盖企业隔离、关联冲突、迟到受理、分页和只读快照。只验证本地候选识别，不申请停止或授予查看权。
- [employee-pause-boundary.test.mjs](../../scripts/regression/employee-pause-boundary.test.mjs) 在独立 PostgreSQL 18 中核对暂停序号、空号历史、并发与回滚。辅助核对失效时仍验证暂停、撤销会话和审计。序号不能授予业务操作权。
- [employee-discovery-authority.test.mjs](../../scripts/regression/employee-discovery-authority.test.mjs) 在临时 PostgreSQL 18 中核对受管手动调查的原确认、分配和发送前个人许可。覆盖停权恢复、同号重放、换人和缺证，检查已有回执仍可核对。引擎为受控替身。真实引擎配对、工作流停止和费用核对另验。
- 2026-12-28，受管调查的续取也在这组回归中核对。申请新一次续取，须能证明源运行、原分配、原确认和本人的连续许可。已有操作号按最初的源运行、目标和结果版本核对。重放不能重新消耗额度，不能把新估算替换成原请求，历史缺证只按原记录查回。对照同号并发、源结果晚变或不可用、恢复登录、未受管兼容路径及独立的人工审核重送。合并前在隔离环境用实际服务端和引擎核对请求数、原单关联及状态，保持原引擎请求摘要不变。
- 调查完成事件先入箱。只有原请求、任务、尝试、计划和运行号核实一致，才可更新终态并产生一次站内通知。提前到达的结果等原号查回，运输 ACK 只表示已收件。放弃后的迟到结果、正文变化及矛盾回执保留原决定，通过原运营权限查看 `GET /api/ops/workspaces/:workspaceId/dispatch-reviews?view=receipts`，不得据此重发或认定费用。上述调查回归还覆盖误投其他任务、同号改文、相反结果换序、迟拒、删除后重投及重启恢复。合并前用实际引擎和两个服务端进程验证站内通知、实时进度、已读删除和原单记录。
- [employee-business-sharing.test.mjs](../../scripts/regression/employee-business-sharing.test.mjs) 核对可授依据、负责人审批、限定部门、单项资源和授权失效。
- [employee-shared-reads.test.mjs](../../scripts/regression/employee-shared-reads.test.mjs) 核对任务、运行、采购、客户及跟进的摘要读取、历史起点与撤销。与审批套件共用[合成授权夹具](../../scripts/regression/employee-sharing-fixture.mjs)。
- [employee-resource-approval.test.mjs](../../scripts/regression/employee-resource-approval.test.mjs) 核对分项审批、上级依据、材料版本、任期及撤销。以下两套共用[隔离审批夹具](../../scripts/regression/employee-resource-fixture.mjs)。
- [employee-quote-read.test.mjs](../../scripts/regression/employee-quote-read.test.mjs) 核对报价版本与单一附件的独立授权、内容校验和解密时点。
- [employee-resources.test.mjs](../../scripts/regression/employee-resources.test.mjs) 覆盖单项目导出、受限运行、授权回查、资料、引用、丢弃审计和缺少卖方依据的独立跟进。
- [vertical-pack-sourcing.test.mjs](../../scripts/regression/vertical-pack-sourcing.test.mjs) 覆盖行业包目录 BFF 显式鉴权代理、跨空间与受限身份 403 阻断、创建查询计划四字段快照上送与计划/运行可空回显，以及已有旧计划时切换行业包防误确认旧计划守卫。

新增长期用例须有明确不变量、正常与失败对照、能使测试失败的反例，并同步登记到仓库检查（`scripts/check-repository.mjs`）、本地 `full`（`scripts/agent-check.mjs`）和 CI。普通临时探针仍留在任务证据目录，不整目录放行。脚本和规则不得依赖个人目录。

[优先复核热点](../../apps/web/src/api/gainos.ts)在多条业务路径间共享。修改前查最近提交、同文件在途工作和上下游，指定唯一写入人。文件超过 1000 行仅作筛查提示。修改高频共享逻辑时先固定行为，评估能否用现有接口或独立模块缩小改动范围，禁止为行数而搬代码。涉及核心路径的独审必须比对原始目标和最终差异，并保留退回与复验记录。
