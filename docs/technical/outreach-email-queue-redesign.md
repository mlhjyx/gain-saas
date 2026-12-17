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
| 交付证据、禁联和执行时复查 | [草稿证据](../../apps/server/src/followup/draft-evidence.service.ts)和[发送服务](../../apps/server/src/outreach/outreach-send.service.ts) |
| 线索候选与跨页交接 | [档案包](../../apps/web/src/views/leads/T0OutreachPanel.vue)、[预填及有效期](../../apps/web/src/views/leads/draft-handoff.ts)和[邮件列表](../../apps/web/src/views/outreach/index.vue) |
| 可静态检查的约束 | [邮件合同检查](../../scripts/check-outreach-contracts.mjs) |

## 预检与执行

邮件选择接口把去重后的人工单封标记传给预检和执行。[发送服务](../../apps/server/src/outreach/outreach-send.service.ts)区分人工操作与后台领取的任务，锁内复查批准、依据和收件人。[授权消费](../../apps/server/src/outreach/outreach-authorization.consumer.ts)负责授权时效和排期，[发送控制](../../apps/server/src/outreach/outreach-send-controls.ts)负责窗口与额度。测试时分别构造人工单封、多选仅一封通过、后台单任务和明确覆盖窗口，按产品规则逐项核对。

## 验收边界

保存供内部编辑的内容不授予发送许可。重点比对列表、重复请求和写入时的实际权限，尤其是父批次仍为草稿、子邮件已离开草稿态的情况。发送结果未知时先核实已有回执，避免重复触达。

离线回归用计数型传输替身，核对关闭发送、审批未完成、依据失效或禁联时的实际传输次数。页面验收另查两种入口、跨工作空间、过期重开、窄屏和异常反馈。旧数据是否存在不一致状态、并发事务和真实角色交互均需要独立证据。
