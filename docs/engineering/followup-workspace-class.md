# 跟进空间分类与历史标注

运营可用运营台会话访问 `GET /api/ops/workspaces/:id/followup-class`。新分类用同一路径的 `PUT` 登记，传 `class`、`expectedVersion` 和 `reasonCode`。分类可选 `live`、`test`、`demo`、`unclassified`；原因代码可选 `verified_business`、`verified_test`、`verified_demo`、`insufficient_evidence`、`correction`。尚无记录的空间返回 `unclassified` 和版本 0。版本冲突或空间已归档时返回 409。每次成功更新登记运营账号、原因和新版本。改名、登录和接受邀请不会触发重新分类。

公开注册由服务端写入默认分类。明显测试标记或保留测试域触发待核，历史 QQ 注册规则只用于固定截点。引擎存量导入默认待核。受控供应可给导入脚本传入一个已核验的空间，指定 `--test <workspace-uuid>` 或 `--demo <workspace-uuid>`。这些参数只对本次新建的空间生效，已有空间由运营接口维护。

旧 v1 外联反馈要求空间当前为 `live`，原事实的标记也来自当前同一版本的 `live`。测试、演示和待核的事实及审计保存在 SaaS。粘贴邮件属人工登记，只有绑定本空间邮箱的 IMAP 输入可归为系统观察。待核空间暂停自动 SMTP。测试和演示空间只允许使用显式启用的 `OUTREACH_SANDBOX_SMTP_PORT`，连接本机 `127.0.0.1` 上的 Mailpit，信封地址固定为 `capture@example.invalid`。该端口应由无转发的隔离收件箱监听。发送总开关、审批、执行授权和禁联等检查仍适用。每封准发先在短事务内复核空间状态和分类版本，再消耗授权。准发提交后进入 SMTP 交接，运营停用和改标可继续处理，已进入交接的邮件可能完成发送。

沙箱退订令牌绑定捕获地址，并永久标为租户内有效。空间升为 `live` 后，这些令牌仍只更新租户内记录。退信只有来源已确认且当前仍是同一版本的 `live` 时才入队及回写。缺来源的旧队列保留待查记录，跳过引擎更新。线索工作台的获客反馈入口继续接受 `rejected`，外联结果走有来源校验的外联回传。

## 一次性标注

冻结截点为北京时间 2026-12-05 04:01:32，规则版本为 `followup-workspace-history-v1`。未命中规则的历史空间和截点后来源待核的空间，保持 `unclassified`，等运营核实。按负责人批准的清单和摘要执行。以下命令均在仓库根运行，数据库凭证由既有受管连接注入。

1. 在能完整读取工作空间及注册审计的连接上执行只读预演。结果只有聚合数、迁移状态、规则版本和清单摘要。

   ```bash
   set -o pipefail
   bash apps/server/scripts/followup/dry-run.sh |
     psql -X -q -A -t -v ON_ERROR_STOP=1
   ```

2. 从受控冻结副本导出私有清单，并将预演摘要与已批准的摘要核对。清单每行依次为 `workspace UUID,class,basis_code`，按 UUID 排序，无列名。SHA-256 的输入是按换行连接的规范化行，末行无额外换行。登记确认后的行数和摘要。真实清单、注册人数据和错误输出留在受控位置。

   ```bash
   umask 077
   bash apps/server/scripts/followup/export-frozen-manifest.sh |
     psql -X -q -v ON_ERROR_STOP=1 > "$A4A_PRIVATE_MANIFEST"
   ```

3. 确认 SaaS Web 和 Worker 均已切到带门控的版本。旧版本仍可回传 v1，混合运行或回退期间应先暂停旧外联回传。确认扩展迁移已经部署，再用迁移属主连接执行冻结清单。脚本校验行数、摘要、空间存在和创建截点，只新增首次分类，重跑保留后续运营修改。已擦除空间跳过。发生冲突时整批回滚。

   ```bash
   psql -X -q -v ON_ERROR_STOP=1 -v VERBOSITY=terse \
     -v expected_sha256="$A4A_APPROVED_SHA256" \
     -v expected_count="$A4A_APPROVED_COUNT" \
     -f apps/server/scripts/followup/apply-frozen-manifest.sql \
     < "$A4A_PRIVATE_MANIFEST"
   ```

4. 核对执行回执中的插入数、已执行数、已擦除数和摘要。再跑一次只读预演核对原规则聚合。空间已改名时以冻结清单为准，并单独说明当前规则查询的差异。任选待核与已分类空间，通过运营接口核对当前值与版本。

作业失败、退订同步和交付回读见[作业排查与交接](worker-operations.md)。
