# 独立渠道 Worker 运行清单、就绪回读与回退手册

本手册对应 GainOS `gain-saas` 中的独立渠道后台服务，适用于内容分发、个人 WhatsApp 会话投递、签名回调恢复与渠道数据清理的日常值班、故障排查、回退与恢复。产品验收与真实平台开放条件见[渠道产品需求](../product/channel-hub-integration.md)，主站事件与邮件定时作业见[SaaS 作业排查与交接](worker-operations.md)，共享 PostgreSQL 部署见[共享库部署说明](../../deploy/shared-postgres.md)。

## 1. 服务边界与隔离原则

GainOS 服务端按四个独立进程运行，各自职责和故障半径分开：

| 进程与托管单元 | 监听端口 | 负责范围 | 依赖渠道库或渠道 Worker |
| --- | --- | --- | --- |
| `gain-saas-web`（`dist/main.js` / `start`） | 4020（回环） | 租户登录、工作空间、线索、商机、受控邮件入口、渠道同源 API 与运营台 `/ops` | 否。未配置渠道库或渠道停摆时，`/health/live`、`/health/ready`、主站与原生邮件继续可用；渠道写入口按 fail-closed 返回 503 |
| 独立管理后台 API（`dist/admin-main.js` / `start:admin`） | 独立回环端口（`ADMIN_PORT`） | 独立管理站 `/api/admin/v1`（企业开通与管理权执行、客户目录查因、资料配额双人审批） | 否。使用独立低权限数据库角色 `gain_saas_admin`，不连接渠道库 |
| `gain-saas-worker`（`dist/worker.js` / `start:worker`） | 无 | 引擎事件消费 `event_inbox`、商机结果出箱、退订同步、规划巡检、合作意向与来信留存清理 | 否 |
| `gain-saas-channel-worker`（`dist/channel-worker.js` / `start:channel-worker`） | 无 | 渠道心跳、发布任务执行、素材与授权清理（含共享 Upload-Post 档案 `channels.upload_post_profiles`，schema v36–v37）、聊天回复与设备投递、签名回调恢复、整空间清理 | 是。渠道任务保存在独立渠道专库（schema `channels`，预期版本取自[迁移清单](../../apps/server/src/channels/persistence/channel-schema.ts)）上 |

独立渠道 Worker（[入口](../../apps/server/src/channel-worker.ts)）只装配渠道后台执行所需的最小容器，不加载主站 `ConfigModule`、`TenantModule`、`ServiceModule` 或浏览器 SSE 桥接。因此托管环境文件只需注入渠道运行所需变量，严禁写入 `CHANNEL_MIGRATION_DATABASE_URL`、`DATABASE_URL`、`SESSION_SECRET`、`OPS_SESSION_SECRET` 或 `ENGINE_JWT_PRIVATE_KEY`。

## 2. 运行清单

### 2.1 环境变量与依赖矩阵

托管样例见 [gain-saas-channel-worker.service](../../deploy/systemd/gain-saas-channel-worker.service) 与最小权限模板 [gain-saas-channel-worker.env.example](../../deploy/systemd/gain-saas-channel-worker.env.example)。

