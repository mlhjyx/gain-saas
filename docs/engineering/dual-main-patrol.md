# 双 main 每日巡检回执

> 文档 ID：`GUIDE-GAIN-SAAS-DUAL-MAIN-PATROL-001`
> 生命周期：`GUIDE`
> 最后核验：2026-12-01

巡检在 `mlhjyx/gain-saas` 的 [双 main 每日巡检](../../.github/workflows/dual-main-patrol.yml) 工作流中每天 02:37 UTC 启动。也可在 Actions 从 main 手工补跑。工作流仅有 `contents: read`，在标准托管 runner 独立执行。预定任务失败沿用 GitHub Actions 的邮件通知和订阅设置。Actions 的记录与 job summary 提供诊断入口。常规 PR 的必需检查和发布权限沿用各自的规则。

## 固定双仓输入

第一步从 `github.workflow_sha` 读取 launcher。工作流用 GitHub Commits API 分别读取 SaaS 与 Backend 的 main SHA 和 tree，随后固定到两个 Git 对象。结束时再次读取双方，任何一侧前移都设置 `superseded: true`。结束读回失败或断言失败时结论为 `failed`。两次读回界定巡检观察窗口，发布资格仍须在消费时重新核对当前组合。

Backend 首先查 GHCR 中以完整 SHA 命名的发布标签。镜像按已重算并与 GHCR 响应头一致的 manifest digest 拉取，核对本地摘要及 OCI revision。标签明确返回 `MANIFEST_UNKNOWN` 才进入构建分支。其他错误使本轮失败。构建前仅预取固定工具、基础镜像和锁定公开依赖。pnpm 9 的生产依赖打包还需要版本元数据，预取范围限于 lock 中的版本，并比对每个版本的 tarball integrity。Backend 源和 Prisma 二进制进入无网络、移除全部 Linux capabilities 的编译容器。MinIO 配方和 Backend 基础镜像配方来自固定 launcher。候选 Dockerfile 在隔离容器内按审查过的摘要校验后读取编译命令。Backend 配方或工具链升级时需同步核验该固定值。内部构建身份文件由 Backend 运行入口校验，交付镜像只存在于本轮 runner。

[6a 真栈诊断](../../scripts/ci/real-stack/README.md) 在专用 PG、Temporal、对象存储和 runner 内接收器上复跑。证据使用合成身份、事件及凭据。宿主只读取 namespace 校验的退出状态和受限诊断数据。数据库迁移与 Temporal 初始化只能访问本轮内部网络。作业总预算 45 分钟，真栈阶段以更短的进程超时给清理、结束读回和归档留时间。

## 工件格式

Artifact 名为 `dual-main-patrol-<runId>-<attempt>`，保留七天。入口文件 `patrol.json` 的 `schemaVersion` 为 `dual-main-patrol/v1`。

| 字段 | 含义 |
| --- | --- |
| `repository`、`ref`、`workflow`、`workflowSha` | 固定发布者为 `mlhjyx/gain-saas`、`refs/heads/main`、`.github/workflows/dual-main-patrol.yml`。`workflowSha` 为实际检出的 launcher 提交。 |
| `runId`、`attempt`、`event` | GitHub run 与 attempt 整数，生产入口为 `schedule` 或 `workflow_dispatch`。 |
| `startedAt`、`endedAt` | UTC ISO 8601，分别表示首次解析前和结束读回后。无法取得开始时间时，失败回执使用 null。 |
| `refs`、`finalRefs` | 分别为首次和最后读回结果，各含 `saas`、`backend`，每项均有完整 `sha` 和 `tree`。未读全的一组为 null。 |
| `backendImage` | `revision` 固定 Backend SHA。`source: published` 对应 `digestKind: registry_manifest`。`source: built` 对应 `digestKind: image_config`，记录 Docker 本地内容寻址的 config digest。实物未准备好时为 null。 |
| `diagnostics` | 聚合就绪、两类 Temporal poll、发布/入箱/ACK、Grant 验签、隔离探针。每项有 `id`、`status` 和相对 Artifact 根目录的 `evidence` 路径数组。 |
| `assertions` | A01–A14，每项有 `id`、`status`、`evidence`。登记为 `runnable` 的项附 `source`（`6b` 或 `6c`）与 `cases`（对应用例编号列表）；登记为 `blocked` 或 `not_implemented` 的项附 `reason`。 |
| `superseded`、`outcome`、`failurePhase`、`conclusion` | 标记双方是否在观察窗口内变化、GitHub 作业的初始结果、首个已识别失败阶段及 `passed\|failed\|superseded`。失败优先，发生漂移时仍保留 `superseded` 标志。 |

