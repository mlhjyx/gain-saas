# 邮件触达单封创建与双入口整合技术实现方案

> 文档 ID `DOC-TECH-OUTREACH-EMAIL-QUEUE-REDESIGN-001`
>
> 生命周期 `ACTIVE` · 覆盖服务端接口、前端重构、状态兼容与 AC 验证路径
>
> 更新 2026-12-17（北京时间）· 按现码 S-18/S-20/S-32/S-43/S-45/S-160/S-186 同步权限、建稿与交接口径

以 [需求变更文档与验收标准](../product/outreach-email-queue-redesign.md#5-验收标准ac) 为产品依据。本次改造仅涉及 `mlhjyx/gain-saas` 单仓，**零数据库迁移**、**零引擎接口改动**，完全复现既有 `OutreachBatch` / `OutreachDraft` / `OutreachBatchApproval` / `CampaignExecutionAuthorization` / `FollowupTouch` / `OutreachSend` 合规与审计底座。

## 1. 架构设计与零迁移映射

### 1.1 为什么不拆表、不做 DB 迁移

现有合规发信链路的多项强约束都锚定在 `OutreachBatch` + `OutreachDraft` 上：

- `FollowupDraftEvidenceService.verifySend` 通过 `OutreachBatchEvent(DRAFT_ADDED | DRAFT_EDITED)` + `FollowupTouch(draftId)` 核验交付与收件人归属。
- `ContentEvidenceService` 通过 `actionKey = email:<draftId>` 与 `OutreachBatchEvent(DRAFT_ATTACHMENTS_SET)` 核验产品声明与附件。
- `OutreachAuthorizationIssuer` / `OutreachAuthorizationConsumer` 按 `batchId`、`contentHash`、`draftSetHash`、`contactRefsHash` 签发和消费 `ExecutionAuthorization v2`。
- `OutreachSend`、`OutreachSendJob`、`OutreachAuditPackage`、`OutreachReply` 归因与 `HandoffReview` 均按 `batchId + draftId` 关联。

因此，在存储层保持 Prisma Schema 零变更，在应用层引入面向单封邮件的扁平领域服务 **`OutreachEmailsService`**（路由 `/api/outreach/emails`）：

- **新建单封邮件**：在单个工作空间事务内原子创建 1 个单草稿容器 `OutreachBatch`（状态 `DRAFT`，名称仅由公司名或固定前缀 `单封邮件` 与主题派生，≤200 字，**永不落明文收件邮箱**）+ 1 条 `OutreachDraft`（成员建稿 `visibility='private'`，管理员为 `workspace`）+ `BATCH_CREATED`（含可选 `clientRequestId`，幂等键限定同一 `actor`）/ `DRAFT_ADDED` / 可选 `DRAFT_ATTACHMENTS_SET`。S-18：交付来源经 `selectOptionalFollowup` 可选，带交付来源时才经 `FollowupDraftEvidenceService.select` 核验并同事务写 `FollowupTouch` 与 `ContentEvidenceService.bind`；未绑定草稿可保存，但发送与提审恒返 409 `FOLLOWUP_SOURCE_REQUIRED`。若交付核验或证据校验失败，整个事务回滚，不会残留空批次。
- **读取可视化列表**：严格只读（对普通成员与管理员均零数据库写入），按 `(createdAt DESC, id DESC)` 稳定游标分页（默认 100、上限 200），复用 `OutreachBatchService` 的 `decryptDraft`、`attachDraftAttachments` 与 `attachDraftDispatchMeta`，过期未决审批按当前系统时间实时派生展示态；同时返回全空间轻量计数、待审批批次（含逐封预览）与待核回执批次列表。
- **删除单封待发送邮件**：锁定并校验 `DRAFT` 状态后删除 `OutreachDraft`；仅当父批次为本功能创建的单封容器（`BATCH_CREATED.detail.mode ∈ {'single_email', 'detached_single_email'}`）且剩余草稿为 0、无任何 `OutreachSend` / `OutreachBatchApproval` 记录时，才在同一事务内一并删除该空容器；人工创建的历史批次仅追加 `DRAFT_REMOVED` 事件，绝不级联抹除审计记录。
- **存量多草稿 `DRAFT` 批次部分勾选发送/提审**：在单一工作空间事务内锁定 `followupProjection` 与所有受影响原批次（按 `batchId` 排序防死锁），在锁内重读原批次真实成员集合并与勾选集合比对；若存在任何未勾选兄弟草稿（含并发刚追加的草稿），先在同事务内校验无活跃审批（`PENDING` / `APPROVED`）且无历史发送（允许合法重开的历史 `REJECTED` / `EXPIRED` 批次拆分），再将选中的草稿原子拆离到独立的单草稿容器，并仅复制在旧批次锁内确定性解析出的最新有效来源证明与最新附件事件（保留原 `createdAt` 与原 `detail` 结构），最后在**同一事务内**原子完成一键确认冻结与 `ExecutionAuthorization v2` 签发（`issueInTx`），任一步失败整事务回滚。
- **既有批次接口向后兼容**：`/api/outreach/batches/*` 全部保留且语义不变，确保 `/leads` 批量外发、逐封审批/拒绝、重开被拒/过期批次、运营台统计、空间清理与 `HandoffReview` 零破坏。

### 1.2 邮件派生状态与勾选规则

| `displayStatus` | 中文展示（默认模式 / 企业审批模式） | 可编辑/删除 | 可勾选一键发送 | 行内主动作 |
| --- | --- | --- | --- | --- |
| `DRAFT`（已绑定交付） | `待发送` / `草稿` | 是 | 是（企业审批模式下走勾选提交审批） | 编辑、删除 |
| `DRAFT`（未绑定交付：S-18 新建内部草稿或历史草稿） | `待补全来源` | 是 | 否 | 编辑、删除 |
| `PENDING_APPROVAL` | `待审批` | 否 | 否 | （上方审批条裁决） |
| `APPROVED` | `待发送`（已批准） | 否 | 是 | — |
| `DEFERRED`（`OUTREACH_WINDOW_CLOSED`） | `已顺延` | 否 | 是 | 强制发送（二次确认） |
| `DEFERRED`（其他可重试原因，非制裁） | `已顺延` | 否 | 是 | 再次发送 |
| `DEFERRED`（`OUTREACH_SANCTIONS_HOLD`） | `已顺延`（制裁拦截） | 否 | 否 | 无跳过按钮 |
| `FAILED`（`NOT_SENT`） | `发送失败` | 否 | 否（走单行重批重发确认） | 再次发送 |
| `FAILED`（`UNCONFIRMED` / 缺状态） | `发送失败` | 否 | 否 | 待核对回执 |
| `SENT` / `SKIPPED` / `REJECTED` | `已发送` / `已跳过` / `已拒绝` | 否 | 否 | — |

## 2. 服务端接口契约（`apps/server/src/outreach/`）

新增 `outreach-emails.controller.ts` 与 `outreach-emails.service.ts`，注册于 `OutreachModule`。全部接口受类级 `TenantGuard` 保护，**仅 `POST /send` 加 `AdminGuard`**；S-160 起建/改/删/提审向成员开放本人私有草稿，写权由服务层 `OutreachBatchService.assertDraftWritable` 判定（成员仅可写本人私有草稿，管理员不可写他人私有草稿，越权 403）。守卫清单由 `scripts/check-outreach-contracts.mjs` 静态校验。沿用 `{ data } / { error: { code, message } }` 信封。

| 方法与路径 | 权限 | 请求负载 | 行为与门禁顺序 |
| --- | --- | --- | --- |
| `GET /api/outreach/emails` | Tenant | `?limit=1..200&cursor=<base64url>`（可选） | 严格只读（零写入）；按 `(createdAt DESC, id DESC)` 游标分页，返回 `{ items, nextCursor, enterpriseApprovalRequired, counts, pendingApprovalBatches, handoffReviewBatchIds }`。`items` 不泄露原始 `sends` 或原始 SMTP 文本。 |
| `POST /api/outreach/emails` | Tenant（成员建私有草稿） | 与 `POST /batches/:id/drafts` 相同的 `draftBody`（可选 `campaignId`、`experimentId`、`mailboxId`、`clientRequestId`） | 1) 校验输入与附件；2) `selectOptionalFollowup`：带交付来源时调用 `FollowupDraftEvidenceService.select`（核验已采纳交付、有效邮箱与制裁状态），否则保存未绑定草稿；3) 锁内按 `(workspaceId, actor, clientRequestId)` 检查幂等命中：命中返回原草稿且不建重复容器，权限位与列表同口径按 `tenant.role`、写权、是否绑定与批次态计算；他人的 `clientRequestId` 不命中；否则同事务创建单封容器（名称不含明文邮箱）+ 草稿（按角色定 `visibility`）+ 绑定时的 `FollowupTouch` 与 `ContentEvidenceService.bind` + 审计事件；返回单封邮件视图。 |
| `PATCH /api/outreach/emails/:draftId` | Tenant（写权由 `assertDraftWritable`） | 与 `PATCH /batches/:id/drafts/:draftId` 相同的 `draftBody` | 校验 `draftId` 属于当前空间，委托 `OutreachBatchService.updateDraft`：越权 403；仅 `DRAFT` 批次内 `DRAFT` 草稿可改主题、正文与附件；S-20 未提交且零尝试（0 审批、0 发送、0 会话）的草稿可更换收件人/交付并重查，已提交/已发草稿仍冻结（409）。 |
| `DELETE /api/outreach/emails/:draftId` | Tenant（写权由 `assertDraftWritable`） | 无 | 越权 403；校验 `DRAFT` 状态并删除草稿；仅对本功能创建的单封容器且剩余草稿为 0、无 `sends` / `approvals` 时同事务清理空容器，人工批次保留并记录 `DRAFT_REMOVED`。返回 `{ removed: true }`。 |
| `POST /api/outreach/emails/preflight` | Tenant | `{ draftIds: uuid[] (原始上限 200，去重后 1..maxRecipients，默认 50), mailboxId?: uuid }` | 校验全部 `draftIds` 归属当前空间；按工作空间分类（测试空间检查沙盒出口、生产空间按每封实际生效邮箱去重逐一检查，拒绝已入队邮件换箱）与健康熔断校验出口；逐封执行结构资格（来源/回执/回复停发/历史已发/审批有效期）、法域/DNC/拒联/实验 holdout（fail-closed）、对全部所选目标执行实时制裁核验（含待延缓项，服务缺失或异常均 fail-closed）与发送窗口检查。实验 holdout 按 S-32 仅对 `experimentId` 非空的参试批次核查；仅勾选 1 封时按人工单封（`manualSingle=true`，S-51/S-52）豁免发送时段、星期、邮箱日/周上限与同域小时上限，其余门禁不豁免。 |
| `POST /api/outreach/emails/send` | Admin | `{ draftIds: uuid[] (原始上限 200，去重后 1..maxRecipients，默认 50), mailboxId?: uuid, overrideSendWindow?: boolean, overrideDraftIds?: uuid[], deferDraftIds?: uuid[] }` | 门序严格前置，避免失败时误冻结草稿：<br>1) 校验参数：`draftIds` 去重后 1..`maxRecipients`，`deferDraftIds` 与 `overrideDraftIds` 均须为 `draftIds` 的互斥子集；若存在覆盖发送窗口意图，先直写持久化 `audit_log`（写入失败直接 503 中止）；<br>2) 校验 `OUTREACH_SEND_ENABLED` 开关；<br>3) 校验每封草稿存在、状态可发（`DRAFT` / `APPROVED` / 可重试 `DEFERRED`）、已绑定 `FollowupTouch`、无未决交接、无回复停发；若 `OUTREACH_ENTERPRISE_APPROVAL_REQUIRED=true` 且含 `DRAFT` 草稿则立即 409；<br>4) 校验工作空间分类（非 `unclassified`）与全局禁联同步门；<br>5) 执行 `preflightDraftSelection`（逐出口信箱/测试出口、熔断、逐封资格、holdout fail-closed 与全量制裁 fail-closed）；S-44/S-45：制裁疑点或待同步退订的草稿仅隔离该条（保持 `DRAFT`、永不冻结与绕过，结果回报 `SKIPPED`），其余独立通过核验的草稿照常冻结发送；仅当可发集合为空（`actionableIds.length === 0`）时在首次写入前 409/503 拒绝，不冻结任何草稿；仅勾选 1 封（含单行「强制发送」）按 `manualSingle=true` 豁免发送窗口与日/周/同域上限，多封发送（含多封强发）仍受上限拦截；<br>6) 在单一工作空间事务内持批次锁重读成员集合，原子完成条件拆批、一键确认冻结与 `ExecutionAuthorization v2` 签发（`issueInTx`）；<br>7) 逐封调用 `OutreachSendService.sendManually`（仅对 `overrideDraftIds` 命中的草稿传入 `overrideSendWindow: true`，跨单封共享 `OUTREACH_SEND_BATCH_LIMIT` 与按出口累计的半开熔断计数），遇停止码同时处理异常与返回值并为剩余邮件显式返回 `NOT_ATTEMPTED`，响应错误码严格白名单化、剥离原始 SMTP 文本。 |
| `POST /api/outreach/emails/submit` | Tenant（写权由 `assertDraftWritable`） | `{ draftIds: uuid[] (原始上限 200，去重后 1..maxRecipients，默认 50) }` | 企业审批模式与 S-160 成员提审入口：逐封 `assertDraftWritable`（成员仅可提审本人私有草稿），未绑定草稿 409 `FOLLOWUP_SOURCE_REQUIRED`；单事务持锁比对成员集合，原子拆离部分勾选草稿并提交待审。 |