| 依赖项 | 对应环境变量 | 缺失或不可用时的行为 |
| --- | --- | --- |
| 独立渠道库（必填） | `CHANNEL_DATABASE_URL` | 未配置、缺迁移、校验和不符、使用属主/高权限账号或不可达时，Worker 启动阶段记录 `channel_worker.start_blocked` 并以非零退出；运行中渠道库断线时，所有循环进入有界退避重试并在库恢复后自动续跑 |
| 主库低权限连接（发布与聊天执行必填） | `APP_DATABASE_URL`（`gain_saas_app`） | 留空时 Worker 可启动并上报心跳，但 `publishExecutionRoutes` 为空，所有发布与聊天投递因工作空间活性门禁未确认而拒绝交接；运行中主库短暂不可达时同样保持 fail-closed，不领取、不提交，待主库恢复后继续 |
| 发布素材私有存储（分发必填） | `CHANNEL_PUBLISH_S3_BUCKET` 及 S3 兼容参数 | 存储未配置时 Worker 不上报发布执行路由。检查进程的 `HeadBucket` 失败时发布就绪检查不通过，主站拒绝受理新批次 |
| 渠道账号指纹（TikTok 能力巡检） | `CHANNEL_FACEBOOK_FINGERPRINT_KEY_BASE64` | 沿用 Web 同一配置，Base64 解码后为 32 字节。历史配置名包含 Facebook，实际核对多个平台。缺失时无法确认当前 TikTok 账号与原绑定一致，保留已有能力且不推定授权恢复。切勿为 Worker 单独生成新值或将实值写入模板。 |
| 发布执行供应商（分发必填） | `CHANNEL_UPLOAD_POST_API_KEY`、`CHANNEL_UPLOAD_POST_BASE_URL`、`CHANNEL_UPLOAD_POST_RETURN_URL` | 缺 API Key 时不上报发布路由；缺 `returnUrl` 时跳过上游授权账号删除清理；同工作空间跨平台可共享 Upload-Post 档案（`channels.upload_post_profiles`，schema v36–v37） |
| 加密密钥环（分发与聊天必填） | `PII_KEYRING_JSON`（或兼容项 `PII_ENCRYPTION_KEY`） | 缺失或无效时无法解密目标引用与聊天密文，不上报发布执行路由 |
| 发布形态开关（可选） | `CHANNEL_PUBLISH_FORMS` | 留空默认仅开放 `facebook_text,facebook_images,x_text,tiktok_images`；可按需配置各平台形态（含 `instagram_image`、`instagram_reel` 以及视频/多图形态，完整清单见[批次策略](../../apps/server/src/channels/publishing/publish-batch-policy.ts)）；小红书保持冻结，不加载任何消费循环 |
| 内容依据复核（绑定稿必需） | `ENGINE_ORIGIN`、`CONTENT_EVIDENCE_SERVICE_TOKEN` | 引擎地址与禁联共用，默认 `http://127.0.0.1:3000`。独立令牌与引擎保持一致，至少 32 字符。缺失时暂缓绑定文稿，普通未绑定内容继续执行原有准入检查 |
| 实时通知 Redis（可选） | `CHANNEL_REDIS_URL` | Worker 发布资源事件。Web 在 Redis 连接就绪后订阅，重连时重新订阅。连接仍在而订阅失败时，30 秒后重试。未配置或断线时，PostgreSQL 队列照常执行，前端按 REST 接口定期核对 |
| 聊天与个人 WhatsApp（P1 按需） | `CHANNEL_CHATWOOT_*`、`CHANNEL_PERSONAL_WHATSAPP_*`、`OUTREACH_ENGINE_SERVICE_TOKEN` | P0 分发不依赖聊天服务。个人 WhatsApp 需要活跃 Worker 上报聊天能力，具体配置缺项见该进程的运行清单 |

### 2.2 后台循环与退避重试清单

[ChannelWorker](../../apps/server/src/channels/runtime/channel-worker.service.ts) 在确认渠道库结构就绪后先写心跳。首拍写入必须影响一行，失败时记录 `CHANNEL_WORKER_INITIAL_HEARTBEAT_FAILED`，停止计时并以非零状态退出。首拍成功才记录 `channel_worker.started`，启动已装配的轮询。各循环单独计时，同一循环不会重叠执行。

各循环的名称、间隔、退避上限、职责和依赖由[运行清单](../../apps/server/src/channels/runtime/channel-runtime-manifest.ts)定义。互动同步与个人 WhatsApp 解绑清理按已装配的依赖启动，实际清单见进程启动记录。

### 2.3 结构化运行日志

`journalctl -u gain-saas-channel-worker` 中的关键 JSON 事件均不含密钥、连接串密码或客户正文：

