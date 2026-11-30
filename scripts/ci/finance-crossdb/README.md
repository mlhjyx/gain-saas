# 运营对账跨库回归（PR 6c · A05–A06）

本目录交付 GainOS CI/CD 专项 PR 6c 的跨库回归测试与夹具，覆盖已获批断言 **A05**（未知金额置 `null` 与「待核对」）与 **A06**（确认零成本 `"0"`、正负毛利、固定时间窗与只读守恒）的现行已实现边界。

## 为什么采用独立工作流而非并入 `ci.yml`

1. **常规 PR 零新增分钟、不触碰现有必需检查**：按专项设计 §3.2 与 §5.1，常规 PR 通过离线合同与单仓门禁后新增真栈耗时应为 `0` 分钟；每日双 `main` 巡检（6e）与 `X=必要` 按变更触发（6f）再调用具体场景叶子。若将 Backend 跨仓检出、284 项迁移与浏览器启动塞入 `ci.yml` 的 `build · test · contract`，每次无关 PR 都会额外增加数分钟耗时，并影响现有必需检查路径，还会与并行批次（6b、5b）产生工作流冲突。
2. **省去非必需组件开销**：A05/A06 不需要 Engine Worker、Temporal、MinIO、Redis 或模型网关。本场景仅复用 6a 同款固定摘要 `pgvector/pgvector` 镜像与双库迁移/受限角色模式，省去拉取 Backend 大镜像和编译 MinIO 的约 3 分钟准备成本。
3. **可独立回退**：整套跨库回归收敛在 `.github/workflows/finance-crossdb.yml` 与 `scripts/ci/finance-crossdb/`，不修改产品代码、`ci.yml` 或 `playwright.config.ts`。

## 真实跨库、受限角色与实测链路

每次运行在一次性 `pgvector/pgvector@sha256:ccc6e83d6e35e931dc7c5def2022729d5a6c370318d099181995567ff1fb4d6b` 容器内创建三个显式 `REVOKE CONNECT ... FROM PUBLIC` 的隔离数据库，并以非超级用户连接：

- **SaaS 库（`${prefix}_saas`）**：由非超管属主 `ci_saas_owner` 执行全部 SaaS Prisma 迁移；运行时应用连接固定为受限角色 `gain_saas_app`（`NOSUPERUSER NOBYPASSRLS`，通过 `NODE_ENV=production` 下的 `PrismaService.verifyPrincipal()` 校验，且禁止连接引擎库、禁止删改 `wallet_ledger` 金额列）。
- **Backend 库（`${prefix}_engine`）**：由 `global` 执行固定 Backend 提交的全部 Prisma 迁移（含 `usage_ledger` 与 `outbox_event` 的 `ENABLE + FORCE ROW LEVEL SECURITY`），分别验证三类受限角色（均禁止连接 SaaS 库、均无写权限）：
  1. `ci_ops_cost_reader`（`NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS`，仅授予 `public.usage_ledger` 的 `SELECT`，对 `usage_ledger` 的 `INSERT/UPDATE/DELETE` 及对 `outbox_event` 的 `SELECT` 均报 `42501` 拒绝）：用于验证跨空间成本聚合的正例、零费、正负毛利与部分未知；
  2. `ci_ops_denied_reader`（`NOSUPERUSER NOBYPASSRLS`，无 `usage_ledger` 读权限）：用于验证 A05 受控权限拒绝（`42501`）；
  3. `app_user`（Backend 迁移自带运行时角色，`NOSUPERUSER NOBYPASSRLS`）：用于验证未绑定租户 GUC 时 `FORCE ROW LEVEL SECURITY` 返回 0 行的安全降级行为（置 `null` /「待核对」而非误算零成本）。
- **缺失关系对照库（`${prefix}_engine_empty`）**：由受限角色 `ci_ops_missing_rel_reader` 连接无 `usage_ledger` 表的空库，验证 A05 缺关系（`42P01`）查询失败分支。
- **真实 NestJS HTTPS 回环与真实 Chromium 运营台**：启动编译后的 `apps/server/dist/main.js`（生产模式独立 `SESSION_SECRET` / `OPS_SESSION_SECRET`、`Secure + HttpOnly` 会话 Cookie）与本地合成证书 HTTPS 回环代理，由 Playwright Chromium 真实填写 `/ops?tab=wallet` 登录表单并读取渲染后的 DOM（全程禁止 `page.route` 拦截或 BFF mock，被动网络守卫断言外部请求数为 `0`）。

> **与 PR 6b 共用资产说明**：本场景仅使用最小合成启用态运营账号夹具（并附匿名、租户会话两个最小 `401` 守卫自检，排除鉴权失效导致的假绿）；完整的 A07 四身份矩阵（含登录后停用运营账号）由 PR 6b 交付，后续可在 6e/6f 合并为共用运营身份夹具。