### 2.1 对既有服务的最小复用改造

- `OutreachBatchService`：开放内部复用方法 `expireStaleBatches`、`decryptDraft`、`attachDraftAttachments`、`attachDraftDispatchMeta`、`validateAttachmentsOrThrow`、`selectFollowup`、`requireDraftableBatchTx`（保持原有对外行为 100% 不变），避免重复维护派生状态与解密逻辑。
- `OutreachSendService`：抽取 `preflightDraftSelection(tenant, draftIds, { mailboxId })`，与 `preflightBatch` 共用完全一致的信箱检查、健康熔断检查、DNC/法域/拒联预检、fail-closed 实时制裁核验与发送窗口评估逻辑。

## 3. 前端改造方案（`apps/web/src/`）

### 3.1 入口一与邮件可视化列表（`apps/web/src/views/outreach/index.vue`）

1. **顶栏上移主操作**：
   - 取消「新建批次」按钮与左侧批次侧栏；顶栏主操作按钮改为 **`从线索建稿`**（`type="primary"`，`data-gs="add-lead-draft"`），点击直接打开「添加草稿」弹窗。
2. **可视化邮件列表与批量勾选发送工具栏**：
   - 列表上方提供状态筛选分段条：`全部` / `待发送` / `已顺延` / `已发送` / `异常与跳过`（带等宽数字计数），并支持按公司/邮箱/主题本地快速检索。
   - 若 URL 携带历史 `?batch=<batchId>` 参数，自动显示筛选提示条定位该批邮件并支持一键查看全部。
   - 操作工具栏显示 `已勾选 N 封` 与主执行按钮 **`一键发送已勾选邮件`**（或企业审批模式下对草稿显示 `提交审批`），未勾选或发信通道未开启时禁用并显示清晰提示。
   - 表格使用 Ant Design Vue `Table` 的 `rowSelection`（仅 `canSelectForSend` 的行可勾选），展示列：收件邮箱与公司、国家、邮件主题（点击预览全文，带交付与附件标签）、状态（状态徽章 + 右侧圈 `i` 悬停详情）、更新时间、操作列（`DRAFT` 行提供「编辑」「删除」；顺延窗口受限行提供「强制发送」；可重试行与 `NOT_SENT` 失败行提供「再次发送」；`UNCONFIRMED` 行显示「待核对回执」）。
   - 保留 `HandoffReview`（自动聚合展示任意存在未决交接的批次）、`windowPrompt` 弹窗、`sanctionsPrompt` 弹窗与下方 `T1OperationsPanel`。
   - 列表空状态按设计准则提供 2 条真实起步路径：「从线索建稿」与前往「买家线索（值得跟进）」。

