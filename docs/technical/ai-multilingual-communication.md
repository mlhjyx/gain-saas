# 邮件与 WhatsApp 多语言协助技术方案

> 文档 ID `DOC-TECH-AI-MULTILINGUAL-COMMUNICATION-001` · 2026-12-25
>
> 生产已接入正式手工回复邮件路径（默认关闭，须显式开启总开关与正式白名单）；邮件/WhatsApp 多语言 AI 辅助与单封邮件暂停演练仍仅限隔离桩模块（默认关闭）。COM-14 需另行批准。

[产品目标和验收标准](../product/ai-multilingual-communication.md#验收标准)按最终使用场景编写。本页区分生产已装配的正式手工回复路径与隔离桩模块（AI 辅助/模拟回环）。旧版本的任务卡及调查快照可从本文件的 Git 历史查阅。

## 注册与权限

本能力按「生产正式人工回复」与「隔离桩 AI 模块」两条完全独立的装配路径运行：

1. **生产正式路径（`OutreachModule`）**：[外联模块](../../apps/server/src/outreach/outreach.module.ts)直接挂载 [能力查询控制器](../../apps/server/src/communication/communication-capabilities.controller.ts)（`GET /api/communication/capabilities`）与 [人工回信控制器](../../apps/server/src/outreach/manual-reply.controller.ts)（`/api/outreach/replies/:replyId/reply-draft`）。正式人工回复由 `OUTREACH_MANUAL_REPLY_ENABLED`（默认 `false`）与 `OUTREACH_MANUAL_REPLY_FORMAL_WORKSPACES` 双重门控，与隔离名单完全隔离；仅允许活跃空间的活跃管理员使用。确认发送后沿用审批与执行授权走正式 SMTP 投递队列，并执行 F05 持续个人授权与 `mail_sender_binding` 服务主体连续性复核（服务主体停用或版本变化时以 `MANUAL_REPLY_BLOCKED` 停止并取消未用授权，详见 [企业开通与管理权执行](../../deploy/enterprise-execution.md#邮件作业和服务身份连续性)）。工作台 [通信客户端](../../apps/web/src/api/communication.ts) 在所有构建中都会调用 `GET /api/communication/capabilities`（前端路径 `/communication/capabilities`），正式构建只消费 `manualReplyMode === 'formal'` 的人工回复能力，并强制关闭 `mail`、`whatsapp` AI 与隔离暂停。
2. **隔离桩模块（`CommunicationModule.isolated`）**：[工作台隔离模块](../../apps/server/src/communication/communication.module.ts)与引擎的 `CommunicationModule.isolated` 仅由隔离宿主显式装配，挂载 `MailCommunicationController`、`ChatCommunicationController`、`MailPauseController` 以及桩模式能力与人工回复入口；普通生产应用不装配这些 AI 路由。服务端必须同时设置 `NODE_ENV=test` 和 `COMMUNICATION_MODE=stub`；工作台仅在开发构建且显式设置 `VITE_COMMUNICATION_MODE=stub` 时消费桩模式能力。仅改浏览器配置不能取得权限。

| 功能 | 装配路径与空间名单 | 所需身份 |
|---|---|---|
| 正式人工回复（生产） | `OutreachModule`：`OUTREACH_MANUAL_REPLY_ENABLED=true` + `OUTREACH_MANUAL_REPLY_FORMAL_WORKSPACES` | 活跃空间的活跃管理员 |
| 人工回复演练（隔离桩） | `CommunicationModule.isolated`：`OUTREACH_MANUAL_REPLY_WORKSPACES` | 仅管理员 |
| 邮件 AI 辅助（隔离桩） | `CommunicationModule.isolated`：`COMMUNICATION_AI_MAIL_WORKSPACES` | 只读来信按原阅读权限，首封和回复草稿限管理员 |
| 会话 AI 辅助（隔离桩） | `CommunicationModule.isolated`：`COMMUNICATION_AI_WHATSAPP_WORKSPACES` | 当前会话可读的有效成员，重新核对归属及来源 |

名单按空间 UUID 精确匹配，缺省为空。引擎侧 AI 隔离模块另核 `COMMUNICATION_AI_WORKSPACES`。隔离桩模式只注入合成内容、临时密钥和进程内替身，不接入真实邮箱、普通发送队列、正式 Chatwoot、模型供应商或共享数据库。进程内会继续清理已移出名单空间的到期数据；若期间重启，在隔离宿主用 `COMMUNICATION_CLEANUP_WORKSPACES` 保留待清理空间，直至回执和译文清空。这个列表不能开启读取或调用权限。结束演练后销毁临时数据与密钥。

## COM-01 至 04　人工回信

[接口和权限](../../apps/server/src/outreach/manual-reply.controller.ts)在 `/api/outreach/replies/:replyId/reply-draft` 下提供读取、保存、提审、审批决定及明确确认。按[来源核验](../../apps/server/src/outreach/manual-reply-source.service.ts)读取可复核的原始 MIME。核对同一空间、活跃邮箱、唯一地址、原始邮件标识和父引用。归档节选不能代替原件。无可信近端引用、自动回执、清理中、冲突或歧义均停止。已有 `legacy_matched` 要重新核验同一来源。未确认交接只能由地址一致且直接引用父信的来信佐证，不能只凭远端引用改写历史。

[草稿与动作](../../apps/server/src/outreach/manual-reply.store.ts)用两张独立的主库表，按空间隔离并加密。并发编辑按版本比较，审批绑定内容和来源。旧营销流程的来信停发规则保持生效。手工单封营销的豁免不适用于这条路径。

[确认流程](../../apps/server/src/outreach/manual-reply.service.ts)沿用企业审批或一键确认配置。审批本身无交接。只有管理员明确确认，且锁内复查身份、来源、版本和审批通过，才能进入交接：在生产 `OutreachModule` 正式模式下（须启用 `OUTREACH_MANUAL_REPLY_ENABLED` 且命中 `OUTREACH_MANUAL_REPLY_FORMAL_WORKSPACES`），系统签发执行授权并进入正式 SMTP 发送队列，投递前复核原审批人、实际确认人的持续授权以及 F05 `mail_sender_binding` 服务主体版本（服务主体停用或版本变化时记 `MANUAL_REPLY_BLOCKED`、取消作业并撤销未用授权）；在 `CommunicationModule.isolated` 隔离桩模式下，仅占用一次模拟回环交接，不产生普通投递任务或真实归档。准发证明包括同意、禁联、拒绝、退订、硬退信、投诉、制裁、法域、邮箱健康、配额、实验、页脚、空间许可和交接状态，缺证明即拒绝。交接前先记录待核实状态，回执不明不自动重发；明确未交接时允许重新确认，企业流程须重新审批。

## COM-05 至 07　专用身份与合同

[通信客户端](../../apps/server/src/communication/communication-client.ts)签发至多 60 秒的 `saas-communication` 专用令牌。引擎按 JWKS 验签，限 `communication:infer` 和 `POST /api/v1/communication/ai/tasks`。用户、空间和角色来自签名。普通令牌、混合身份、不同用途和通用接口均拒绝。

引擎仓路径 `packages/contracts/src/communication.ts` 是引擎请求与结果校验来源。请求只接受 `contractVersion=1`、`taskVersion="1"`、任务、请求 UUID、首次 UTC 时间和对应输入。24 小时内复用同一请求，未来容差 60 秒。成功返回结果，执行中返回 202。改参、结果到期或交接不明拒绝二次派发。其他用户查相同请求返回 404。输入输出错误、超限或不可用分别返回 422、429 或 503。普通 OpenAPI 与线上固定客户端未切换至隔离合同。

空间并发 2，每位成员每小时 60 次，每空间每 UTC 日 300 次。事务内按空间串行登记，执行时释放锁。回执按身份和请求内容校验，结果加密保留 15 分钟。通用结果缓存禁用。数字仅用于控制隔离测试次数，不能用于实际费用结算。无真实模型路由、收费授权或退役的执行预算依赖。

### 隔离任务输入输出

文字上限按 Unicode 字符计，模型调用另有登记的 token 限额。`Language` 为规范化语言标签，前端显示可理解的语言选项和地区名称。用户显式选择的目标语言以请求为准，界面语言由 GainOS 设置提供。`sourceLanguage` 和 `languageState=single\|mixed\|unknown` 用于自动识别，无法确定回复语言时返回 `needs_language`，等用户选择。输出以纯文本渲染。

| `task` | `input` | `result` |
| --- | --- | --- |
| `communication.mail_localize` | `{targetLanguage, region?, subject?, text, mode: "draft"\|"points", purpose?}`。正文或产品要点非空，总输入文本最多 8,000 字符。要点模式需明确联系目的。 | `{subject, body, questions: string[]}`。主题最多 300 字，正文最多 20,000 字，待核对项最多 5 项。 |
| `communication.mail_analyze` | 翻译 `{mode:"translate", targetLanguage, text, kind:"subject"\|"body"}`，每段最多 4,000 字符。理解 `{mode:"overview", targetLanguage, subject, currentText, coverage:"complete"\|"partial"}`，本次正文最多 8,000 字符。 | 翻译返回 `{translation}`。理解返回 `{summary, intent, evidence, sourceLanguage, languageState}`。摘要最多 600 字符，意向四类 `inquiry\|interested\|declined\|unclear`，依据最多 3 条本次原句。 |
| `communication.mail_reply` | `{currentText, userPoints, subject, targetLanguage?, displayLanguage}`。本次正文最多 8,000 字符，用户要点非空且最多 2,000 字符。 | `{kind:"draft", body, displayBody, checks, language}` 或 `{kind:"needs_language"}`。正文最多 20,000 字符，`checks` 最多 5 条。邮件主题由 GainOS 表单继承，仍可手改。 |
| `communication.whatsapp_translate` | `{targetLanguage, items:[{key,text}]}`，最多 10 段、总长最多 6,000 字符，单段最多 4,000 字符。`key` 为本调用内部顺序编号，业务消息编号留在 GainOS。 | `{items:[{key,status,translation?}]}`，对每个输入编号最多返回一次，`status=translated\|failed`。未返回或格式错误的项记失败，保留校验通过的项。 |
| `communication.whatsapp_suggest` | `{messages:[{direction,text}], userIntent?, targetLanguage?, displayLanguage}`。当前会话近期最多 20 条且总长最多 8,000 字符，`userIntent` 最多 2,000 字符。 | `{kind:"suggestion", reply, displayReply, language}` 或 `{kind:"needs_language"}`，回复与界面语言对照各最多 2,000 字符。 |
| `communication.whatsapp_commitment` | 用户所选的单条可读纯文本，最多 4,000 个字符。 | 无候选，或原文中可逐字核对的承诺及日期线索。 |

## COM-08 至 10　邮件辅助

[控制器](../../apps/server/src/communication/mail-communication.controller.ts)和[处理逻辑](../../apps/server/src/communication/mail-communication.service.ts)负责核验成员、按版本重读原件和限制覆盖范围。翻译以主题、正文分段，理解只用本次正文。缺少本次原句证据的明确意向降级为不明确。首封可在选收件人前起草，采用只回填内容。回复使用管理员要点，保留原主题。覆盖已有输入须确认。

## COM-11 至 13　WhatsApp

[会话服务](../../apps/server/src/channels/chat/chat-communication.service.ts)按当前用户、账号和会话校验消息来源及版本。翻译只取可读入站正文，分页补译，原文始终可查看。建议限近期可读文字。断线时真实发送仍受原流程限制。切换会话、撤权或源变化后不得用旧结果覆盖当前输入。

[专用缓存](../../apps/server/src/channels/chat/chat-translation-cache.ts)在渠道库隔离保存密文，按空间、会话、原文摘要、分段和语言核对，租约 45 秒，译文最长 24 小时。到期不可读，定时清理限在许可空间内。源删除按关联清理。通用日志和首次打开页面均不应产生模型调用。

### 个人提醒候选

只有隔离版同时启用 WhatsApp 辅助与 COMMUNICATION_COMMITMENT_WORKSPACES 时，才可[主动识别承诺](../../apps/web/src/views/channels/inbox-commitment.vue)。引擎和工作台分别核对名单。普通聊天消息只携带来源版本。点击后按工作空间、当前会话、方向和消息身份回读一条授权文本，未确认的日期不推算成截止时间。隔离提取器只覆盖部分中英文表达，不代表真实模型效果。

[两次操作](../../apps/server/src/channels/chat/chat-communication.controller.ts)将生成候选和保存个人提醒分开。候选凭据绑定操作者、角色、空间、会话、原文版本及请求，十分钟内有效。确认时复查来源与权限，事务内按请求串行处理。过期、原文变化、权限失效或同一确认修改内容均拒绝。确认只建立本人的提醒，不写客户承诺、采购项目或发送任务。

### 单封邮件暂停演练

管理员同时满足隔离入口、MAIL_PAUSE_WORKSPACES 和目标授权才可操作。工作台[预览与确认](../../apps/server/src/purchases/purchase-pause.ts)传递明确的作业、版本和操作号。[邮件侧](../../apps/server/src/outreach/isolated-mail-pause.service.ts)只访问由离线宿主建立的临时作业、明确绑定和回执，不读取或修改生产发送队列。缺绑定、项目歧义、私稿、已领取或已交接均不可暂停。

同一作业上的暂停和领取由行锁串行执行。明确确认时储存原因、下次联系时间与时区，在事务成功后按操作号确认结果。状态未确认前禁止显示成功。工作台不提供模拟领取或交接接口。临时库脚本独立于正式迁移，不会随部署创建。

## 验收与试点

COM-00 先记录既有普通流程与默认关闭的基线。复跑使用独立数据库和合成数据，模拟交接与真实传输分开计数。按下表保留失败记录、来源版本和权限条件。列出的真实端点、账单与效果属于后续验收目标。

| 样本 | 输入与观测 |
| --- | --- |
| `F-M1` 核验与正常回环 | 原出站 M0 → 客户入站 M1 → 人工外发 M2 → 客户入站 M3。四封使用不同消息 ID，M2 的父引用指向 M1，M3 引用 M2。覆盖定制邮箱、可核验的 `legacy_matched`、同主题和改主题两次独立测试。观察出站归档和两次客户来信线程 ID 一致。 |
| `F-M2` 拦截与竞态 | 父 ID 缺失、别名代发、重复候选、跨邮箱重用 ID、无权限、无审批、退订、禁联、拒绝、硬退信、投诉逐项计数。普通来信已停自动序列的正向样本里人工发信一次。再在准发前写入各项拦截，观测 SMTP 计数零。 |
| `F-M3` 版本和结果 | 管理员 A/B 同版本保存，只有一个新版本。并发点击、不同幂等键重复确认、授权阶段重启、SMTP 接受后丢响应及 Worker 重启均复核实际交接次数。分别提供明确未交接的重试样本和收到可信后续回信的对账样本。 |
| `F-A1` 模型接口与计费 | 固定同请求、并发、改参、身份不符、期限过期、跨空间、超时、400/429/503、结构不合法和回执清理样本。检查预算原子预留及可信结算、失败已收费情形。日志和常规缓存里查找预埋合成标记，命中数应为零。 |
| `F-A2` 语言与事实 | 首封开发信包含型号 GX-42、数量 240、EUR 12.50 和日期；覆盖英文及德文、缺语言、歧义和无可用收件人。来信用询价、婉拒和礼貌回复，混合语言、HTML、长正文、仅节选及历史引用中有错误价格。回复输入表达「愿意继续讨论，价格和交期待确认」，检查完整译文、事实、意向依据和正式采用。 |
| `F-W1` 翻译与隔离 | A 的一个会话至少三页双向文字，含一条 4,000 字符以上的消息、仅附件、正文暂缺、部分失败及新入站，另一个会话并行打开。两成员或两运行实例同时请求同一当前消息。核对上游批量查询、每个翻译片段一次模型调用和跨空间、跨会话、源删除后零次。 |
| `F-W2` 建议和原发送 | 近期入站连续两问，历史另有矛盾条件，填上用户的补充意图；另测混合语言与既有未发送文本。生成、采用次数与 WhatsApp 发送命令计数分开记录。 |

### COM-14 全量复验与真实签收

正式试点前另行确认名单、数据处理与留存、模型及价格、金额上限、供应商失败和账单不明时的停用方式。发布前还需完成真实适配器、普通应用身份配置、固定合同与客户端、分库迁移和回退演练，经过独立复核。真实邮件往返、同题与改题归档、设备断连与重绑、Chatwoot 版本及身份核对、目标语种人员对商品数字和语气的抽查均单独签收。合成样本通过不授予这些权限。