`status` 为 `passed`、`failed`、`blocked` 或 `not_run`。登记表 [scenarios.json](../../scripts/ci/real-stack/scenarios.json) 中，已接入的业务场景登记为 `runnable`，标明阶段 `phase`（`business-scenarios`）、来源 `source`（`6b`/`6c`）、固定 launcher 下 `scripts/ci/real-stack/scenarios/` 中的脚本名 `driver`、对应子用例编号 `cases`、精确 `[check, result]` 对 `checks`，以及同一 artifact 内的证据文件 `evidence`。基础诊断（`Run isolated patrol`）完成后，巡检在独立的 `Run business patrol scenarios` 步骤逐一执行每个已登记业务驱动，复用已构建的 SaaS 产物、固定 Prisma 引擎与本次解析的 Backend 源码树，不重复安装依赖：

- `6b`（`outreach-identity.sh`）：按本次解析的 SaaS main 运行与常规 CI 相同的 `probe.test.mjs`、`outreach-identity.test.cjs` TAP 输出与非空计数门（12/12 业务子用例、1/1 `TCP-01`），覆盖 A01–A04、A07、A14，证据文件为 `outreach-identity.tap` 与 `outreach-identity-receipt.json`。
- `6c`（`finance-crossdb.sh`）：按本次解析的 SaaS main 与 Backend main 运行 `assertions.test.mjs` 与 `harness.mjs`（不再使用固定旧 Backend 提交），复用已拉取的 `pgvector` 镜像与构建产物，覆盖 A05–A06（`A05-01`–`A05-06`、`A06-01`–`A06-06`），证据文件为 `finance-crossdb-receipt.json` 与 `finance-crossdb-assertions.json`。
- A08–A13 仍保持 `blocked`（原因：缺少采用后的双仓 v3 真栈配对）。

两类业务回执（`outreach-identity-receipt.json` 与 `finance-crossdb-receipt.json`）均写入 `patrolBinding`（`patrol-evidence-binding/v1`），绑定本轮 `runId`、`attempt`、`startedAt`、`executedAt`、双仓 `sha`/`tree`、6c 迁移基线 `backendMigrationBaselineSha` 及同组证据文件 SHA-256，并在 `checks.jsonl` 登记本轮各证据文件摘要；`inputs.json` 以 `git ls-tree -r -z`（与 GitHub Trees API 同口径，兼容非 ASCII 迁移目录）记录两仓固定输入树的期望 Prisma 迁移数 `expectedMigrations`，生成端 `patrol.mjs finalize` 同样用 `git ls-tree -r -z` 从已校验 tree 的固定 Git 检出树（本地检出缺失时回退 GitHub Trees API）独立重算，要求独立计数、`inputs.json` 与 6c 实际 `migrationsApplied` 三方一致，否则直接判失败；6b 通过仅在 6b 子 shell 生效的 `docker` 包装器为本次临时容器打上运行唯一标签 `ci.gain.outreach-identity.run=<runId>-<attempt>`，与 6c 的 `ci.gain.finance-crossdb.run=<runId>-<attempt>` 一致，且 6b 在运行前先执行同口径严格盘点记录既有 `gain-attribution-*` 容器 ID，收尾时若出现运行前不存在且未带本轮标签的 `gain-attribution-*` 容器一律记 `inventory_failed`（只报不删，删除仍严格限定本轮标签），并将前后盘点 ID 列表写入 `outreach-identity-receipt.json` 的 `containerInventory`；6b/6c 清理盘点均将 `docker ps -a --format`（6 字段 JSON 含 `state`）的 stdout/stderr 分别落盘临时文件（禁用命令替换，stderr 非空直接判失败），交由 `evidence.mjs inspect-inventory` 经无重复键严格 JSON 解析校验单行上限（4096 字节）、禁止任何空行（含末尾空行）、禁止重复容器 ID、并校验精确全名 `<project>-pg` 且 `state == "running"` 且标签等于 `<project>` 的 6a 哨兵容器，任意异常或发现本轮残留容器一律记失败并令该场景非零退出。任何一个 `runnable` 编号的对应用例失败、被跳过、未执行、缺少有效证据文件、清理盘点失败、`checks.jsonl` 与 `receipt.json.checks` 不一致、迁移数不符或证据绑定不匹配，该编号在回执中记为 `failed`，巡检整体结论随之判为 `failed`。原 6a `receipt.json`、`inputs.json`、`checks.jsonl`、结构化探针、业务证据文件以及 `peak-kib.txt` 留在同一个 artifact 中，供定位失败和检查容量。发布要求的断言集合应独立核定，巡检通过只说明当前已登记的诊断与 `runnable` 业务断言通过。