- `channel_worker.started`：包含 `workerId`、`pid`、`schema`（当前与预期版本）和完整 `manifest`（各依赖是否配置、开放形态、实际发布的执行路由、已装配的循环配置）。用 `workerId` 可直接对应数据库 `channels.worker_heartbeats` 中的记录。
- `channel_worker.start_blocked` / `channel_worker.start_failed`：包含 `errorCode`（如 `CHANNEL_WORKER_SCHEMA_NOT_READY`、`CHANNEL_MAIN_DATABASE_PRINCIPAL_INVALID`、`CHANNEL_MAIN_DATABASE_UNAVAILABLE`），用于区分渠道库问题与主库权限/连通问题。
- `channel_worker.loop_failed`：首次失败立即告警，之后按节流窗口输出，含 `loop`、`errorCode`、`consecutiveFailures`、`nextRetryInMs`。
- `channel_worker.loop_recovered`：故障恢复并首次成功时立即输出，含 `loop`、`previousFailures`。
- `channel_worker.stopped`：收到 `SIGINT`/`SIGTERM` 后输出 `workerId`、`drained`（是否在 `CHANNEL_WORKER_STOP_TIMEOUT_MS` 内排空）及各循环累计 `runs`/`successes`/`failures`。

## 3. 就绪检查、实际提交与最老积压回读

不得将"主站能打开"或"进程在运行"等同于渠道已就绪或已对外发布。核对时分别查看以下三层：

1. **进程与依赖就绪**：`schema.state`、`worker.state`、`worker.liveProcesses`、`worker.workers[].workerId`、`publishing.executionContract`、`publishing.storage`、`personalWhatsApp.provisioningState`、`degradedReasons`。
2. **积压与最老等待时间**：
   - `publishing.queue`：`pending`（含 `queued` 与 `preparing`/`uploading`/`submitting` 在途项）、`oldestPendingAt`（覆盖全部未结在途与排队任务，不再漏掉在途卡住任务）、`oldestQueuedAt`、`retryScheduled`、`nextRetryAt`、`expiredLeases`、`assetsAwaitingCleanup`。
   - `chat`（及工作空间视图的 `personalWhatsApp.queue`）：`commands`、`deliveries`、`webhookReceipts`、`stagingOrphans` 各自的 `pending`、`oldestPendingAt`、`expiredLeases`/`nextRetryAt`。
   - `cleanup.queue`：`pending`、`failed`、`oldestPendingAt`、`nextRetryAt`。
   - `overallOldestPendingAt` 与 `overallOldestPendingAgeSeconds`：跨全部渠道队列取最早一条未结记录时间与等待秒数。
3. **实际提交与终态回读**：
   - `publishing.actualSubmissions`：`submittedAttempts`（真实越过 `submission_started_at` 提交标记的尝试数）、`succeededTasks`、`failedTasks`、`actionRequiredTasks`、`resultUnknownTasks`、`lastSubmissionStartedAt`、`lastSucceededAt`、`lastFailureAt`、`lastErrorCode`。
   - `chat.commands` 与 `chat.deliveries`：`submitted`/`submissionStarted`、`accepted`/`submitted`、`failed`、`resultUnknown`、`lastSubmissionStartedAt`、`lastAcceptedAt`/`lastSubmittedAt`、`lastErrorCode`。

### 就绪状态和心跳证据

主站 `GET /health/ready` 根据主库与引擎状态返回 HTTP 200 或 503。`checks.channel_worker` 单独报告心跳观测的 `state` 与 `lastHeartbeatAt`。未配置渠道库时状态为 `not_configured`。查询失败或超过一秒时状态为 `unavailable`，并附诊断码。缺失、陈旧、已停止和查询失败均不影响主站状态码。