### 3.2 「从线索建稿」仅展示已确认的「值得跟进」线索（CR-03）

- 修改 `apps/web/src/api/gainos.ts` 的 `pagedLeads` 参数类型，支持传入 `status?: string`。
- 在 `apps/web/src/views/outreach/index.vue` 中：
  - 将原 `pickerQueues = ['recommended', 'needs_review']` 改为仅查 `queue: 'recommended'` 下的已确认状态集合 `CONFIRMED_LEAD_STATUSES = ['QUALIFIED', 'CONTACTED', 'CONVERTED']`，按状态分别维护游标分页加载。
  - 增加客户端二次防御过滤 `isConfirmedRecommendedLead(lead)`：强制要求 `lead.queue === 'recommended'` 且 `status ∈ {'QUALIFIED', 'CONTACTED', 'CONVERTED'}`，杜绝任何 `needs_review`、`rejected`、`suppressed`、`sanctions_hold` 或未确认的 `DISCOVERED`/`REVIEW` 线索混入候选列表。
  - **权威队列双条件核验（列表 / 档案包 / 深链统一复用）**：`apps/web/src/views/leads/draft-handoff.ts` 的 `verifyConfirmedRecommendedLead` 按 S-186 优先调用服务端直查 `GET /api/followup/engagements/by-lead/:leadId/verify-handoff`（同时核验真实队列与公司级禁联/制裁），仅在该接口 404 时回退 `GET /api/leads?queue=recommended&status=...` 分页核验，其他错误与分页异常均 fail-closed；以服务端真实 `queue === 'recommended'` 与 `status ∈ {'QUALIFIED', 'CONTACTED', 'CONVERTED'}` 共同判定。未确认线索不进入确认下拉、绝不构造伪造候选行；S-43 对 `NEW` / `NEEDS_REVIEW` 待核线索允许保存未绑定内部草稿（见 3.3）。
