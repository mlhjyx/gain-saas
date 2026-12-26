# SaaS 作业排查与交接

[Worker 入口](../../apps/server/src/worker.ts)和 Web 都载入 AppModule。先分清进程、实例、版本、有效开关和启动时间。[外联定时器](../../apps/server/src/outreach/outreach.module.ts)在模块初始化后按间隔触发，重启会重置等待时间。就绪探针无法证明昨天已对账。默认值见[配置](../../apps/server/src/config/configuration.ts)，不能代替现场开关。

[ScheduledJob](../../apps/server/src/shared/job-observation.ts) 的低频日志用 job 和 attemptedAt 定位一次尝试。started 表示开始，returned 仅表示调用返回，含零工作量、缺服务身份而跳过、内部已处理错误等情况。failed 为外层异常，原因限定为 timeout、aborted 或 exception。同进程同定时器每分钟最多警告一次，previousFailures 表示返回前连续抛错次数，重启归零。高频轮询只在异常和异常后返回时记录这类日志。没有返回时先查在途执行和重启记录，不并发补跑。

对账、指标、熔断三类巡检按空间计数。只有取得本轮空间清单后才有以下数据。

- `succeeded` 分别表示对账无差异、写入至少一条快照、完成评估的空间数。`failing` 是已对账且有差异的空间数。
- `pending` 是本轮未拿到结果的空间数，包含缺服务身份的 `skipped`、空快照和中途抛错后未完成的空间。历史缺口、最早等待时间需另查业务记录。
- `lastBusinessSuccessAt` 记录本进程该定时器最近一次观察到业务成功的时间。任一空间成功就会更新，空跑不更新。退信回写、来信清理、规划巡检分别在 `done`、`expired`、`disposed` 大于零时更新，含义仅限已回写、已清理或已处置。退信的 `skipped` 还包括重试等情况，不能据此推算队列长度。
- `lastFailure` 记录最近一次外层异常、对账差异或退信终结失败的时间与原因，后续正常返回仍保留。成功与失败可在同一轮出现。两个时间都只在该定时器内保留，重启后从未知开始。内部自行处理的错误仍需核查对应日志。

## 值班核对

按授权范围逐空间、逐任务、逐时间窗对照。记录最后尝试、最后有业务凭证的时间、到期未处理数、最早到期时间和最近错误码。缺字段记未知。只交接汇总，不导出收件人、正文、异常原文或凭据。运行负责人排调度与依赖，业务负责人核对缺口后决定是否补办。

