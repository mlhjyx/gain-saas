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

## 小批委托与建档确认

先上线支持可选字段的引擎，再依次执行两步 SaaS 迁移。第一步添加未验证的 v4 并保留 v3，第二步验证成功后退役 v3。两步完成前不得启用小批写入。回退应用时保留 v4，已写入的小批快照无法用 v3 校验。

- [调查档位](../packages/shared/src/discovery-delivery.ts)限定引擎调查数。新任务默认选 20，老请求省略目标时仍按 100 执行。历史 1000 只供读回和原请求重放。技术估算、锁定公司数和研究记录都不产生购买或验收凭据。
- 仅当传入执行模式或委托版本时使用 canonical-v2。沿用原七项身份绑定，追加版本标识、有效目标、续跑 ID、执行模式、委托版本、由续跑推导的 CONTINUATION。缺失可选值编码为 null。员工查询在 PostgreSQL 中独立核对相同摘要。
- 完成共享包与服务构建后，运行 `node --test scripts/regression/step2b-dispatch.test.mjs scripts/regression/employee-task-read.test.mjs scripts/regression/employee-discovery-authority.test.mjs apps/web-next/scripts/step2b-contract.test.mjs`。隔离验收从建档、ICP 规则和历史计划再生成进入确认，检查 409 详情和五档任务在双库中的绑定。
