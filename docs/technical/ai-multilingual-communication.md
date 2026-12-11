# 邮件与 WhatsApp 多语言 AI 技术方案

> 文档 ID `DOC-TECH-AI-MULTILINGUAL-COMMUNICATION-001`
>
> 生命周期 `DRAFT` · 实现路径、接口与任务门禁已确定，待开发与验收
>
> 更新 2026-12-12（新加坡时间）

以[需求和验收标准](../product/ai-multilingual-communication.md#验收标准)为产品依据。本文指定实现、串行顺序和复跑方法。将对应任务卡、本文及需求文档交给执行者，上一卡的交接记录作为输入。

## 1. 仓库分工和基线

| 仓库 | 职责及拟接线 |
| --- | --- |
| GainOS | 持有用户与空间权限、外联、SMTP/IMAP、WhatsApp 会话与人工发送。邮件复用现有回信详情、原文回读与受控发信链路，WhatsApp 复用收件箱、消息分页、事件刷新与回复框。业务侧按权限读取正文，只向引擎转交完成任务所需的文本。 [回信控制器](../../apps/server/src/outreach/outreach-reply.controller.ts) · [WhatsApp 消息查询](../../apps/server/src/channels/chat/chat-query.service.ts) · [引擎客户端](../../packages/engine-client/README.md) |
| Global Backend | 持有五个固定通信模型任务、模板与版本、校验、许可额度和用量记录。在 `apps/api/src/communication-ai/` 增加专用入口，复用 `model-gateway/`、`ai-tasks/task-registry.ts`、模型标准结构校验与用量追踪。现有 `outreach.first_contact_draft` 的输入依赖合格线索，通信入口使用独立任务。 |

| 基线 | 签出和续跑要点 |
| --- | --- |
| GainOS | 从 `mlhjyx/gain-saas` 拉取 `codex/channel-hub-integration`。本文对应的功能代码基线是 `49c14678309c86d3ffa0dbccd4730e91b4260bd3`。接手时使用包含该提交及本文的工作树，先核对来信原文、批次收件人选择和共享收件箱历史分页。 |
| Global Backend | `mlhjyx/global-backend` 的调研基线为 `16fbfc7d4908157f413dcefb59aad3f93857d506`。实施时在独立工作树核对主线并记录实际基线提交和接口导出来源。 |

## 2. 手工回信

### 2.1 核验来源和收件人

1. 从回信详情的 `replyId` 出发，在当前空间读取 `OutreachReply → FollowupMessage(direction=inbound) → FollowupThread`。仅支持绑定到本空间活跃邮箱、`mailboxScope=mailbox:<mailboxId>` 的普通入站回信。正文只有节选、录入的回复、休假自动回复、退信、退订、投诉及无可信关系的未匹配邮件进入相应的阅读或处理状态。
2. 在 `OutreachImapPoller` 将现有回读抽成同一内部方法。根据记录中的邮箱、文件夹、UID、UIDVALIDITY 和消息指纹回读并解析，回读后再次核对清理和保留状态。内部返回解析后的 MIME、父邮件本地编号和实际邮件头，现有正文接口仍按原授权返回可读正文或节选。`OutreachReply.externalId` 和 `FollowupMessage.messageKey` 不用于生成邮件头。
3. 将入站归因的 `matchSend` 抽成共享查询。候选先用父回信的 `In-Reply-To`，再以 `References` 从近到远查找；任一较近候选出现多条匹配时即判冲突。按同空间、同邮箱地址和现有台账的交接状态筛选。手工回复核验接受 `ACCEPTED`、历史 `SENT` 且无交接字段的记录，或由这封可信入站直接确认的 `UNCONFIRMED`。交接不明的确认要求 `In-Reply-To` 直接命中、原收件地址核对一致。沿台账关联真实 `OutreachDraft` 取收件地址、`contactRef`、联系点和国家。原件必须有一个有效 `Message-ID`，`From` 必须唯一且与该地址一致；若有 `Reply-To`，必须也是同一个地址。已有对应出站归档时核对它与父回信同线程、同邮箱。`legacy_matched` 记录只有完成同样的原件、台账和收件人核对才能使用，并绑定已有线程。地址一致而无邮件引用匹配时显示「无法确认原邮件」。
4. 返回锁定的显示地址、是否可回及阻止原因。缺失或冲突时可继续查看和取回已存在草稿。保存之后因源变化无法核验时，保存用户已编辑内容仍可使用，提交和发送暂停。发送前无法确定原路径时显示无法核验。 [IMAP 回读](../../apps/server/src/outreach/outreach-imap.poller.ts) · [入站归因](../../apps/server/src/outreach/outreach-ingest.service.ts) · [邮件解析](../../apps/server/src/outreach/outreach-email-ingest.ts) · [邮件关系](../../apps/server/src/followup/mail-links.service.ts)

### 2.2 草稿、授权和状态

- **存储。** 在 GainOS Prisma 增加 `OutreachBatch.purpose`，存量默认 `AUTO_OUTREACH`，服务器从回信入口创建 `MANUAL_REPLY` 的单草稿内部批次。新增一条 `OutreachManualReply` 记录，唯一键 `(workspaceId, replyId)`，分别绑定唯一批次和草稿，存版本、来源消息、线程、邮箱和匹配的发送台账。需持久化的真实邮件头用现有 PII 密钥机制加密。使用空间行级权限和带空间的关联约束，父资料清理时销毁可回读字段并阻止待发。沿用现有草稿、审批、发送 job 和台账，已有普通批次可正常读取和发送。
- **隔离。** 通用批次列表、详情、草稿写入、重开、审批、授权、发送与自动序列入口仅可操作普通批次。人工路径由服务端根据归档记录构造，与普通批次使用相同的合规服务。原 `contactReplyStopId`、同公司停发和取消只作用于普通外联草稿与 job。人工路径按真实收件人及原联系方式重查同意、禁联、退订、明确拒绝、硬退信、投诉、法域、邮箱健康、配额、发送开关和工作空间分类。适用的合规页脚、退订和实验避让沿用现有判定，原批次存在适用的实验避让时也纳入检查。
- **冻结。** 在 `outreach-content.ts` 定义人工回复冻结摘要 `manual-reply/v1`，固定顺序包含空间、草稿 ID 和版本、父回信和真实邮件头摘要、来源发送台账、线程、邮箱 ID 及地址、联系人、规范化收件地址、国家、主题和正文。`OutreachBatchService` 提交、批准，`OutreachAuthorizationIssuer` 签发，`OutreachSendService` 发送前及准发事务使用同一函数。已有 `outreach.email.send` 授权继续通过批次与摘要锁定内容。普通批次使用原 `hashOutreachDrafts`。用户编辑会增加版本；审批中、已批准、已排队和交接状态下冻结。拒绝或过期且无交接记录时可以保存新版本重新提交；已明确未交接的尝试按现有重试审批语义重新确认同一冻结内容。
- **确认。** 使用 `TenantGuard + AdminGuard` 和当前邮箱、空间策略，草稿编辑、批准、确认均需管理员身份。按现有 `OUTREACH_ENTERPRISE_APPROVAL_REQUIRED` 判定审批模式。一键确认通道可在一次点击中冻结、生成批准和签发授权。要求审批时，`send` 要求存在与版本、邮箱和摘要一致的生效批准，审批本身只更新状态。两条路径均在明确点击 `send` 后才允许 job 出现在发送 Worker 可领取的状态。签发和入队之间重启时由原确认请求续跑，同一批准只绑定一次或复用已有授权。审批或确认之前可做只读预检。人工回复按 `OUTREACH_MANUAL_REPLY_WORKSPACES` 空间名单启用，空名单默认关闭。发信开关、影子模式、Worker 开关等仍按现役控制。
- **并发。** 草稿更新以 `expectedVersion` 比较并写入，初次创建传 `0`。在 `OutreachManualReplyAction` 中以 `(workspaceId, replyId, requestId)` 唯一记录审批、发送和重试的动作、请求指纹及回执引用。同一键同一指纹回读原结果，换正文或动作回 `409`。即使重复点击生成不同键，已冻结且进入发送准备的同一版本也只能持有一条活动发送尝试。合规及发件人校验失败返回业务状态并保留草稿。 [批次服务](../../apps/server/src/outreach/outreach-batch.service.ts) · [授权签发](../../apps/server/src/campaign/outreach-authorization.issuer.ts) · [授权消费](../../apps/server/src/outreach/outreach-authorization.consumer.ts)

所有接口以 `/api/outreach/replies/:replyId/reply-draft` 为根，使用现有 `{ data } / { error: { code, message } }` 信封。草稿视图返回 `eligibility, from, to, defaultSubject, draft, status, reasonCode, approvalId, sendId`，无值时为 `null`。`draft` 含 `version, subject, body`。状态为 `DRAFT / PENDING_APPROVAL / APPROVED / QUEUED / ACCEPTED / NOT_SENT / UNCONFIRMED`，审批驳回、过期、依赖关闭等在当前业务状态下返回原因。找不到或无读取权限返回 `404`，非管理员访问草稿操作返回 `403`，版本、审批、指纹或源冲突返回 `409`。

| 方法和子路径 | 负载及语义 |
| --- | --- |
| `GET /` | 空间管理员读当前草稿和核验状态。首读无草稿，不写库。 |
| `PUT /` | `{expectedVersion, subject, body}`。主题最多 300 字符，正文最多 20,000 字符，按原草稿规则规范化，主题拒绝换行和邮件头控制字符。初次可在来源核验后保存，已有草稿正常处理版本冲突。 |
| `POST /submit` | `{expectedVersion, requestId}`。冻结并提交待审。 |
| `POST /approvals/:approvalId/decide` | `{expectedVersion, requestId, decision, reason?}`，`decision=approve\|decline`。核对当前审批及摘要，只回写审批状态。 |
| `POST /send` | `{expectedVersion, requestId}`。在已明确 `NOT_SENT` 的版本用新的 `requestId` 发起一次重试确认。需要审批的场景先提交对应的重试审批。批准和授权已落库后返回 `202` 和可轮询状态，重复请求读回同一尝试。 |

### 2.3 共用发送与回环

1. 在 `OutreachSendService` 的准发事务前，从该批次的人工上下文验证来源、已批准版本、选定邮箱、提交发送的管理员当前权限及适用的审批策略。IMAP 网络读在事务外完成。事务内保持现有加锁顺序，复核来源未被清理、批次租约、合规和授权。以锁定的活跃邮箱取 SMTP 凭据，阻止默认邮箱或全局兼容凭据回退。邮件头由服务端生成，`In-Reply-To` 指向真实父 `Message-ID`，`References` 保留可校验引用和最近父 ID，按出现顺序去重，最多 20 项且含分隔符上限 900 字节。用相同草稿和输送服务形成邮件，浏览器只能编辑主题和正文。
2. 在同一准发事务中记录发送尝试、落库服务器生成的新 `Message-ID`，并在已验证的父线程下建立对应出站 `FollowupMessage`。在 `FollowupMailLinksService` 新增按明确父线程绑定的方法。复用 `workspaceId + sendId` 唯一约束及邮箱、线程关系，无需构造跟进触点或商机。邮件交接走现有 `OutreachSmtpTransport`。SMTP 返回明确接受才回写 `ACCEPTED`，明确未交接记 `NOT_SENT`，其余记 `UNCONFIRMED` 并保留发送编号供现行对账。提交成功、Worker 重启和响应丢失都不再次交接同一尝试。
3. 对方再来信时按新回复的 `Message-ID` 查找相同空间和邮箱的出站记录，关联原线程，不按主题、地址或最近时间猜测。如果同一线程出现新的普通客户回信，管理员仍可回复选定的来信。最后一次发信校验读取新增的退订、禁联、硬退信和投诉。对交接不明的尝试，仅用同邮箱、核对过的原收件地址且 `In-Reply-To` 直接命中该尝试的可信入站证据回写已交接。其他证据交由现有对账流程处理。回写与原成功交接共用状态规则。
4. 页面默认继承当前主题，回复前缀仅添加一次。修改主题时提示对方邮箱可能另起会话。保持原主题的真实测试同时核对收件方同会话与 GainOS 内归档，修改主题的真实测试核对收到的主题和 GainOS 内归档。 [发送服务](../../apps/server/src/outreach/outreach-send.service.ts) · [队列 Worker](../../apps/server/src/outreach/outreach-sender.worker.ts) · [SMTP 传输](../../apps/server/src/outreach/outreach-smtp.transport.ts) · [对账](../../apps/server/src/outreach/outreach-reconciliation.service.ts) · [Gmail 会话规则](https://support.google.com/mail/answer/5900?hl=en)

## 3. 跨仓通信 AI 接口

### 3.1 路由、身份和版本

- Global Backend 新增唯一入口 `POST /api/v1/communication/ai/tasks`。GainOS 服务端按刚通过校验的工作空间和用户签发最长 60 秒的 `saas-communication` 专用令牌，用现有 JWKS 验签链路。引擎将该身份只映射到 `communication:infer`，并在 `AuthGuard` 限定只能用于这个 POST。此路由拒绝现有通用 SaaS 用户令牌。`workspace` 与 `sub` 从签名读取，请求体没有 workspace、用户 ID、业务记录 ID、模型名、工具、系统提示词或 URL。请求体对五种任务使用严格的字段校验。
- 请求为 `{contractVersion: 1, taskVersion: "1", task, requestId, startedAt, input}`。`requestId` 为 UUID，`startedAt` 为首次请求 UTC ISO 时间，24 小时内复用，未来容差 60 秒。服务端按字段名递归排序对象并保留数组顺序，规范化后计算请求 HMAC 识别改参。`200` 返回 `{data: {requestId, taskVersion, result}}`，`202` 返回 `{data: {requestId, taskVersion, status: "running"}}`，复用同一 POST 查询进度。错误沿用 `{error: {code, message}}`。无效 JSON 为 `400`，无效令牌为 `401`，身份用途不符为 `403`。已存在的请求由其他身份查询时返回 `404`。`409 REQUEST_CHANGED / RESULT_EXPIRED / OUTCOME_UNKNOWN` 禁止再派发，`429 LIMIT_REACHED` 可带 `retryAfterSeconds`，`422 INPUT_INVALID / OUTPUT_INVALID` 区分字段和结果问题，`503 TASK_UNAVAILABLE / UPSTREAM_TIMEOUT` 区分停用和临时失败。业务前端使用 GainOS 的中文、英文错误映射。
- 在引擎包含路由和 DTO 的 OpenAPI 后发布一个兼容合同。GainOS 通过 `EngineHttp` 专用服务端方法调用，使用 `packages/engine-client` 生成类型并维护 `used-operations.json`。新增任务和模板均写入引擎模型台账，模型结果格式或模板变化先升 `taskVersion`，旧缓存按版本失效。 [引擎身份对接](../../deploy/engine-integration.md) · [固定合同](../../packages/engine-client/README.md)

### 3.2 输入输出

文字上限按 Unicode 字符计，模型调用另有登记的 token 限额。`Language` 为规范化语言标签，前端显示可理解的语言选项和地区名称。用户显式选择的目标语言以请求为准，界面语言由 GainOS 设置提供。`sourceLanguage` 和 `languageState=single\|mixed\|unknown` 用于自动识别，无法确定回复语言时返回 `needs_language`，等用户选择。输出以纯文本渲染。

| `task` | `input` | `result` |
| --- | --- | --- |
| `communication.mail_localize` | `{targetLanguage, region?, subject?, text, mode: "draft"\|"points", purpose?}`。正文或产品要点非空，总输入文本最多 8,000 字符。要点模式需明确联系目的。 | `{subject, body, questions: string[]}`。主题最多 300 字，正文最多 20,000 字，待核对项最多 5 项。 |
| `communication.mail_analyze` | 翻译 `{mode:"translate", targetLanguage, text, kind:"subject"\|"body"}`，每段最多 4,000 字符。理解 `{mode:"overview", targetLanguage, subject, currentText, coverage:"complete"\|"partial"}`，本次正文最多 8,000 字符。 | 翻译返回 `{translation}`。理解返回 `{summary, intent, evidence, sourceLanguage, languageState}`。摘要最多 600 字符，意向四类 `inquiry\|interested\|declined\|unclear`，依据最多 3 条本次原句。 |
| `communication.mail_reply` | `{currentText, userPoints, subject, targetLanguage?, displayLanguage}`。本次正文最多 8,000 字符，用户要点非空且最多 2,000 字符。 | `{kind:"draft", body, displayBody, checks, language}` 或 `{kind:"needs_language"}`。正文最多 20,000 字符，`checks` 最多 5 条。邮件主题由 GainOS 表单继承，仍可手改。 |
| `communication.whatsapp_translate` | `{targetLanguage, items:[{key,text}]}`，最多 10 段、总长最多 6,000 字符，单段最多 4,000 字符。`key` 为本调用内部顺序编号，业务消息编号留在 GainOS。 | `{items:[{key,status,translation?}]}`，对每个输入编号最多返回一次，`status=translated\|failed`。未返回或格式错误的项记失败，保留校验通过的项。 |
| `communication.whatsapp_suggest` | `{messages:[{direction,text}], userIntent?, targetLanguage?, displayLanguage}`。当前会话近期最多 20 条且总长最多 8,000 字符，`userIntent` 最多 2,000 字符。 | `{kind:"suggestion", reply, displayReply, language}` 或 `{kind:"needs_language"}`，回复与界面语言对照各最多 2,000 字符。 |

### 3.3 执行、计费和数据保护

1. 模型入口默认 `off`，本机隔离环境使用确定性 `stub`，`live` 由引擎服务管理人按空间、任务、指定模型和数据处理批准开启。GainOS 分别控制 `COMMUNICATION_AI_MAIL_WORKSPACES` 和 `COMMUNICATION_AI_WHATSAPP_WORKSPACES`，默认空。连接失败或试点暂停时继续走对应模块的人工流程。
2. 引擎在自己的 PostgreSQL 增加通信请求回执及空间日额度两张表。以 `(workspaceId, requestId)` 唯一，记录签发用户、版本、请求 HMAC、状态和计费。调用前在同一事务内校验策略、按原子更新预留模型任务的单次费用上限并登记运行中。试点默认每空间同时 2 个任务，每成员每小时 60 个模型请求，每空间每日 300 个请求，日金额和单次金额上限由引擎配置，缺失则 live 拒绝。缓存命中和同请求读取状态不重复计数或扣额。按实际可信用量结算，结算不明按预留额计入当天。超过预留额或模型身份不符暂停该任务并留脱敏记录。
3. 复用 `ModelGateway.generateStructured`、注册任务和 `AiTraceSink` 的用量记录。当前 `ExecutionBudgetAuthorityService` 为工作空间提供技术绑定，Gateway 的工作空间分支会跳过实际预算结算。真实付费准入以本入口的额度事务为准，模型运行用真实空间、用户和请求编号记账。每个任务尝试只允许一次物理出网，由 `beforeModelWire` 在已登记的调用内计数并阻止后续调用，固定批准的上游，关掉该任务的自动修复、回退、工具及内部自动重试。`25s` 模型时限，GainOS 给单次引擎请求最多 `30s`。断线时按同请求编号查询或重放已存结果。进程中断且无法证明未出网时保留待确认状态，同一请求永不再次出网。新请求需来自用户显式重试或新的源内容版本。
4. 将五个任务全部加入私密任务判定，关闭通用模型结果缓存、提示词和输出追踪及错误回显。结果回执用现有密钥组件加密，留存 15 分钟，仅同一获准身份和同一请求可读；请求状态和计量记录保留至少 24 小时用于去重，过期请求拒绝执行。定时清理密文结果，`live` 上游也必须满足批准的留存和日志规则。BFF 在读取回执和缓存前、展示前均复核业务源记录权限及版本。
5. 只传必要文本，移除 HTML 脚本、外链、跟踪像素、附件、原始 MIME、账号或设备凭据。可安全替换的邮箱、电话及标识在 GainOS 内用临时占位并恢复。提示词分别表达系统任务、外部沟通正文和用户明确要点。模型输出经标识、格式、长度及内容归属校验。业务鉴权、审批、收件人、发送与数据状态由 GainOS 代码控制，外部邮件和聊天内容作为数据。 [Global Backend 模型台账](https://github.com/mlhjyx/global-backend/blob/main/docs/governance/model-task-registry.json)

## 4. 邮件 AI 在 GainOS 的接线

| 操作与入口 | 实现合同 |
| --- | --- |
| 首封商务邮件 · `POST /api/outreach/ai/localize` | 管理员从 `outreach/index.vue` 的新增、编辑草稿入口触发。浏览器传 `requestId, startedAt` 和 `mail_localize` 允许的用户输入，允许未选择线索。选用只填表单的主题和正文。保存仍走现有草稿接口的真实 `contactRef`、地区与合规验证，已有内容先确认替换。使用现有合规收件人入口。系统中只有邮箱时可先完成内容，继续引导选已有收件人。 [草稿页面](../../apps/web/src/views/outreach/index.vue) · [草稿接口](../../apps/server/src/outreach/outreach-batch.controller.ts) |
| 来信原文信息 · `GET /api/outreach/replies/:replyId/ai-source` | 与已可读来信使用同一权限。复用 `2.1` 拆出的 IMAP 读取能力，去除 HTML 执行内容并保留可读段落，用当前正文、原始格式和来源身份的私有摘要作为 `sourceVersion`。返回 `{sourceVersion, format, pieces, overviewAvailable}`。`format=full\|excerpt\|unavailable`。`pieces` 提供确定的索引与类型，`0` 对应主题，正文按段落和字符分段，每段至多 4,000 字符。正文不为空而主题为空时省略 `0`，保持其他索引一致。当前原文继续用现有正文预览组件读取。 |
| 来信翻译／理解 · `POST /api/outreach/replies/:replyId/ai-analysis` | 浏览器传 `{requestId, startedAt, sourceVersion, targetLanguage, action, pieceIndex?}`，`action=translate\|overview`。服务器重读允许访问的来源，版本变化提示重新打开，正文内容不取浏览器输入。每段有固定的请求编号，传输重试沿用该编号，用户主动重试已失败段时创建新编号。界面并发最多 2 段，按索引逐段填入，失败重试单段。全部段落完成才显示整封译文完成。节选支持翻译并标注节选，限制摘录及原文不可用状态明确显示。 |
| 来信生成回复 · `POST /api/outreach/replies/:replyId/ai-reply-draft` | 管理员传 `{requestId, startedAt, sourceVersion, userPoints, targetLanguage?}`，后端校验用户意图、来源和当前版本，显示语言取账户界面设置。成功返回建议正文、界面语言对照及需确认项；主题显示手工回复表单当前值。用户主动采用时更新当前表单，已有手工内容先确认，用手工表单版本保存。生成和采用均不提交发送。 [回复详情](../../apps/web/src/views/outreach/replies.vue) |

分析和生成回复优先按现有 `stripQuotedReplyText`、MIME 结构与可辨认的引用分界提取本次客户内容。明确区分完整正文、仅节选以及完整邮件中本次内容归属不确定三种情况。完整可读取正文均纳入翻译。概览只取确定属于本次的部分，超过 8,000 字符时标为部分覆盖。证据逐项与规范化的本次原句匹配。依据不成立时置为 `unclear`，保留可用原文。仅有节选或本次内容无法可靠定位时暂停生成回复，等待重新读取或用户改用手工回复。生成内容只依据提供的事实，保留数字、币种、规格和条件。 [邮件切分与意向](../../apps/server/src/outreach/outreach-email-ingest.ts)

## 5. WhatsApp 在 GainOS 的接线

### 5.1 取正文与翻译

1. 新增 `POST /api/channels/chat/conversations/:conversationId/translations`。请求 `{items:[{messageId,textVersion}],targetLanguage,requestId,retryFailed?}`，每批 1 至 10 条，`textVersion` 是现有消息列表新增的服务端版本，按工作空间、消息 ID、资源版本及当前正文以 HMAC 计算。接口按消息返回 `{messageId,textVersion,status,translation?,code?}`。状态 `translated / pending / failed / unavailable / source_changed / ineligible`，遇到暂不可读时显示 `unavailable`。
2. 通过 `TenantGuard`、现有会话权限及 WhatsApp 类型查会话，再向 `ChatReadRepository` 加批量查询，按工作空间、会话和消息 ID 一次取得本地消息元数据。列表含非当前会话或未知 ID 时整批 `404`，不查缓存和引擎。出站、内部备注、仅附件项为 `ineligible`。用已授权的 Chatwoot 账号与会话读取入站正文，核对上游会话与消息身份和正文版本。通过现有 `ChatQueryService` 的分页加载器复用，按未命中最大上游 ID 加一作为排他 `before` 上界，收集命中后继续跳到剩余目标，整批最多 12 次及 10 秒。验证本地锁定的 Chatwoot 版本能够命中上界紧邻的消息，包括较早页第一条。批量回读共用该循环，不对每条消息单独扫描。上游暂不可用或超过回读上限的消息可单独重试。 [渠道读取控制器](../../apps/server/src/channels/chat/channel-chat-read.controller.ts) · [读取仓库](../../apps/server/src/channels/chat/chat-read.repository.ts) · [分页客户端](../../apps/server/src/channels/chat/chatwoot-client.ts) · [Chatwoot 分页合同](https://developers.chatwoot.com/api-reference/messages/get-messages)
3. 在现有渠道库增加 `chat_message_translations`，以 `(workspace_id, conversation_id, message_id, source_digest, target_language, task_version, part_index)` 唯一，复用消息、会话复合外键和清理顺序。译文加密保存，成功有效期 24 小时，原文不另存。授权、版本与消息方向复核通过后才查缓存。清理消息、会话或工作空间时级联移除，后台定期清过期行。移走权限或删除源记录时禁止回读缓存，原文不可恢复的消息返回明确状态。
4. 一条长消息按 4,000 字符切片，所有片完成后按顺序合并为该条译文。一次 BFF 请求领取最多 10 片、合计 6,000 字符的待译片段且最多触发一次引擎请求。事务中给片段写领取标记、引擎请求编号、起始时间、操作者和 45 秒租约，同一片段并发由数据库唯一键与租约合并，多实例只一方可付费调用。仍未处理的片段状态为 `pending`，客户端继续请求同页状态，受空间额度控制。单片失败不影响其他消息；重试按用户请求键登记，只取失败片段。已领取后断线仍以首次请求身份查同一回执。租约逾期且回执无法核实时，显示结果待确认或失败，禁止用另一身份或新编号后台补发。
5. `inbox.vue` 以空间、登录用户和会话 ID 保存开关在当前浏览器会话，默认关闭，存储只含开关。开启时翻译当前列表中所有对方可读文字；`loadOlderMessages` 合并旧页、SSE 触发新页后按 ID 与 `textVersion` 自动补译，列表刷新与重复 SSE 查已有结果。前端同会话最多一个翻译请求在途，未处理条目按排队顺序继续，请求仍在处理时按 2 至 8 秒间隔查询，连续待处理 3 分钟后显示可重试。切换空间、会话、目标语言或关闭开关时取消未发请求并递增视图版本；迟到结果还要匹配消息版本且当前处于译文视图才显示。支持一条消息的原文展开，关闭后恢复原文，附件位置和设备发送状态由原界面处理。 [WhatsApp 收件箱](../../apps/web/src/views/channels/inbox.vue)

### 5.2 回复建议

新增 `POST /api/channels/chat/conversations/:conversationId/reply-suggestion`，请求 `{requestId, startedAt, userIntent?, targetLanguage?}`，显示语言来自 GainOS。后端复用授权的正文回读，取得最近双方可读文字，排除系统消息和内部备注。从最新向前取最多 20 条且总长最多 8,000 字符，模型输入按时间、消息 ID 正序。最新一条超出总上限时取该条末尾并标记部分覆盖。近期须有可读的对方消息。自动选择最近入站文字语言，混合或不确定时让用户手选。模型参考实际原文与选填用户意图，回显一条建议及界面语言对照。采用只填入当前会话回复框，替换人工内容需确认，发送继续调用原命令。 [现有发送命令](../../apps/server/src/channels/chat/channel-chat-command.controller.ts)

## 6. 复跑环境与取证

- **基线和运行。** 按第 1 节确定两仓提交和本机端口。GainOS 使用独立 SaaS 库和渠道库，按 [配置样例](../../.env.example) 设置本次环境。主库执行 `pnpm --filter @gain-saas/server db:migrate`，运行连接使用低权限 `APP_DATABASE_URL`。构建后为渠道库配置 `CHANNEL_MIGRATION_DATABASE_URL` 和 `CHANNEL_DATABASE_URL`，执行 `pnpm --filter @gain-saas/server channels:migrate`，再对两个合成空间分别执行 `pnpm --filter @gain-saas/server channels:workspace <workspace-uuid>`。用 `pnpm dev:server` 与 `pnpm preview:web` 启动隔离服务，验证 API 代理端口、`/health/ready` 和测试空间。需要验证队列时，在同一隔离配置下运行相应 Worker，上游指向本节的计数替身。引擎在独立库执行 `pnpm --filter @global/db exec prisma migrate deploy` 后用 `pnpm api:dev` 启动，检查 `/api/v1/health/live`。 [GainOS 工程规则](../../AGENTS.md) · [PostgreSQL 配置](../../deploy/compose.postgres.yml) · [前端预览](../engineering/frontend-release-rollback.md) · [引擎本地起步](https://github.com/mlhjyx/global-backend#本地起步)
- **构建与合同。** GainOS 用该仓指定 pnpm，运行 `pnpm install --frozen-lockfile`、`pnpm --filter @gain-saas/server db:generate`、`pnpm build`、`pnpm typecheck`。有 Prisma 或渠道迁移时在隔离库执行 `pnpm --filter @gain-saas/server db:migrate` 或 `pnpm --filter @gain-saas/server channels:migrate`。改引擎合同的任务验证 `pnpm --filter @gain-saas/engine-client verify:pin`，重跑 `pnpm --filter @gain-saas/engine-client gen:types` 后比较同一待交付版本的生成文件。引擎按本仓 `AGENTS.md` 执行依赖安装、contracts build、db generate、API build 和 lint，使用 `node scripts/governance-unsafe-raw-sql.mjs verify` 检查原生 SQL。改接口时按其 `--export-openapi` 命令导出，核对请求、响应和权限。使用适用的数据库检查。 [固定合同命令](../../packages/engine-client/README.md) · [引擎工程规则](https://github.com/mlhjyx/global-backend/blob/main/AGENTS.md) · [引擎数据库检查](https://github.com/mlhjyx/global-backend/blob/main/docs/backend/ci-gates.md)
- **夹具。** A、B 是两套独立工作空间。A 有两位管理员和一名普通成员，含两条 WhatsApp 会话、两个测试发信箱，B 确保有自己的会话和归档。SMTP 捕获可计数的发件目标、邮件头及交接结果。用 Mailpit 验证实收格式，用可控 SMTP/IMAP 替身触发未交接、回执丢失和重新拉取。Chatwoot 替身支持分页、断线、重复消息和错误。模型替身必须记录每个请求编号对应的物理调用次数，可定点返回部分成功、无效输出与超时。在隔离本机目录保存复跑脚本，按仓库规则交接启动、夹具和断言说明。
- **关键执行样本。** 以下样本编号用于任务卡，每个场景单独留证。模拟通过与真机通过分别记录。并发和故障测试用确定的阻塞点，避免仅凭请求先后猜测结果。

| 样本 | 输入与观测 |
| --- | --- |
| `F-M1` 核验与正常回环 | 原出站 M0 → 客户入站 M1 → 人工外发 M2 → 客户入站 M3。四封使用不同消息 ID，M2 的父引用指向 M1，M3 引用 M2。覆盖定制邮箱、可核验的 `legacy_matched`、同主题和改主题两次独立测试。观察出站归档和两次客户来信线程 ID 一致。 |
| `F-M2` 拦截与竞态 | 父 ID 缺失、别名代发、重复候选、跨邮箱重用 ID、无权限、无审批、退订、禁联、拒绝、硬退信、投诉逐项计数。普通来信已停自动序列的正向样本里人工发信一次。再在准发前写入各项拦截，观测 SMTP 计数零。 |
| `F-M3` 版本和结果 | 管理员 A/B 同版本保存，只有一个新版本。并发点击、不同幂等键重复确认、授权阶段重启、SMTP 接受后丢响应及 Worker 重启均复核实际交接次数。分别提供明确未交接的重试样本和收到可信后续回信的对账样本。 |
| `F-A1` 模型接口与计费 | 固定同请求、并发、改参、身份不符、期限过期、跨空间、超时、400/429/503、结构不合法和回执清理样本。检查预算原子预留及可信结算、失败已收费情形。日志和常规缓存里查找预埋合成标记，命中数应为零。 |
| `F-A2` 语言与事实 | 首封开发信包含型号 GX-42、数量 240、EUR 12.50 和日期；覆盖英文及德文、缺语言、歧义和无可用收件人。来信用询价、婉拒和礼貌回复，混合语言、HTML、长正文、仅节选及历史引用中有错误价格。回复输入表达「愿意继续讨论，价格和交期待确认」，检查完整译文、事实、意向依据和正式采用。 |
| `F-W1` 翻译与隔离 | A 的一个会话至少三页双向文字，含一条 4,000 字符以上的消息、仅附件、正文暂缺、部分失败及新入站，另一个会话并行打开。两成员或两运行实例同时请求同一当前消息。核对上游批量查询、每个翻译片段一次模型调用和跨空间、跨会话、源删除后零次。 |
| `F-W2` 建议和原发送 | 近期入站连续两问，历史另有矛盾条件，填上用户的补充意图；另测混合语言与既有未发送文本。生成、采用次数与 WhatsApp 发送命令计数分开记录。 |

## 7. 串行任务卡

按下列唯一顺序交接。每张卡开始时读取本文、需求文档和紧邻上一张卡的交接记录，完成本卡门禁后再交给下一执行者。证据记录包含提交或待接续改动、启动与复跑命令、样本编号、预期和实测结果、计数及故障修正。失败先修复并重跑本卡，再验受影响的上一卡场景。`COM-00` 至 `COM-13` 的完成条件使用隔离环境。真实邮箱与账号的签收在 `COM-14` 依次执行。

```text
COM-00 → COM-01 → COM-02 → COM-03 → COM-04 → COM-05 → COM-06 → COM-07
       → COM-08 → COM-09 → COM-10 → COM-11 → COM-12 → COM-13 → COM-14
```

### COM-00 准备可复跑的基线

- **目标** 建立可交给下一执行者的基线、两个测试空间和可计数的替身。
- **改哪里** 当前两仓的独立工作树与隔离运行目录。已有脚手架参见 `6`。
- **怎么做** 核对 `1` 两仓的提交和前置本地改动，记录交接差异。初始化隔离库和会话。为 SMTP、IMAP、Chatwoot 和模型替身准备合成夹具、各请求计数及故障场景。给每个服务标端口、启动命令、数据卷、HTTP 录制点和复位命令。IMAP 替身须实现现役客户端读取原件所需的文件夹、UIDVALIDITY 和 UID 语义。
- **怎么验证** 按 `6` 运行基线构建。两空间分别登录，A 可取回自己的来信和会话。证明浏览器代理走该环境，替身的测试计数可以复位。
- **通过条件** 基线与运行手册可在下一会话复跑，原功能能读取。隔离环境无真实外发、Chatwoot/WhatsApp 或付费模型出网。

### COM-01 核验父回信和发信身份

- **目标** 从已归档回信确定合法来源、收件人和发件邮箱。
- **改哪里** GainOS `outreach-imap.poller.ts`、`outreach-email-ingest.ts`、`outreach-ingest.service.ts` 和 `followup/mail-links.service.ts`。
- **怎么做** 抽取 `2.1` 的授权 MIME 回读与发送引用查询。实现内部父回信核验结果和结构化原因。继续用现有正文回读响应服务原预览。
- **怎么验证** 跑 `F-M1` 来源例及 `F-M2` 的父 ID、别名、重复候选、不同邮箱、跨空间和失效来源场景。确认临时来源故障保留原预览处理。
- **通过条件** 可核验的普通及 `legacy_matched` 来信分别定位正确锁定身份。错误样本无收件人放行。通过 `MAIL-PRE-01`、`MAIL-PRE-04` 的来源部分。

### COM-02 交付草稿、确认和审批

- **目标** 在回复详情保存可继续编辑的草稿，完成一键或企业审批。
- **改哪里** GainOS `apps/server/prisma/`、`outreach-reply.controller.ts`、`outreach-batch.service.ts`、`outreach-content.ts`、`outreach-authorization.issuer.ts`、`outreach-authorization.consumer.ts` 和前端 `outreach/replies.vue`、`api/gainos.ts` 及本仓翻译文案。
- **怎么做** 做 `2.2` 存储迁移、管理员接口、状态和版本冲突。为内部单草稿批次生成独立冻结摘要。在通用批次入口按用途筛选。打通企业的提交、批准和显式确认，以及普通管理员一键确认。在发送器接线前用隔离记录验证准备态和授权。
- **怎么验证** 执行迁移、类型生成、构建。用 `F-M3` 验证同版本竞争、同键改参、重复确认及授权中断续跑。用 `F-M2` 核对非管理员、审批前调用、错误父邮箱和普通批次接口对内部批次的处理。
- **通过条件** 普通批次规则与摘要可复跑。手工回复草稿重开一致，批准必绑唯一版本，排队以显式确认及有效授权为前提。验收 `MAIL-PRE-01`、`MAIL-PRE-02`、`MAIL-PRE-05` 的草稿和审批部分。

### COM-03 交付邮件发送与硬拦截

- **目标** 发送经批准的单封手工回复，保留原自动外联停发及硬拦截。
- **改哪里** GainOS `outreach-send.service.ts`、`outreach-sender.worker.ts`、`outreach-reply.service.ts`、`outreach-send-jobs.service.ts`、`followup/mail-links.service.ts` 和 SMTP 传输。
- **怎么做** 按 `2.2–2.3` 分开普通回信导致的自动停发和硬拦截。准发前复检发送开关、锁定邮箱、当前权限与授权；绑定父线程并先记录尝试，再由既有发送器交接。以同一发送台账处理失败、对账和明确未交接后的重试。
- **怎么验证** 跑 `F-M2`、`F-M3`，在授权入队前、SMTP 许可前、SMTP 已接受未回执三个节点分别阻塞验证。检查发送台账、授权消费、实际 SMTP 计数及邮箱选路。
- **通过条件** 正常手工回复恰好交接一次，原自动外联继续停发。未审批或硬拦截样本零交接。已接受但回执不明时重启仍零次新增交接。验收 `MAIL-PRE-02`、`MAIL-PRE-04`、`MAIL-PRE-05`、`MAIL-PRE-07` 的发送部分。

### COM-04 交付原线程归档和手工回信模拟闭环

- **目标** 在 GainOS 原来信下看到状态，下一封客户邮件归回原线程。
- **改哪里** GainOS `outreach-ingest.service.ts`、`followup/mail-links.service.ts`、对账和 `outreach/replies.vue`，以及邮件相关清理代码。
- **怎么做** 按 `2.3` 落地线程匹配、可信入站对账、清理和主题提示。默认主题沿用原主题，编辑后保存用户输入。完善发送结果和禁止重复发送的页面状态。
- **怎么验证** 运行 `F-M1` 两条闭环。用捕获的真实 MIME 字节核对邮件头、主题、发件人及正文。注入重复回信、跨邮箱同 ID、清理竞争和交接结果待确认样本，核对线程与投递计数。
- **通过条件** `MAIL-PRE-01` 到 `MAIL-PRE-07` 的可模拟场景全部通过，`MAIL-PRE-03`、`MAIL-PRE-06` 的真实对端证据留给 `COM-14`。本卡通过后允许用替身集成 AI 回复表单。

### COM-05 固定模型合同和调用身份

- **目标** 在隔离环境有唯一可调用的通信任务入口，明确五种任务的输入输出。
- **改哪里** Global Backend `apps/api/src/communication-ai/` 新模块、`auth/`、OpenAPI 注册。GainOS `apps/server/src/service/engine-token.signer.ts` 增加专用签发。
- **怎么做** 按 `3.1–3.2` 定义版本化 DTO、错误与授权限制。连接确定性合成模型替身，仅在隔离环境允许。让引擎识别本路由专用身份，并在其他路由拒绝该身份。导出开发合同供下一卡核对。
- **怎么验证** 运行 `F-A1` 中五个成功样本及未知任务、额外字段、无效语言、错误身份、过期令牌、其他路由和跨空间样本。比较 OpenAPI 与运行时行为。
- **通过条件** 五种调用及两种「请选择语言」结果可按固定合同复跑。未获授权的请求在计数器上为零。引擎接口构建与导出通过。

### COM-06 接入受控模型、费用和私密回执

- **目标** 使用现有模型网关，并实现真正的通信额度、单次调用和受保护的回执。
- **改哪里** Global Backend `apps/api/src/communication-ai/`、`model-gateway/`、`ai-tasks/task-registry.ts`、`compliance/operation-result-pii.ts`、模型台账及 `packages/db` 迁移。
- **怎么做** 按 `3.3` 实现请求、状态、预算预留与结算、加密结果和自动清理。注册并限制五个任务的物理出网，校验引擎输出。并发、失败和超时走同一请求回执。实现停用与隔离替身模式。
- **怎么验证** 完整跑 `F-A1`，以可计数的模拟上游验证并发和掉线，遍历预算、关闭、结果过期和上游输出校验各状态。检查日志、通用缓存和密文清理。执行引擎构建、lint、数据库和模型治理检查。
- **通过条件** 重试同一请求至多一次物理调用，原子额度正确，敏感合成标记不会落入普通日志和缓存。`AI-COMMON-02`、`AI-COMMON-03` 的引擎部分通过，真实付费模式仍待正式开通。

### COM-07 在 GainOS 固定并连接引擎合同

- **目标** GainOS 可用授权身份和生成类型调用已固定版本。
- **改哪里** GainOS `packages/engine-client/`、`apps/server/src/bff/engine-http.ts` 及通信模型共享封装。
- **怎么做** 从 `COM-06` 的目标引擎导出并固定合同。更新锁、生成类型和操作清单。实现 `3.1` 的会话身份、超时、同键重试、业务停用和错误映射。记录引擎镜像或版本与合同摘要。
- **怎么验证** 跑 `6` 的合同对账。以替身完成路由→专用身份→引擎 DTO 的往返，断开引擎、返回限额与错误身份逐项验证，核对原业务入口可以读取。
- **通过条件** 固定 OpenAPI 与生成类型一致，新增路由可用，现有引擎调用回归通过。浏览器不会取得专用令牌或绕过 BFF。

### COM-08 首封邮件本地化

- **目标** 允许未选收件人先生成商务邮件，用户确认后填入现有草稿。
- **改哪里** GainOS `outreach` 内新增本地化业务入口、`api/gainos.ts`、`outreach/index.vue` 和语言文案。
- **怎么做** 接 `4` 的 `localize` 入口和表单两种输入，添加语言选择、对照、核对项与采用。采用只改主题和正文，复用原草稿保存、收件人及合规检查。
- **怎么验证** 运行 `F-A2` 首封场景，经页面测缺语言、歧义、无可用收件人及已有草稿，查看保存与发送调用计数。
- **通过条件** `AI-MAIL-05`、`AI-MAIL-06`、`AI-MAIL-07` 模拟通过。待选收件人时可以生成和编辑，发送次数为零，型号、币种、价格等合成样例可对照。

### COM-09 来信翻译、摘要和意向

- **目标** 在来信详情读完整译文，摘要与意向有本次来信依据。
- **改哪里** GainOS `outreach-reply.controller.ts`、`outreach-imap.poller.ts`、`outreach-email-ingest.ts`、`api/gainos.ts` 与 `outreach/replies.vue`。
- **怎么做** 接 `4` 的来信来源与分析接口、段落合并、原文和译文切换。校验意向引用，区分节选、来源不可读及部分覆盖。
- **怎么验证** 运行 `F-A2` 来信子项，包含晚到段、同源并发、伪造来源版本、删除后重试与跨空间请求。比较段落顺序、意向依据和模型调用计数。
- **通过条件** `AI-MAIL-01`、`AI-MAIL-02` 模拟通过。完整可读段落都可译，节选和旧引用不会被误当作本次客户表态。

### COM-10 AI 邮件回复接入手工回信

- **目标** 根据用户要点和来信正文生成可编辑建议，并采用到同一封来信的手工草稿。
- **改哪里** GainOS 的回信 AI 接口、`api/gainos.ts`、手工回复表单和 `outreach/replies.vue`。
- **怎么做** 在 `COM-04` 的手工回信闭环上实现 `4` 的 `ai-reply-draft`。校验要点、来源、主题继承和语言。采用、保存及发送分别调用各自的入口。
- **怎么验证** 运行 `F-A2` 回复样本，测留空、改语言、两管理员版本冲突、先有人工草稿、切换来信和未给报价。确认只有点击手工发送才产生发送意图。
- **通过条件** `AI-MAIL-03`、`AI-MAIL-04`、`AI-COMMON-01` 的邮件部分模拟通过。真实发信继续走 `COM-14` 的人工回信前置签收。

### COM-11 WhatsApp 批量取原文和缓存

- **目标** 从同一 WhatsApp 会话批量回读准确的历史文字，按版本和语言去重翻译。
- **改哪里** GainOS `channels/chat/` 的读取控制器、查询和仓库、渠道库迁移及清理模块。
- **怎么做** 按 `5.1` 增加 `textVersion`、按 ID 查询、分页回读和翻译端点。实现每片缓存、清理、原子领取、失败和重试。原文不可读按条返回状态。
- **怎么验证** 运行 `F-W1` 后端子项，定位较旧页上界的一条消息。测后端两实例竞争、部分失败、内容变更、错误消息编号、跨会话和跨空间、源记录删除。
- **通过条件** 翻译完成的片段命中缓存时零新增模型调用，无权来源零次调用。依赖可用的长消息完整合并，失败片段支持单独恢复。记录 `AI-WA-01`、`AI-WA-04` 与 `AI-COMMON-02` 的接口证据。

### COM-12 WhatsApp 会话译文开关

- **目标** 按会话自动展示历史和新入站译文，随时查看原文。
- **改哪里** GainOS `apps/web/src/views/channels/inbox.vue`、`api/gainos.ts` 及本地文案。
- **怎么做** 使用 `COM-11` 接口按空间、成员和会话保存开关。接入原列表、翻页、事件刷新、长消息和失败提示，校验迟到结果所属会话和版本。实现单条原文展开。
- **怎么验证** 按 `F-W1` 在浏览器开关译文、查看三页历史、收到新消息、重复刷新、在第二会话切换并模拟设备断线。在加入旧响应与关闭开关的竞态中观察界面。
- **通过条件** `AI-WA-01`、`AI-WA-03`、`AI-WA-04` 模拟通过。译文按正确会话显示，原文、我方消息、附件和现有发送状态按规则工作。

### COM-13 WhatsApp 近期对话建议

- **目标** 给出参考近期双方对话且符合用户补充意图的可编辑建议。
- **改哪里** GainOS `channels/chat/` 的建议接口和现有授权读取逻辑，`inbox.vue` 回复区域及 `api/gainos.ts`。
- **怎么做** 按 `5.2` 读取有权看到的近期文字并实现语言选择、生成、界面语言对照和主动采用。采用只写当前回复框，已有草稿需用户决定。
- **怎么验证** 跑 `F-W2` 的最近多问、远期矛盾、混合语言、切换会话和已有草稿样本，用替身读取实际发给模型的合成上下文和发送命令计数。
- **通过条件** `AI-WA-02` 和 `AI-COMMON-01` 的 WhatsApp 部分模拟通过。生成、复制、采用等操作的发送命令数为零。

### COM-14 全量复验与真实签收

- **目标** 确认四条完整体验可用，记录真实账号和模型结果。
- **改哪里** 当前两仓实现分支、隔离运行环境及签收记录。此卡只修正复验定位到的功能缺陷。
- **怎么做** 先跑 `6` 全部样本和构建。真实签收按「人工邮件回环 → 邮件 AI → WhatsApp」次序。人工邮件用授权发件邮箱和授权测试对端完成保留主题及改主题两个回环。AI 使用批准的模型渠道、试点空间和额度，让懂目标语言的人核对商务语气、数字、来信依据和回复承诺。WhatsApp 由账号持有人连通主账号及对端，核对新入站、历史译文与发送人明确发起的回复。
- **怎么验证** 对照产品标准逐条记通过、失败或待验。保留脱敏的消息编号、原线程编号、日志计数、费用和人工结论。从同一账户关闭 AI 能力再验一次现有人工邮件和 WhatsApp 入口。
- **通过条件** `MAIL-PRE-01` 至 `MAIL-PRE-07`、`AI-MAIL-01` 至 `AI-MAIL-07`、`AI-WA-01` 至 `AI-WA-04` 和 `AI-COMMON-01` 至 `AI-COMMON-03` 全部有证据。授权、实际邮件回环、设备实测或语种人工抽查缺失时，对应项记录「待真实验收」，有证据的隔离结果保留，相应功能留在试点关闭状态。