- **严格工作空间隔离与精确收件人匹配**：`saveOutreachComposeHandoff` 与 `consumeOutreachComposeHandoff` 两端均强制要求非空 `workspaceId` 且严格相等；交接载荷携带 `{ recipientEmail, contactRef, contactPointId, recipientKind }`，`DeliverySelector.vue` 仅在唯一精确匹配时自动选中收件人，若原目标变更或存在多候选则保留主题正文、清空收件人并显式提示人工确认。

### 3.3 完整档案包「打开邮箱」预填直达（CR-04）

1. **安全预填交接工具（`apps/web/src/views/leads/draft-handoff.ts`）**：
   - 新增 `saveOutreachComposeHandoff(payload)` 与 `consumeOutreachComposeHandoff(token, expected)`：
     - 将 `{ workspaceId, leadId, qualifiedLeadId?, recipientEmail?, contactRef?, contactPointId?, recipientKind?, internalDraft?, subject, body, createdAt }` 写入 `sessionStorage`（键前缀 `gainos:outreach-compose:<token>`，交接时效 `COMPOSE_TTL_MS` = 60 分钟），避免把长正文或收件邮箱放进 URL；缺非空 `workspaceId` 或 `leadId` 时不写入。
     - 消费时强制两端 `workspaceId` 非空且严格相等、`leadId` 相等与有效期，读取即从 `sessionStorage` 删除（一次性消费，失配也删除，防止刷新重复弹出或跨空间串用）；全字段回传，`internalDraft` 仅在存储值为布尔 `true` 时回传，只作提示，接收端仍按 `canDraftOutreach` 独立重验。
     - 写入时同步清理过期残留条目。