- `worker.state=ready` 只说明存在新鲜心跳。全局 `ready` 还要求渠道库和所有已开通能力通过。发布按活跃空间实际启用的平台检查存储与执行合同。未启用的平台缺合同不影响已开通平台。已打开发布但没有任何启用平台的空间按缺合同处理。
- 个人 WhatsApp 需要已开通空间完成 Chatwoot 配置，且每个活跃 Worker 的 `chatDeliveryReadyByConfig` 为真。任一领取者缺配置时返回 `CHANNEL_WORKER_CHAT_NOT_CONFIGURED`，旧版心跳或证据不足时返回 `CHANNEL_WORKER_CHAT_CAPABILITY_UNKNOWN`。主站变量不作为远端进程的凭据。设备在线状况仍需核对 `connectedAccounts`、`activeDeviceSessions` 及实际提交回执。
- `publish_execution_routes` 数组兼容保留发布合同，并附一条 `kind=channel-worker/capabilities-v1` 的布尔配置记录。该记录不含发布路由字段，诊断接口把它分离到 `worker.workers[].capabilities`，不计入执行合同。混合版本升级时等旧心跳过期后复查，不能手工补写能力记录。最多列出 20 个进程，活跃列表与计数不符时按证据不足处理。

### 绑定产品事实的文稿

`contentEvidence.configured` 反映检查进程的令牌格式及引擎地址配置。`contentEvidence.workerConfigured` 汇总所有活跃 Worker 的心跳。覆盖完整且全部配置时为 `true`，有明确缺项时为 `false`，覆盖不足、没有活跃进程或旧心跳无法证明时为 `null`。相关原因见 `contentEvidence.degradedReasons`。工作空间的 `publishing.readyForBoundContentByConfig` 与 `personalWhatsApp.readyForBoundContentByConfig` 同时要求渠道就绪、检查进程和 Worker 的内容核验配置齐备。报告隐藏令牌和完整地址。`serviceState=not_probed` 表示未请求引擎，令牌匹配与服务实通仍需查实际任务回执。

- 缺配置、超时、服务返回 5xx 或无法解析复核结果时，已绑定内容保持未交接。社媒按现有 defer 机制回队，聊天命令和设备投递暂缓 30 秒再领取。暂缓不主动清除附件，原有 7 天暂存清理仍生效。恢复后重新读取原文、目标和资料版本并核对，禁止另建命令代替原任务。
- 引擎返回 `current=false` 或 HTTP 409，或内容、目标、附件与原绑定不一致时，按 `CONTENT_EVIDENCE_REVIEW_REQUIRED` 停止。聊天命令标为失败，设备投递和社媒标为需要处理。修改内容后按原流程重新确认。
- 只允许在同一租约和同一次尝试且未写 `submission_started_at` 时暂缓。已越过提交标记的未知结果按原有对账路径处理，禁止自动再交接。

### 3.1 独立状态检查脚本

仓库提供只读状态检查脚本 [check-channel-runtime.ts](../../apps/server/src/scripts/check-channel-runtime.ts)（构建后为 `dist/scripts/check-channel-runtime.js`），不修改任何数据，输出脱敏 JSON：

```bash
# 1. 全局运行清单、存活 Worker、跨空间最老积压与实际提交回读
node --env-file=/etc/gain-saas/channel-worker.env dist/scripts/check-channel-runtime.js

# 2. 强校验就绪（渠道库未迁移/不可达或无新鲜 Worker 心跳时退出码为 1）
node --env-file=/etc/gain-saas/channel-worker.env dist/scripts/check-channel-runtime.js --require-ready

# 带事实绑定的任务需额外检查复核依赖，隐含 --require-ready
node --env-file=/etc/gain-saas/channel-worker.env dist/scripts/check-channel-runtime.js --require-content-evidence

# 3. 逐空间核对发布能力、最老积压阈值（秒）与是否存在结果待确认项
node --env-file=/etc/gain-saas/channel-worker.env dist/scripts/check-channel-runtime.js \
  --workspace=<workspace-uuid> --require-ready --capability=publishing \
  --max-backlog-seconds=300 --fail-on-unknown

# 开发或隔离环境直接用 tsx 运行（位于 apps/server 目录）
npx tsx src/scripts/check-channel-runtime.ts --require-ready
```

