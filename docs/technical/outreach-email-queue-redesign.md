# 邮件触达单封创建与双入口整合

> 文档 ID `DOC-TECH-OUTREACH-EMAIL-QUEUE-REDESIGN-001` · ACTIVE

业务范围及 AC 编号见[产品验收标准](../product/outreach-email-queue-redesign.md#5-验收标准ac)。

## 为什么保留批次

用户可以直接建一封邮件。审批、发送授权、投递记录和审计包仍以原批次或草稿为关联依据。把单封邮件另存为一套独立对象，会使历史回执与授权失去对应关系。现有批次接口还供批量外发、重开和人工复核使用。

最容易漏掉的情况是从存量多封批次只选一部分发送。其他成员可能在选择后追加了草稿。应以持锁后重读的成员集合为准，验证未选中的草稿没有被带入本次操作。已有审批或发送历史时，不能靠搬移草稿抹去关联。删除最后一封草稿也要区分新建单封容器和承载历史的批次。

## 实现入口

| 需要核对的行为 | 执行位置 |
|---|---|
| 路由、角色和草稿私有范围 | [控制器](../../apps/server/src/outreach/outreach-emails.controller.ts)和[批次写权](../../apps/server/src/outreach/outreach-batch.service.ts) |
| 列表状态、建稿重放、删空容器、部分勾选 | [邮件服务](../../apps/server/src/outreach/outreach-emails.service.ts) |
| 交付证据、禁联、F05 持续授权与执行复查 | [草稿证据](../../apps/server/src/followup/draft-evidence.service.ts)、[持续授权校验](../../apps/server/src/outreach/outreach-mail-authority.ts)、[发送服务](../../apps/server/src/outreach/outreach-send.service.ts)和[发送 Worker](../../apps/server/src/outreach/outreach-sender.worker.ts) |
| 线索候选与跨页交接 | [档案包](../../apps/web/src/views/leads/T0OutreachPanel.vue)、[预填及有效期](../../apps/web/src/views/leads/draft-handoff.ts)和[邮件列表](../../apps/web/src/views/outreach/index.vue) |
| 可静态检查的约束 | [邮件合同检查](../../scripts/check-outreach-contracts.mjs) |

## 预检与执行

邮件选择接口把去重后的人工单封标记传给预检和执行。[发送服务](../../apps/server/src/outreach/outreach-send.service.ts)区分人工操作与后台领取的任务，锁内复查批准、依据和收件人。[授权消费](../../apps/server/src/outreach/outreach-authorization.consumer.ts)负责授权时效和排期，[发送控制](../../apps/server/src/outreach/outreach-send-controls.ts)负责窗口与额度。测试时分别构造人工单封、多选仅一封通过、后台单任务和明确覆盖窗口，按产品规则逐项核对。

**F05 持续个人授权与服务主体绑定。** `OutreachSendService` 与 [OutreachSenderWorker](../../apps/server/src/outreach/outreach-sender.worker.ts) 在投递前通过 [outreach-mail-authority.ts](../../apps/server/src/outreach/outreach-mail-authority.ts) 复查原审批人（以及人工回复的实际确认人）的账号、任职与企业状态连续性，停权后即使恢复也须重新审批或确认。后台作业首次进入发送时记录服务主体编号及版本绑定（`mail_sender_binding`），重试、租约超时回收与管理员接手均沿用原绑定；准发复查发现服务主体停用或版本变化时，普通邮件作业以 `OUTREACH_REAPPROVAL_REQUIRED` 停止，人工回复先记录 `MANUAL_REPLY_BLOCKED`、取消作业并撤销未用授权（详见 [企业开通与管理权执行](../../deploy/enterprise-execution.md#邮件作业和服务身份连续性)）。

## 删除发件箱前的保护

批次明确选择的邮箱被删除时，数据库会把 `mailboxId` 置空。未选箱的后台作业可能因此选中另一只默认箱。为保留原选择，[邮箱服务](../../apps/server/src/outreach/outreach-mailbox.service.ts)在同一事务中锁定本企业的目标邮箱，再检查以下关联。

- 明确绑定该箱的草稿、待审批、已批准或排队批次，以及标有历史交接待核的批次。
- 交接结果为 `UNCONFIRMED`，或旧发送记录为 `FAILED` 且没有交接结果。除原批次外，还按本企业的实际发件地址或跟进消息关联检查，覆盖未显式选箱的发送。
- 删除该箱会连带清除的人工回复记录及其操作回执。

任一项成立，删除接口返回 409 和 `OUTREACH_MAILBOX_IN_USE`，提示“邮箱未删除，如需停发请先暂停”。原邮箱状态、凭据和队列保持不变。**拒绝删除不会停发**，仍启用的原邮箱可以继续执行有效任务。暂停或退役也不会解除删除保护。已结束且无上述关联的邮箱仍可删除。

该检查不回填历史上已经置空的选箱记录，不改变从未指定邮箱的批次如何选择默认箱，也不改变整企清理流程。

## 普通邮件准发后的发件箱复查

普通邮件在准发提交后、调用 SMTP 前复查一次发件箱。[SMTP 客户端](../../apps/server/src/outreach/outreach-smtp.transport.ts)收到 DATA 354 后，在写出正文前再做同一检查。每次都核对原工作空间、批次选箱、实际发件箱编号、启用状态和发件地址。批次未指定邮箱时，仍核对本次实际选中的默认箱，不临时改用其他邮箱。沙箱沿用测试收件箱。

已暂停、退役、查不到原箱、地址不符或批次选箱改变时，以 `OUTREACH_MAILBOX_CHANGED` 拦截。确认正文尚未写出时记录 `NOT_SENT`，保留原准发和授权使用序号，作业要求重新审批。检查事务在网络写入前结束。正文已提交但结果未知的原单仍须核对回执。邮箱状态检查不证明渠道归属或员工使用权。

## 普通邮件的原跟进来源复查

准发后，发送服务在建立 SMTP 连接前和收到 DATA 354 后、写出正文前，分别用本次准发时的交付、跟进档案和草稿关联[复查原来源](../../apps/server/src/followup/draft-evidence.service.ts)。复查只读本地数据，不重新选择收件人或负责人。原负责人已停权、改派或取消分配导致原来源失效、原关联丢失时，均以 `FOLLOWUP_DELIVERY_NOT_VERIFIED` 停止。原本未分配负责人的有效来源仍按原规则核验。

两次复查都在短事务内完成。正文尚未提交就被拦截时记为 `NOT_SENT`，保留原准发号和已用的授权序号，作业要求重新审批。正文提交后结果不明仍按原号核查。复查判断当前来源是否有效，不增加负责人暂停后恢复的个人授权规则，也无法覆盖最后一次复查结束后才提交的变更。

## 人工回复原单核对

2026-12-28。后台发现已有人工回复发送记录时，只核对这一笔。协议回执必须与原准发、操作人和原始内容相符。SMTP 250 表示邮件服务器已接收，无法证明收件人已收到或已读。不得把查不到回执当成明确未发。

[发信服务](../../apps/server/src/outreach/outreach-send.service.ts)在结算锁内复核最初的回执。若两次读取之间已有相反结算，或原单已结但存在可信的相反回执，核对结果为 `UNCONFIRMED`，后台作业沿用 `OUTREACH_HANDOFF_UNCONFIRMED`。保留原台账、协议证据和已用次数，同号再查仍核对冲突，不自动改判、重发或重复计量。无相反证据的既有终态保持原值。缺少唯一有效回执时，未结原单继续待核。

[员工与邮件回归](../../scripts/regression/employment.test.mjs)同时覆盖先结后查、查单期间结算、正反回执并存、重复查单和无有效凭据的对照。历史操作快照保留原值，不能代替重新查验；实际修正须另核原单和处理权限。

## 验收边界

保存供内部编辑的内容不授予发送许可。档案包「打开邮箱」仅对已确认的推荐线索（`QUALIFIED`、`CONTACTED`、`CONVERTED`）开放，`NEW`、`NEEDS_REVIEW` 等未确认线索禁止打开邮箱建稿（同步[产品 AC-11](../product/outreach-email-queue-redesign.md#5-验收标准ac)）；邮件列表在存在待审批草稿时展示 `pendingApproval` 条件筛选页签。重点比对列表、重复请求和写入时的实际权限，尤其是父批次仍为草稿、子邮件已离开草稿态的情况。发送结果未知时先核实已有回执，避免重复触达。

离线回归用计数型传输替身，核对关闭发送、审批未完成、依据失效或禁联时的实际传输次数。页面验收另查两种入口、跨工作空间、过期重开、窄屏和异常反馈。旧数据是否存在不一致状态、并发事务和真实角色交互均需要独立证据。
