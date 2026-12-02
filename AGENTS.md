# gain-saas 工程规则

本仓是 GainOS 的 SaaS 应用（`mlhjyx/gain-saas`），负责用户登录与会话、工作空间与成员、租户 Web、Campaign / QGO / SAO / 商机结果、受控外联、平台运营台 `/ops`，以及客户 Temporal 机器令牌与 JWKS 签发。

它通过 BFF 代理和外部事件与获客引擎（`mlhjyx/global-backend`）协作：接口结构固定在 `packages/engine-client`（OpenAPI 合同与生成类型）；实际调用清单维护在 `packages/engine-client/used-operations.json`，与引擎侧 `packages/contracts/consumers/gain-saas.json` 对应固定；`gain-saas-worker` 消费引擎出箱事件写入 `event_inbox` 并派生投影。

## 1. 目录地图

- `apps/web`：租户端与运营台 SPA（Vue 3 + Vben 5 + Ant Design Vue）。
- `apps/server`：NestJS 服务端（租户 BFF、运营域 `/ops`、服务域与 `web` / `worker` 双进程，Prisma 迁移在 `apps/server/prisma/`）。
- `packages/shared`：前后端共用的业务词表、状态映射与三层错误文案。
- `packages/engine-client`：固定引擎 OpenAPI 合同、生成类型 `src/schema.d.ts` 与已用接口清单 `used-operations.json`。
- `packages/ops-pg`：运营域连接引擎数据库的白名单读写与双连接池封装。
- `packages/vben`：引入的第三方 Vben 5 框架，常规业务改动不直接修改。
- `deploy/`：开发库 Compose、systemd 单元样本与引擎对接脚本及说明。
- `docs/`：公开接口说明、前端发布与界面规范、发信域开通清单。

## 2. 开发与检查

开工前先读 `/global/AGENTS.md` 并核对 `origin/main` 基线。开发一律在 `/global/.agy-worktrees/gain-saas/<topic>` 独立工作树进行，不动 `/global/gain-saas` 根 checkout 和其他工作树。

常用本地命令（Node `^22.18.0 || >=24.12.0`，由 `packageManager` 固定 pnpm 11）：

```bash
pnpm install --frozen-lockfile
pnpm --filter @gain-saas/server db:generate
pnpm build
pnpm typecheck
pnpm --filter @gain-saas/engine-client verify:pin
pnpm --filter @gain-saas/engine-client gen:types && git diff --exit-code -- packages/engine-client/src/schema.d.ts
```

- 本仓没有单独的 `lint` 脚本，也不放测试代码；CI 只跑密钥扫描（`gitleaks`）和上面这一组基础检查。
- `packages/engine-client/src/{openapi.json,schema.d.ts}` 只通过 `pnpm gen:engine` 或 `gen:types` 生成，不手改。
- 界面改动在独立工作树用 `pnpm preview:web`（`:5666`）实测受影响的页面、交互与异常状态，详见 [前端发布与回退](docs/engineering/frontend-release-rollback.md)。
- 用 `git archive` 构建发布包时，被 git 忽略的 `apps/web/.env` 和 `apps/web/.env.production` 不会带上，构建前须从根 checkout 复制，详见 [引擎对接](deploy/engine-integration.md)。

## 3. 不能破坏的约束

- **获客链路与发信避让**：建档 → 画像 → 计划 → 寻源 → 资格判断 → 联系人补强 → 人工采纳 → 合格线索必须保持畅通；发信对禁联、退订、退信的避让不得绕过或削弱。
- **租户隔离与行级权限（RLS）**：生产运行时必须使用低权限非属主连接 `APP_DATABASE_URL`；`SECURITY DEFINER` 函数保留 `SET search_path = pg_catalog, public, pg_temp`。
- **数据库迁移**：只做前向兼容变更，设 `lock_timeout`，新增约束先 `NOT VALID` 再单独校验；删表、删列、删角色按高风险变更处理。
- **跨仓合同兼容顺序**：停止调用某个引擎接口时，先在 SaaS 删去调用与 `used-operations.json` 对应项、合并并上线，引擎再更新 `packages/contracts/consumers/gain-saas.json` 并删除路由。
- **界面规范**：登录后业务页面遵循 [界面设计准则](docs/engineering/ui-design-guidelines.md) 与 [界面设计系统](docs/engineering/ui-design-system.md)。
- **公开仓库安全**：密钥、令牌与私密连接串只走环境变量或受管存储，不读取、不打印、不提交。

## 4. 合并与 PR

PR 标题格式、三节正文、高风险独立审查、自动合并与 squash 不删分支规则，统一按 `/global/AGENTS.md` §1 和本仓 [PR 模板](.github/pull_request_template.md) 执行。

## 5. 文档入口

全部仓内文档索引见 [docs/README.md](docs/README.md)。