## 固定断言清单

| 编号 | 断言内容 | 核对层 |
| --- | --- | --- |
| `A06-01` | 完整覆盖且确认零费（`cost_usd = 0`）时逐空间及纯零窗口汇总成本为 `"0"`，毛利等于实收，页面显示 `¥0.00` 与 `100%` | SQL + HTTP + Browser |
| `A06-02` | 已知正毛利对照空间（含优先消耗赠点 + 付费抵扣）：毛利 = 实收 − 成本 > 0（`75%`），作为全局正例基线 | SQL + HTTP + Browser |
| `A06-03` | 已知负毛利空间（实收 < 成本）：毛利为负值（`-750000` / `-¥5.40`），毛利率 `-150%` | SQL + HTTP + Browser |
| `A06-04` | 仅引擎侧有已知正成本、无钱包流水的空间：实收 `"0"`，毛利为负成本，毛利率为 `null`（页面显示 `—` 而非「待核对」） | SQL + HTTP + Browser |
| `A06-05` | 完整覆盖窗口汇总正例与固定时间窗 `[from, to)` 左闭右开毫秒边界排除验证 | SQL + HTTP + Browser |
| `A06-06` | 读取前后 `wallet_account` 余额/版本、`wallet_ledger` 行集、`usage_ledger` 行集与 Backend `outbox_event` `DiscoveryRunCompleted` 原文摘要完全相等（只读守恒） | 双库快照 SHA-256 |
| `A05-01` | 无匹配 `usage_ledger` 行：该空间及汇总成本、毛利、毛利率为 `null`，页面显示「待核对」，实收与账本一致 | SQL + HTTP + Browser |
| `A05-02` | `usage_ledger` 单行 `cost_usd IS NULL`：该空间及汇总成本、毛利、毛利率为 `null`，页面显示「待核对」，实收不变 | SQL + HTTP + Browser |
| `A05-03` | 同空间一行有效值 + 一行 `NULL`：聚合拒绝部分求和，成本、毛利、毛利率为 `null`，页面显示「待核对」 | SQL + HTTP + Browser |
| `A05-04` | 仅引擎侧空间（无扣点流水）含未知成本时，单空间查询、仅该空间未知的全量窗口及多未知并存窗口的明细与汇总均置 `null`/「待核对」，且已知对照空间保持精确金额 | SQL + HTTP + Browser |
| `A05-05` | 受控权限拒绝（`ci_ops_denied_reader` `42501`）：`engineCostStatus = 'unavailable'`，全部 6 个钱包空间的逐行与汇总均置 `null`/「待核对」，实收与账本一致 | SQL + HTTP + Browser |
| `A05-06` | 缺关系查询失败（`42P01`）与 Backend 原生 `app_user`（`NOBYPASSRLS`）两分支下，全部 6 个钱包空间的 HTTP 明细、浏览器明细行及汇总均置 `null`/「待核对」 | SQL + HTTP + Browser |

## 边界说明

- 本场景基于 `pgvector/pgvector`（PG16）验证跨库 SQL、角色权限、HTTP 与浏览器渲染，不替代受管 PG18 兼容性验证（PG18 仍标 `UNKNOWN`）；一次性 PG 初始密码经 `0600` 临时 `--env-file`（启动后即删）传入并对失败日志与回执做脱敏。
- 运行时采用 `PLATFORM_AUTHORITY_MODE=internal_db`、`LEGACY_EXECUTION_BUDGET_MODE=bypass`，关闭外联发信与后台事件轮询，外部网络与付费调用均为 `0`。
- `GG-27.1–27.3`（逐次 Run 可见范围、全覆盖证明与迟到费用修订展示）维持登记状态，不在本回归中扩写产品规则。

## 本地运行与回退

```bash
# 1. 纯逻辑断言、守恒核验与 Docker 启动失败脱敏单测
node --test scripts/ci/finance-crossdb/assertions.test.mjs

# 2. 本地完整跨库 + NestJS HTTPS + Chromium 实测（先执行 pnpm build，经全局两槽重型信号量）
/global/deliverables/ci-cd-engineering-reconstruction/cicd-20261130/tools/heavy.sh \
  env ENGINE_CHECKOUT=/global/backend \
  EVIDENCE_DIR=/tmp/pr6c-finance-evidence \
  node scripts/ci/finance-crossdb/harness.mjs
```

回退方式：直接 `git revert` 本 PR 合并提交（移除 `.github/workflows/finance-crossdb.yml` 与 `scripts/ci/finance-crossdb/`），不影响 `ci.yml` 必需检查与产品运行；回退后 A05–A06 退回单仓 `wallet.service.test.ts` / `wallet.pg.test.ts` 局部覆盖，缺失真实 Backend 迁移库 RLS 角色、跨库 HTTP 与真实运营台浏览器的端到端验证。