默认诊断的 `ok` 表示是否满足本次命令的检查条件。使用 `--require-ready` 时，默认检查所有已开通能力。指定 `--capability=publishing` 或 `--capability=personal-whatsapp` 会要求该能力已开通且就绪，适用于全局和单空间。只检查一种能力时，其他能力降级可能使全局 `ready=false`，此时该命令仍可成功。`--require-content-evidence` 额外要求检查进程和活跃 Worker 的配置均就绪。

退出码约定如下。

- `0`：参数有效且满足检查条件（不加 `--require-ready` 时，主站未配置渠道 `schema.state=not_configured` 也返回 `0` 以便识别"刻意关闭渠道"的主站环境）。
- `1`：渠道库处于 `unmigrated`/`incompatible`/`unreachable`，或命中了 `--require-ready`、`--require-content-evidence`、`--max-backlog-seconds`、`--fail-on-unknown` 任一违例项（具体原因见输出 JSON 的 `violations` 与 `degradedReasons`）。
- `2`：命令行参数非法（`CHANNEL_CHECK_ARGUMENT_INVALID`）。

### 3.2 运营域只读诊断接口

在已登录 `/ops` 会话下，[ChannelOpsDiagnosticsController](../../apps/server/src/channels/runtime/channel-ops-diagnostics.controller.ts) 提供四个只读接口（`Cache-Control: private, no-store`）：

- `GET /api/ops/channel-runtime/summary`：全局清单、存活/过期 Worker 列表、空间开通概览、发布/聊天/清理总积压、最老积压与实际提交回读。
- `GET /api/ops/channel-runtime/diagnostics?workspaceId=<uuid>`：单空间发布与个人 WhatsApp 就绪详情、逐路由存活状态、队列与实际提交回读及降级原因。
- `GET /api/ops/channel-runtime/publish-tasks/:taskId?workspaceId=<uuid>`：单任务状态、`submitted` 标记、`activeLease`、`attemptCount`、`latestAttemptStatus`、`retryReasonCode`、`availableAt`、`submissionStartedAt` 与 `errorCode`。
- `GET /api/ops/channel-runtime/cleanup/:requestId?workspaceId=<uuid>`：整空间或主体清理回执与主库出箱派发进度。

## 4. 失败重试与不重复交接边界

渠道后台以"提交标记 `submission_started_at`"作为不可逆交接边界：

1. **提交标记之前（可安全重试）**：
   - 发布任务在 `preparing` / `uploading` 阶段遇到素材读取超时、主库提交门禁暂不可达等临时故障，或 Worker 崩溃导致租约过期时，因为尚未写入 `submission_started_at`，允许自动重排下一次尝试（最多 3 次，第 1 次失败后 1 秒、第 2 次失败后 5 秒，受 15 分钟总截止时间限制）。
   - 聊天命令处于 `processing` 或设备投递处于 `preparing`，且尚未写入 `submission_started_at` 时，主库、内容复核或禁联服务临时不可用，仅允许持有当前有效租约、尝试编号一致的 Worker 释放任务。保留暂存附件，30 秒后可重新领取。原有附件保留期限仍有效。
   - 渠道库在主库状态检查前加密保存第一份已验签回调。主库不可用时记录 `failed`，保留密文，按尝试次数退避 30 至 180 秒。重复回调不得覆盖待恢复的原件。权威确认停用或处理完成后，`ignored`、`projected` 终态清除载荷。