2. **档案包改造（`apps/web/src/views/leads/T0OutreachPanel.vue` & `detail.vue`）**：
   - `detail.vue` 将已选中的 `selectedQualification` 通过 `:qualified-lead-id` 传入 `T0OutreachPanel`。
   - `T0OutreachPanel.vue` 将原「本地邮箱 / 用本地邮箱打开」卡片改造为「打开邮箱」：
     - 文案更新（中英双语同步）：标题 `打开邮箱`，按钮 `打开邮箱`，说明「跳转到邮箱触达页面并打开添加草稿弹窗，自动预填邮件主题与正文，保存后进入待发送列表。」
     - 按钮可用性门禁（`canOpenEmailOutreach`，S-43/S-160 后不再要求管理员）：`!interactionBlocked`、队列核验完成、非公布号码模式、`evaluation.channels.mailto.allowed`、当前目标有邮箱，且线索为已确认推荐（`QUALIFIED` / `CONTACTED` / `CONVERTED`、非制裁、非禁联、真实推荐队列）或可写内部草稿（`NEW` / `NEEDS_REVIEW`，非制裁、非禁联）时可点击；`DISCOVERED` / `REVIEW` / `REJECTED` / `SUPPRESSED`、禁联、制裁、法域受限或无有效邮箱时禁用并展示对应原因。内部草稿只保存未绑定草稿，发送与提审仍要求已确认交付。
     - 点击 `openEmailOutreach()`：不再调用 `mailto:`，不再误写 `mailto OPENED` T0 留痕；调用 `saveOutreachComposeHandoff(...)` 存入当前 `subject`、`body`、收件人四元组、`leadId`、`qualifiedLeadId` 与内部草稿标记，随后 `router.push({ path: '/outreach', query: { tab: 'batches', lead, qualifiedLeadId?, compose: token } })`。
