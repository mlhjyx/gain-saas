# 前端发布与页面级回退

> 适用：开发预览、托管发布与页面级回退。

## 1. 发布形态

仓库包含两套独立前端与四个服务端进程：
- **工作台与运营前端（`apps/web`）**：租户 SPA 与 `/ops` 运营台由 `apps/web` 构建，运行在 systemd 托管的主站 `gain-saas-web`（`start`）上；Web 静态产物与 server 版本可以单独采用，只更换 server 时要明确哪份 SPA 保留。
- **独立管理后台（`apps/admin-web`）**：统一管理后台前端由 `@gain-saas/admin-web` 独立构建，部署在专域 HTTPS 上并将 `/api/admin/v1` 反向代理至独立后端进程 `start:admin`（`dist/admin-main.js`），与客户进程环境和数据库角色（`gain_saas_admin`）完全隔离（详见[引擎对接](../../deploy/engine-integration.md#统一管理后台试点adm-012026-12-22)）。

实际发布在已批准的窗口切换版本化入口。

### 本机预览与发布包构建

- 从自己的隔离工作树运行 `pnpm dev:web` 做 HMR（端口由 `apps/web/.env*` 的 `VITE_PORT` 决定，默认 `5173`，xin 本机常用 `5667`）。需要本机预览生产构建时，核对端口归属，运行 `pnpm preview:web` 在 `5666` 启动。`vite preview` 默认代理 `/api` 到 `http://127.0.0.1:4020/api`（本机受管 SaaS），使用隔离后端时先核对实际 API 目标与数据范围。现行发布端口留给 systemd。
- PR、CI 和页面验证可并行。已明确需求的修复与常规界面调整在合并前核对受影响的页面、交互、接口联动和异常状态，结果写入 PR 说明；产品方向、新规则和重大方案取舍由产品负责人决定。
- **发布包与工作树 `.env*` 准备**：`apps/web/.env` 和 `apps/web/.env.production` 被 `.gitignore` 忽略，`git archive <sha>` 生成发布目录时不会带上它们，直接构建会缺失 `VITE_GLOB_API_URL`（页面请求 `/auth/session` 会返回 SPA HTML 导致无法登录）。在 xin 构建发布包前，先从根 checkout 复制这两个文件：
  ```bash
  cp -p /global/gain-saas/apps/web/.env /global/gain-saas/apps/web/.env.production <发布目录>/repo/apps/web/
  ```
  Vben 把 API 地址写入 `apps/web/dist/_app-config-*.js`，构建后须确认其中包含 `"VITE_GLOB_API_URL":"/api"`；修改配置后重新构建。dev 和 preview 的样式类生成可能不同，最终以生产构建验收为准。
- 切换上线入口前记录回退制品、服务端/前端版本与迁移兼容性。切换后分别核对主站 `/health/ready`、独立管理端 `/api/admin/v1/health/ready`（若已启用）、目标页面和历史深链，并核对全部 4 个服务端进程（`gain-saas-web`、`start:admin`、`gain-saas-worker`、`gain-saas-channel-worker`）以及 `apps/web`、`apps/admin-web` 的运行版本。只切换 Web 时记录其余进程保留的版本和兼容依据。用未登录会话检查响应为 JSON，并从深链核对入口脚本。静态入口通过后仍需按角色检查业务交互。

## 2. 页面级回退（目标 <10 分钟）

1. 定位问题 PR：`git log --oneline -- apps/web/src/views/<page>`；确认其 squash 提交。
2. 从核验后的主线在独立工作树开 revert 分支：`git revert <squash-sha>`（一个 PR 一个 revert，不夹带其它改动）。
3. 必需检查全绿后合并（涉及登录与权限、资金、数据迁移、CI/门禁/发布、安全的高风险改动，另由一个不同模型独立审查 1 轮）；部署窗口按当前 service 入口采用新制品。若回到已保留的制品版本，先确认其对应 SPA、server 与数据库状态。
4. 验证清单：
   - 目标页面在生产构建预览下恢复旧行为；
   - 被该 PR 触及的深链仍可用（见 §3）；
   - 若 PR 含后端迁移：**前端回退不等于数据回退**，先确认迁移是否 additive（本仓迁移要求 additive；破坏性迁移必须单独评审）。
5. 把 revert SHA、验证输出贴进事故记录。

## 3. 历史深链（redirect ≥2 个发布版本）

`apps/web/src/router/routes/modules/legacy.ts` 维护被删除/合并路由的 redirect（旧 `/onboarding` → `/workspace?setup=1` 定义在 `apps/web/src/router/routes/core.ts`）；调整路由时核对每条 `to` 均命中已定义路径。删除一条 redirect 前先确认它已存在 ≥2 个发布版本。

## 4. 运营台与管理后台衔接（tenant ↔ ops / admin）

- 租户界面只调用 BFF（`/api/...` 同源），权限按 scope 收敛：读 `acquisition:read`、写/复核 `acquisition:review`、运营域 `ops:read/ops:write`；
- 运营动作（渠道治理、数据源健康、整空间注销清理、合作意向跟进与运行诊断）在主站运营台 `/ops` 完成，站内通知走同一 `notifications` 通道（`SanctionsListStale` 等集成事件）；
- 独立管理后台动作（资料配额双人审批、客户目录查因、企业开通与管理权执行）经独立前端 `apps/admin-web` 与后端进程 `start:admin`（`/api/admin/v1`）执行，回退与升级须按[企业开通与管理权执行](../../deploy/enterprise-execution.md)核对兼容版本；
- 新页面接入清单：路由模块 + `packages/shared/src/glossary.ts` 文案。