2. **提交标记之后（严禁自动重发）**：
   - 发布任务一旦经 `PublishingSubmissionService.markStarted()` 写入 `submission_started_at` 与不可变 `upstream_request_id`（由数据库唯一索引 `publish_attempts_submission_once_idx` 和触发器 `publish_attempts_marker_immutable` 兜底），若上游调用超时、断连或 Worker 宕机，恢复流程只会把任务转为 `result_unknown`（`PUBLISH_RESULT_UNKNOWN`）。
   - 重启 Worker、重新启用空间或停库恢复后，系统绝不会对 `result_unknown` 任务重新发起 POST 提交。运营身份仅能查看诊断。任务发起成员或本空间管理员从同源页面调用 `POST /api/channels/content/publish-tasks/:taskId/reconcile`，向上游查询原 `request_id`。确认成功后可更新本地结果和审计。仍未知或缺少合同返回 409，上游查询不可用返回 503。
   - 聊天命令与个人 WhatsApp 设备投递在跨库交接中已写入 `submission_started_at` 后，失联或结果无法确认只转 `result_unknown`（`DELIVERY_RESULT_UNKNOWN`），需人工核对上游消息后再决定后续动作，不靠重发确认。

## 5. 分步启停、回退与恢复流程

### 5.1 首次启用或版本升级

1. 在独立渠道库上仅对迁移进程临时注入 `CHANNEL_MIGRATION_DATABASE_URL` 与 `CHANNEL_DATABASE_URL`，执行 `pnpm --filter @gain-saas/server channels:migrate`，核对输出迁移版本达到清单中的最新版本。
2. 生产进程不加载开发环境文件。切换前按候选版本的独立配置核对主库低权限连接、发布依赖、聊天禁联令牌和绑定稿复核令牌。旧进程心跳不能证明新配置有效。确认托管环境文件 `/etc/gain-saas/channel-worker.env` 不含迁移属主连接与主站会话/私钥。
3. 安装并启动 `gain-saas-channel-worker.service`，检查 `journalctl -u gain-saas-channel-worker` 出现 `channel_worker.started` 且 `publishExecutionRoutes` 与预期一致。
4. 运行 `check-channel-runtime.js --require-ready`，核对 `schema.state=ready`、`worker.state=ready`、`worker.liveProcesses=1`。
5. 按已开通范围分别复查 `--capability=publishing`、`--capability=personal-whatsapp`，绑定稿另验 `--require-content-evidence`。缺少执行合同或聊天配置时，即使心跳正常也应暂停对应验收。
6. 按空间开启具体平台开关（`channels:workspace` / `channels:chat`），再对目标空间执行 `--workspace=<uuid> --require-ready`。

### 5.2 故障隔离与回退

出现跨空间异常、上游故障、误提交风险或准备回退代码版本时，按以下顺序操作：

1. **先停消费或关入口，不动主站与渠道库**：
   - 全局止损：`systemctl stop gain-saas-channel-worker`（等待最多 25 秒优雅排空；主站 Web、原生邮件与 `gain-saas-worker` 继续运行）。
   - 单空间止损：`pnpm --filter @gain-saas/server channels:workspace <workspace-uuid> --facebook=off`（或关闭对应平台/个人 WhatsApp 开关）。
2. **核对停止与未决状态**：
   - 运行 `check-channel-runtime.js`，确认 `worker.state=stopped`、`liveProcesses=0`，记录当前 `pending`、`oldestPendingAt`、`submittedResultUnknown` 数量。
   - 未写提交标记的任务会保持 `queued` 等待恢复；已写提交标记的任务保持 `result_unknown` 留待原提交对账。严禁删库、清空表或手工把 `result_unknown` 改回 `queued`。
3. **版本回退前置**：
   - 切回旧版程序前必须先确认 `gain-saas-channel-worker` 已完全停止，避免旧版 Worker 读取新版格式或造成双消费者。
   - 渠道库只做前向迁移，不回滚已应用迁移；旧版代码若不兼容新表结构，保持渠道 Worker 停机，仅维持主站与邮件服务运行。

### 5.3 停库或停机后的恢复