| 作业 | 业务凭证与恢复入口 |
| --- | --- |
| reconciliation | 查服务身份的 `audit_log` 中 `outreach.reconciliation.checked`，按 UTC 昨日 target 和空间去重，核对 ok 和 discrepancies。缺日期、执行有差异、零差异分列。默认关闭，启用后默认每 24 小时只查昨天，漏日需按缺失日单独复核。 |
| metrics | 对 `outreach.metrics.snapshot` 和 `outreach_metric_snapshot` 的窗口、指标和口径版本。默认关闭，启用后默认每周采集滚动窗口。缺窗口不能用今天的值补零。 |
| health | 对 `outreach.health.evaluated` 与熔断记录，opened 为零仍可能完成评估。默认关闭，启用后默认每小时评估。三类定时审计都限定 realm 为 service，缺审计先查[服务身份](../../apps/server/src/followup/service-principals.service.ts)与应处理空间，再查作业。 |
| bounce-writeback | 未配置服务凭据不启动。每分钟查一轮，按 `outreach_bounce_writeback` 的 PENDING 数和最早 created_at 核积压，FAILED 单列，DONE 核引擎回执。看 attempts 和受控错误码，先核来源和幂等键。 |
| event-consumer | 按空间和事件查 `event_inbox`，PENDING 和 QUARANTINED 分组查数量与最早 created_at，另查下次重试、错误码与世代。ACK 只证入箱进度。历史空状态未知。由运营在[隔离事件入口](../../apps/server/src/ops/event-quarantine.controller.ts)核实原因及重放记录。 |
| workspace-suppression、outcome-dispatch、sender | 分别核对同步队列到期时间与终止错误、`followup_outbox` 的 acked 回执与 dead 项、发送作业（含普通批次与正式手工回复）与投递事实。正式手工回复由 `OUTREACH_MANUAL_REPLY_ENABLED`（默认关闭）与 `OUTREACH_MANUAL_REPLY_FORMAL_WORKSPACES` 门控；发送前复查 F05 持续个人授权与 `mail_sender_binding` 服务主体版本（服务主体停用或版本变化时，普通邮件以 `OUTREACH_REAPPROVAL_REQUIRED` 停止，人工回复记 `MANUAL_REPLY_BLOCKED` 并取消未用授权，见[企业开通与管理权执行](../../deploy/enterprise-execution.md#邮件作业和服务身份连续性)）。先核未决动作，不能因超时直接重发。平台私有同步队列只走获准的运维入口。 |
| OutreachImapPoller | [IMAP 轮询器](../../apps/server/src/outreach/outreach-imap.poller.ts)随 `OutreachModule` 装配，默认关闭，由 `OUTREACH_IMAP_ENABLED=true` 启用（默认每 30 秒按并发池与租约退避轮询已配置信箱）。核对轮询日志、收件箱游标、回信归档、退信分类及待核收件人记录；手动刷新受冷却间隔保护。 |
| CooperationIntentRetentionWorker | [合作意向留存清理](../../apps/server/src/cooperation/cooperation-retention.worker.ts)仅在 `worker.ts` 装配，默认关闭；显式启用 `COOPERATION_INTENT_RETENTION_ENABLED`（`true`/`on`/`1`/`yes`）后每 24 小时按 `COOPERATION_INTENT_RETENTION_MONTHS`（1–12，默认 12）分批擦除到期官网合作意向（单轮最多 10 批）。核对日志中的擦除条数与单轮上限提示。 |
| discovery-dispatch、planner-recovery、inbox-expiry | 分别核对寻源受理回执与未决租约、逾期规划作业与失败回执、过期未认领邮件是否仍在。检查 Worker 对应入口与内部告警。规划巡检默认间隔 5 分钟，来信清理 15 分钟，单轮返回不能证明全部空间处理完。 |

例如昨天应对账一个空间，定时器返回 `workspaces=1`、`failing=0`，同时看到 `succeeded=0`、`skipped=1`、`pending=1`。这表示缺服务身份，未执行该空间对账，所以应记为缺一日凭证，不能记作对账通过。

## 交付与换人

- 买家列表先查 [BFF 路由](../../apps/server/src/bff/routes.ts)对应的引擎运行结果。采纳后查[事件消费](../../apps/server/src/service/event-consumer.service.ts)、合格线索和[跟进挂接](../../apps/server/src/followup/delivery-projection.ts)。APPLIED 后还要核对挂接键和页面可见性。
- 换人先看[联系人修订](../../apps/server/src/service/qualified-contact-refresh.ts)，核对绑定、未绑定和过期版本，再查[当前草稿依据](../../apps/server/src/followup/draft-evidence.service.ts)。[退订与投诉同步](../../apps/server/src/outreach/outreach-global-suppression.service.ts)沿用 global 旧名，实际写本空间。平台硬退信另算。[沙箱退订](followup-workspace-class.md)保持租户内有效。旧包和历史放行不能替代发送前复查。
- 换版先查[引擎对接](../../deploy/engine-integration.md)、[前端回退](frontend-release-rollback.md)和引擎仓 `docs/backend/recovery-checks.md`。对照实际服务与页面制品，逐项记录未验证部分。

## 从交付到动作回执

- 查同一线索时，按本空间内的交付、画像和产品版本核对建稿来源。业务人员应能辨认本次产品、责任人和缺项。审批人须复核原关联、现有联系点和当前资格。审批接口检查来源绑定和内容摘要，不能据此推定实时资格已复核。发出前仍须重新核对。历史事件缺少新字段时只能凭原建稿记录和现有交付核对，不能把后来查询的证据回填为过去事实。上游计划缺失时保留原因。触达批次只接受已关联交付的草稿，回复中提取的转交地址仅供查看。历史未关联草稿需通过编辑选择已采纳线索及核实的收件人后才能提交。画像更新时保留采纳版本，要求用户确认同一画像当前核实的产品范围，记录本次产品版本和摘要。发送前再次变化须重新核对，不能自动沿用旧确认。
- 邮件主动推广缺少必要依据就待核。英国公司名后缀、普通同意标记和回复主题不能证明本次用途。个人邮箱必须核对引擎中同一联系点。关闭 `OUTREACH_ENGINE_ELIGIBILITY_ENABLED` 会令这类草稿待核。公司职能邮箱按当前交付核对，未绑定交付的地址不能发信。停联、退订或明确投诉优先。
- 按信箱、收件域、空间和 UTC 日期核对准发占位。明确未交接才释放占位。未决发送保留原批次、日期和消息标识，在同空间换批、跨日或换联系人编号均不得重发到同一地址。普通来信不能证明此前的交接结果。无法核实的记录留待核对，禁止靠重发确认。涉及 F05 持续个人授权失效或 `mail_sender_binding` 服务主体变更的停发作业（`OUTREACH_REAPPROVAL_REQUIRED` / `MANUAL_REPLY_BLOCKED`）严禁直接改回待发送，须按[企业开通与管理权执行](../../deploy/enterprise-execution.md#邮件作业和服务身份连续性)核对授权用量与台账后重新审批或确认。
- 号码复制或打开与写入系统分开。已经完成动作但回执失败时，保留本页的原目标并用同一动作 ID 仅补记。账号切换或刷新可能清掉页面记录，先查已有回执。相同 ID 和不同内容的冲突需要核对原动作。复制不能计作对方收到消息。
- 统计商机按工作空间和商机 ID 去重，再单列采纳、商机受理与结果。测试、演示和未分类空间分别汇总。[分类说明](followup-workspace-class.md)写明了学习可用范围。

## 从一个买家查到具体操作

- [引擎核对说明](https://github.com/mlhjyx/global-backend/blob/main/docs/backend/recovery-checks.md)解释寻源完成与评分触发的差异。[买家列表](../../apps/web/src/views/leads/index.vue)未给队列时默认 needs_review，推荐、已拒绝、停联和制裁待核另有过滤。确认空间、角色与当前筛选。
- [消费入口](../../apps/server/src/service/event-consumer.service.ts)会把校验不通过的 LeadQualified、LeadQualifiedContactsRefreshed 或非对象载荷保留为脱敏占位。此类占位不能当原始载荷重放，先核原事件与交付，避免重复创建。
- [退订](../../apps/server/src/outreach/outreach-unsubscribe.service.ts)按原链接的 contact_ref 记本地记录。链接限定本地或工作空间为 test、demo 时只记本地。换人后还要核原邮箱、空间抑制同步、选中联系点及[逐封发送判断](../../apps/server/src/outreach/outreach-send.service.ts)。不能用测试空间的结果推断正式同步状态。
- [采购项目接手](../product/purchase-projects.md)确认买家需求、负责人和下一步。批次里的邮件待核用于确认之前一次 SMTP 交接，二者互不替代。SMTP 250 只表示邮件服务器受理，不能记作客户回复或成交。
- 主站提供页面并不保证渠道已开通。[独立渠道进程](channel-worker.md)有自己的配置、心跳与就绪探针。未开通的空间不显示相应菜单，管理员也一样。线上回退先确认托管方式与运行提交，再按宿主手册操作，保留未决交接。

## 收件人拒联待核

先应用 `20261215010000_reply_deletion_request`，再更新能识别新分类的 Web 和 Worker。迁移仅追加分类枚举值，不改历史记录。发布前核对低权限角色、个人数据加密配置和两进程的版本。

- 已核实发件人的明确退订、禁止联系和移出营销名单请求，立即按原收件人在当前空间永久停发。即使同信还要求删除资料或表示没有兴趣，退订仍优先。投诉和硬退信沿用原流程。未核实发件人、仅主题出现退订或正文疑似拒联但无法判明时，按地址暂停，交管理员核对原件。
- 普通商业拒绝记为 `NEGATIVE`，单独删除资料请求记为 `DELETION_REQUEST`。两者都不写退订、不暂停发送、不取消已批准作业、不停止后续计划。删除请求在回复收件箱标为待人工处理，不执行数据擦除，也不产生禁联待核单。既有退订、待核及其他发送限制继续生效。
- 拒绝某个选项又索价时保留采购请求。外出自动回复不停止跟进。人工回信提及休假时仍检查独立的拒联或询价诉求。

只有明确要求全员、全域停联或直接以整家公司为拒联对象时才追加公司范围。按原草稿公司名称或经核实的企业域匹配。名称采用 NFKC、去首尾空格、连续空白合并、转小写后精确匹配，保留法律后缀，排除占位名。只有原草稿关联的引擎交付快照中 company_ref 的公司编号与交付一致，且官网域等于非公共邮箱域，才生成域名盲索引。缺少官网依据时只用公司名称。完全同名或共用企业域仍可能连带限制。确认前核对域名和现有草稿中涉及的去重联系人数。

待核表 signals 数组中，id 为 personal.suppressed 表示个人退订或投诉已独立生效，驳回公司范围仍保留地址限制。历史 personal.refused 表示本空间已直接停发的个人拒绝，不自动同步引擎。与公司拒联并存时首次驳回仅解除公司范围，个人继续停发，需明确再次裁决。已确认的公司限制可由管理员填写原因后单独解除。company_released_at 只影响公司和域名匹配，不清除个人停联，不恢复已跳过作业，不自动补发。操作人、时间和原因记入本空间审计。

邮箱原件须核对邮箱、UID 和邮件标识。手工导入的待核邮件临时加密保存正文，裁决、删除原件、冻结或擦除时清空正文及摘录。只有摘要或原件不可用时保持待核。发生 409 时先刷新裁决结果，核对同一管理员是否已成功读取原信。日志只记录错误码和汇总，不记录地址或正文。

回退时保留新增的枚举值。已有删除请求写入后，旧 Prisma 客户端可能无法读取该分类。先暂停受影响的收信和发送，确认回退版本能读取新值，再恢复处理。不自动解除已有退订或待核。

### 错时恢复的隔离演练

恢复前先停写，按[恢复核对规程](recovery-hold.md)冻结外发。普通健康检查、进程启动成功和事件游标追平都不能单独作为放行依据。
### 回信冲突与地址待核

收件时只用本地规则。对已核实、已关联原交付的 IMAP 回信，若本人正文在合并断词后才呈现退订意图，或明确退订与本人采购请求冲突，暂停原空间内的该地址，交管理员核对原文。不能据此把其他联系人或整个域名加入禁联。管理员按原有权限确认或解除待核，解除待核不会清除其他独立禁联。明确退订、投诉和硬退信仍按原保护路径处理。休假、资料删除和软退信分别核查。

核对时以原信、待核记录和实际交接为准。同一地址换线索后仍须被拦截，同公司其他地址可独立处理。不要向日志复制回信、地址或身份信息。本流程没有把真实邮件正文交给模型判定，也不接受客户端提交的判定结果。

### 引擎建议的隔离接入

日常 OutreachModule 不装配回信建议。隔离环境可通过 withIsolatedAdvice 传入可信的引擎分类函数与明确期限，仅允许 NODE_ENV=test。隔离库单独安装 [待判表](../../apps/server/scripts/reply-advice/isolated.sql)，不随日常迁移执行。禁止对客户邮箱使用这一入口。

已核实发件人、绑定原交付且尚无明确动作的 IMAP 回复，在原事务记录待判身份和地址索引。正文只在提交后传给隔离分类函数，不存入待判表。任务是 engage.reply_classify。模型无权决定地址、空间、回信、是否解除禁联。返回退订建议后按原信建立单地址待核，管理员在原有入口查看原信并裁决。普通肯定、否定和中性意见只结束对应请求。低置信、自动回复或退信冲突、无法判断、格式错误和服务失败均不自动修改既有结论。

下一次发信前仍有待判时，只顺延该地址。达到注入期限且实际有发送尝试时，转入人工待核。无发送尝试时不会主动生成超时待核。进程在提交后中断时保留待判记录，不重新发送正文。多封回信独立结算。原件或地址证据不完整时不放行，需运维核实。删除原回信时级联清理待判记录。

此流程没有开放生产服务接口。启用前需单独确认适用范围、法域、正文处理、费用和故障处置，完成生产合同与权限审查，并用独立样本验证真实建议质量。

### 临时暂停、休假和资料删除

- 临时暂停联系在原地址建立待核。管理员核查原信中的对象和期限，按既有流程解除。没有到期自动重发。推迟采购、暂停订单或要求暂缓寄样，不应单凭时间词暂停邮箱。
- 休假按 OUT_OF_OFFICE 分类，提示等返岗后再跟进。该分类本身不保证队列自动延迟到返岗日。独立退订、投诉和资料请求仍须分别核实。
- 已核实发件人的资料删除请求会生成工作空间通知，链接到回信页。只有人工处理标记，不自动删除资料或永久禁联。单独资料请求不进入采购来信流程。明确退订和删除要求并存时保留停发和删除通知。通知不含地址和正文。
