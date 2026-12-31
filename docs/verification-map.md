# Gain-SaaS 模块验证地图

按改动范围直接查对应入口、确定性检查、隔离验收与常见误判点，无需每次通读整套手册。

| 改动范围 | 仓库确定性检查 | 隔离业务验收入口 | 常见误判 / 必测反例 |
|---|---|---|---|
| 纯文档 / 非治理说明 | `node scripts/check-repository.mjs <BASE_SHA>` | 核对相对链接、小写连字符文件名与内容准确 | 改动 `AGENTS.md` / `docs/engineering/ai-workflow.md` / `hooks.json` 在 CI 中均按 `runtime` 处理 |
| 脚本 / Hook / CI 配置 | `node scripts/agent-check.mjs --mode fast --json` + `node --test scripts/regression/candidate-check.test.mjs` | 实测干净工作树（零回执写入）与语法错误反例 | Stop `fast` 仅查 `git diff --check` 与 `.js/.mjs/.cjs` 语法，**不查 TypeScript/Vue** |
| 主力前端（`apps/web-next/src`） | `pnpm --filter @gainos/web-next typecheck` + `build` | 核对 `SPA_DIST_DIR` 静态产物指向与 `5667` 预览代理到 `4020` 服务端的路由/登录/刷新读回 | 避免只构建未核对 `SPA_DIST_DIR` 或误把旧 `apps/web` 当成当前主力入口 |
| 历史/管理前端（`apps/web/src` 或 `apps/admin-web/src`） | CI 自动收窄至该前端构建与类型检查；本地 `pnpm typecheck` | `node scripts/regression/candidate-e2e.test.mjs --interactive --receipt <路径>` 或 T3 `preview_*` 实机点击+刷新读回 | 修改 `apps/web/src/api/gainos.ts` 高频热点须指定唯一写入人；仅看编译通过不算页面验收 |
| 外发 / 邮箱 / 渠道分发 | `scripts/check-outreach-contracts.mjs` + `scripts/check-publish-contracts.mjs` + 对应 `mailbox-*` / `linkedin-*` / `distribution-*` 回归 | 隔离环境验证草稿零发送、个人回信隔离、退订识别与幂等重放 | 线索/草稿/询盘绝不授予营销许可；真实外发必须走独立人工门 |
| 企业身份 / 员工权限 / 采购交接 | `employee-*` / `purchase-handover` / `employment` 独立 PostgreSQL 18 回归套件 | 跨空间拒读、停权撤销会话、调岗/离职交接读回 | 严禁以固定请求号替代原办理人核验 |
| 管理后台（`admin-*`） | `admin-*` 全套回归 + `pnpm typecheck` | 验证费用精度、未报价/在途口径与跨企业隔离 | 避免前后端双写限额/币种/国家表导致口径漂移 |
| 数据库迁移（主库 / 渠道库） | `node scripts/check-migration-policy.mjs` | 分别核对主库与渠道库目标、旧版兼容与回滚 | 严禁未经授权执行真实库迁移 |
| 跨仓联动（Backend + SaaS） | 双仓分别 `--mode full` + `/global/local-config/agent-guards/candidate-pair.mjs` | 确认双仓真实 commit SHA 配对与上下游消费终态 | 下线后端接口前确认所有 SaaS 调用已移除并上线 |