1. 先恢复渠道 PostgreSQL（及所需主库、私有存储），用 `check-channel-runtime.js` 核对 `schema.state=ready`。
2. 仅启动一套有效 `gain-saas-channel-worker` 实例，核对 `worker.liveProcesses=1` 且 `staleProcesses` 对应的旧进程已确认退出。
3. 观察 `check-channel-runtime.js` 中 `pending` 下降、`oldestPendingAt` 推进或清空、`actualSubmissions.lastSubmissionStartedAt` 更新，并确认 `submittedResultUnknown` 未触发重复提交；已有 `result_unknown` 项按原提交对账逐条核销。

## 6. 常见故障定位速查

| 现象或错误码 | 优先排查项 | 处置建议 |
| --- | --- | --- |
| `CHANNEL_DB_NOT_CONFIGURED` | 检查主站与 Worker 环境文件是否设置 `CHANNEL_DATABASE_URL` | 若该环境本就不启用渠道，属正常状态；主站与邮件不受影响 |
| `CHANNEL_DB_UNMIGRATED` / `CHANNEL_WORKER_SCHEMA_NOT_READY` | 核对 `schema.version` 与 `schema.expectedVersion` | 用独立迁移凭据执行 `channels:migrate` 后再启动 Worker |
| `CHANNEL_DATABASE_RUNTIME_ROLE_INVALID` / `CHANNEL_DATABASE_MUST_BE_DEDICATED` | 检查 `CHANNEL_DATABASE_URL` 是否误用属主/高权限角色或指向主库 | 切换为独立渠道专库及无特权运行角色 |
| `CHANNEL_DB_UNREACHABLE` | 检查渠道 PostgreSQL 连通性、端口与认证 | 先恢复渠道库；主站与原生邮件继续可用，运行中的 Worker 会在库恢复后自动退出退避 |
| `CHANNEL_WORKER_STOPPED` / `CHANNEL_WORKER_STALE` / `CHANNEL_WORKER_MISSING` | 查 `systemctl status gain-saas-channel-worker`、日志与 `worker.workers` 列表 | 确认无残留僵尸进程后启动单一 Worker 实例 |
| `CHANNEL_EXECUTION_CONTRACT_MISSING` | 查 `channel_worker.started` 的 `manifest.dependencies` 与 `publishExecutionRoutes` | 补齐 `APP_DATABASE_URL`、`CHANNEL_PUBLISH_S3_*`、`CHANNEL_UPLOAD_POST_API_KEY`、`PII_KEYRING_JSON` |
| `CHANNEL_MAIN_DATABASE_UNAVAILABLE` / `CHANNEL_MAIN_DATABASE_PRINCIPAL_INVALID` | 查主库连通性与 `APP_DATABASE_URL` 是否为低权限 `gain_saas_app` | 修复主库连接与角色权限；不可用期间渠道 Worker 保持零交接 |
| `submittedResultUnknown > 0` | 调 `GET /api/ops/channel-runtime/publish-tasks/:taskId?workspaceId=<uuid>` 查 `submissionStartedAt` | 只走原提交对账接口核对供应商结果，禁止重发或手工改队列 |

## 7. 三段独立验收签字口径

上线与整改验收必须把以下三项分开登记，前一项通过不能代替后一项：

1. **主站部署签收**：`gain-saas-web`、`gain-saas-worker` 与原生邮件链路可用，未配渠道或渠道停摆时主站与邮件不受影响。
2. **独立渠道库与 Worker 就绪签收**：独立渠道库迁移至最新、受限运行角色生效、独立 `gain-saas-channel-worker` 启动清单与心跳正常，隔离环境已复验停库/停机、积压回读、失败重试、回退与恢复不重复交接。
3. **外部平台与设备真实实收签收**：按[渠道产品需求](../product/channel-hub-integration.md)中的分批条件，使用已授权真实测试账号完成平台端读回或真机 WhatsApp 双向实收并留证。使用本地替身（S3/Upload-Post 桩服务）完成的隔离验证仅证明工程运行与防重边界，不能替代外部真实实收。