正常失败、进程超时和已启动作业的普通取消进入有界 finalizer，上传失败回执。排队时取消、强制取消、runner 丢失、达到平台总超时或制品服务故障可导致回执缺失。消费方对这些结果一律冻结资格。

## Backend 发布资格接入

PR 7a 的 `patrolStatus()` 当前返回 `MISSING`。PR 7b 应从 GitHub API 查询本工作流在 main 上的生产入口运行，按最近应到的计划时隙和实际开始时间定位最新适用运行。若最新运行失败、取消、缺席或未完成，冻结相关发布资格。当前组合的手工补跑必须在最近失败结束后开始，适用相同校验。已有工件的失败、取消或已取代记录应保留作追溯。

在受信 checkout 运行以下单次回执校验器，参数来自上述运行选择与发布所需的已批准断言集合。读取凭据需要可访问 SaaS Actions 和 artifact。校验器通过 GitHub CLI 只读取证。

```bash
node scripts/ci/real-stack/verify-patrol.mjs <run-id> [A01 ... A14]
```

校验器验证来源仓、workflow 路径、main、事件和 SHA，逐次核对 workflow run 的 job、每个 step（含 `Run isolated patrol`、`Run business patrol scenarios`、`Finalize and compare main heads`、`Archive patrol evidence`）与 App 15368 出具的 check run。旧 attempt 有失败、取消、跳过或缺失时整轮拒绝。校验器按 run/attempt 下载唯一 artifact 并重算 GitHub 登记的 ZIP SHA-256，从 GitHub 固定输入树独立计算两仓期望 Prisma 迁移数，校验 `patrol.json`、`receipt.json`、`inputs.json`、`checks.jsonl` 与 `receipt.json.checks` 逐条一致、全部 14 项编号状态与 `scenarios.json` 严格吻合（`runnable` 项为 `passed`，`A08–A13` 必须为 `blocked` 且证据为空、原因一致，请求任何非 `runnable` 编号均拒绝）以及工件内执行证据内容与本轮绑定（`runId`/`attempt`/`startedAt`/`executedAt`/双仓 SHA 与 tree/6c 迁移基线 SHA 与 `migrationsApplied` 相等/跨文件与 `checks.jsonl` 摘要；6b TAP 与 `outreach-identity-receipt.json`；6c `finance-crossdb-receipt.json` 与 `finance-crossdb-assertions.json`），缺少、未执行或跨轮替换证据一律拒绝，最后重读 run attempt 与双仓 main。有效期从 `endedAt` 起算，24 小时加 2 小时，达到 26 小时即按缺失处理。撤回巡检时冻结相关发布资格，历史制品在保留期内仍可读。发布资格另外核对实际拟发布制品、签名及其所需的验收证据。
