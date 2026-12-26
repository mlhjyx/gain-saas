# 跟进空间分类与历史标注

运营可用运营台会话访问 `GET /api/ops/workspaces/:id/followup-class`。新分类用同一路径的 `PUT` 登记，传 `class`、`expectedVersion` 和 `reasonCode`。分类可选 `live`、`test`、`demo`、`unclassified`；原因代码可选 `verified_business`、`verified_test`、`verified_demo`、`insufficient_evidence`、`correction`。尚无记录的空间返回 `unclassified` 和版本 0。版本冲突或空间已归档时返回 409。每次成功更新登记运营账号、原因和新版本。旧成员邀请与接受邀请入口（`POST /api/members/invite`、`POST /api/auth/accept-invite`）已退役并返回 `410 ADMISSION_RETIRED`；改名与登录不会触发重新分类。

`POST /api/auth/register` 现返回 HTTP `202` 受理企业核实申请，不再即时创建工作空间；经管理端执行开通的新企业工作空间初始跟进分类为 `unclassified`，由运营接口按核实结果维护（开通与执行边界见 [企业开通与管理权执行](../../deploy/enterprise-execution.md)）。引擎存量导入默认待核；受控供应可给 `bootstrap:backfill` 导入脚本传入一个已核验的空间，指定 `--test <workspace-uuid>` 或 `--demo <workspace-uuid>`。这些参数只对本次新建的空间生效，已有空间由运营接口维护。

旧 v1 外联反馈要求空间当前为 `live`，原事实的标记也来自当前同一版本的 `live`。测试、演示和待核的事实及审计保存在 SaaS。粘贴邮件属人工登记，只有绑定本空间邮箱的 IMAP 输入可归为系统观察。待核空间暂停自动 SMTP。测试和演示空间只允许使用显式启用的 `OUTREACH_SANDBOX_SMTP_PORT`，连接本机 `127.0.0.1` 上的 Mailpit，信封地址固定为 `capture@example.invalid`。该端口应由无转发的隔离收件箱监听。发送总开关、审批、执行授权和禁联等检查仍适用。每封准发先在短事务内复核空间状态和分类版本，再消耗授权。准发提交后进入 SMTP 交接，运营停用和改标可继续处理，已进入交接的邮件可能完成发送。

沙箱退订令牌绑定捕获地址，并永久标为租户内有效。空间升为 `live` 后，这些令牌仍只更新租户内记录。退信只有来源已确认且当前仍是同一版本的 `live` 时才入队及回写。缺来源的旧队列保留待查记录，跳过引擎更新。线索工作台的获客反馈入口继续接受 `rejected`，外联结果走有来源校验的外联回传。

## 历史说明：2026-12-05 一次性存量标注

北京时间 2026-12-05 04:01:32 截点前的存量空间已按规则版本 `followup-workspace-history-v1` 完成一次性冻结清单回填（对应历史脚本保留在 `apps/server/scripts/followup/` 仅供审计回溯，不再作为日常操作入口）。未命中历史规则或截点后来源待核的空间保持 `unclassified`，日常分类变更统一通过上述 `GET/PUT /api/ops/workspaces/:id/followup-class` 运营接口维护。

作业失败、退订同步和交付回读见[作业排查与交接](worker-operations.md)。