3. **`DeliverySelector.vue` 优先预选对应收件邮箱**：
   - 可选 `preferredRecipient?: PreferredRecipientMatch` 属性；在新建模式加载完服务端核验候选 `data.candidates` 后，仅在四元组（email / contactRef / contactPointId / kind）唯一精确匹配时自动选中（严格以服务端 `data.candidates` 为准），失配或多候选时保留主题正文、清空收件人并提示人工确认。
4. **`outreach/index.vue` 自动打开并预填弹窗**：
   - `hydrateLeadFromRoute()` 检测到 `route.query.compose`（或从 `去触达批次` 带 `lead` 跳转）且当前用户具备建稿权限（`canDraftOutreach`，含 S-160 成员）时：
     - 消费 `sessionStorage` 预填负载，重新核验线索：已确认「值得跟进」或 S-43 可写内部草稿时自动打开「添加草稿」弹窗（S-187 实时重验收件人），填充 `leadId`、`qualifiedLeadId`、`preferredRecipient`、`subject`、`body`；其余情况提示「未确认」且不注入伪造下拉行；
     - 通过 `router.replace` 清除 URL 中的一次性 `compose` 参数（保留 `tab: 'batches'`），确保刷新页面不重复弹框。

## 4. 验收测试矩阵（零真实外发）

| 验证维度 | 覆盖 AC | 验证方式与隔离措施 |
| --- | --- | --- |
| 静态门禁 | AC-12 | `pnpm build`、`pnpm typecheck`、`pnpm --filter @gain-saas/engine-client verify:pin`、`gen:types` 零 diff。 |
| 静态契约 | AC-09, AC-12 | `node scripts/check-outreach-contracts.mjs`：邮件路由守卫清单（仅 `/send` 挂 `AdminGuard`）、草稿写方法必经 `assertDraftWritable`、建稿按角色定 `visibility`、幂等键限本人且权限位按角色/绑定计算、发送/提审保留 `FOLLOWUP_SOURCE_REQUIRED`、发送安全默认值、DKIM 私钥文件权限、DNS 检查传 selector、暖场严格判定、交接时效与文档一致、档案包「打开邮箱」零 `mailto:` 与零 T0 留痕。尚未接入 CI。 |
| 服务端编译产物回归（待建） | AC-02, AC-03, AC-04, AC-05, AC-06, AC-12 | 尚无可持续运行入口；规划针对 `apps/server/dist` 编写独立回归脚本（注入计数型 Mock Transport，断言 `transportSendCount === 0`）：覆盖单封创建/编辑/删除与空批清理、已发/已入队拒绝删改、多草稿历史批次部分拆离（未勾选草稿保留 `DRAFT`）、统一预检与 `deferDraftIds` 零外发、制裁命中/上游异常 fail-closed 拦截且不冻结草稿、`OUTREACH_SEND_ENABLED=false` 前置拦截、企业审批模式拒绝跳过审批、成员调 `/send` 403、成员越权改删共享或他人草稿 403、未绑定草稿 `/send` 与 `/submit` 409 `FOLLOWUP_SOURCE_REQUIRED`、单封豁免与多封上限边界。 |
| 无头浏览器真实构建 SPA 交互测试（待建） | AC-01 ~ AC-11 | 启动 `pnpm preview:web` 加载生产构建产物，在 Playwright Chromium 中拦截 API 提供真实结构响应（严禁真实 SMTP 调用）：验证桌面（1440×960）与笔记本（1080×860）布局截图、无控制台报错；端到端走通入口一直接建稿 → 列表出现 → 编辑 → 勾选统一发送（非工作日弹窗、延缓推送、圈 `i` 悬停、强发二次确认、制裁拦截无跳过）→ 删除确认；验证「从线索建稿」下拉框严格只请求并显示已确认的「值得跟进」线索；验证入口二档案包「打开邮箱」不触发 `mailto:`、自动跳转并打开预填主题与正文的「添加草稿」弹窗、保存后进入列表且刷新不复弹；验证 `DISCOVERED` / `REVIEW` / `REJECTED` / `SUPPRESSED`、禁联与制裁禁用态，`NEW` / `NEEDS_REVIEW` 仅可建内部草稿。 |
| 独立高风险代码审查 | 全量安全与合规 | 由不同模型（Codex `gpt-6.2-astra`）独立审查全部 diff，重点核查权限、多草稿拆离事务一致性、制裁/窗口/禁联门禁顺序与前端预填跨空间隔离，修复所有问题并复验。 |
