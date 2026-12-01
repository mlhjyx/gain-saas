# 前端发布与页面级回退

> 适用：开发预览、托管发布与页面级回退。

## 1. 发布形态

租户 SPA 从 `apps/web` 构建，运行在 systemd 托管的 SaaS 服务上；核对当前发布入口、制品和迁移。Web 静态产物与 server 版本可以单独采用：只更换 server 时要明确哪份 SPA 保留。实际发布在已批准的窗口切换版本化入口。

### 本机预览与验证

- 从自己的隔离工作树用 5667 做 HMR。需要本机预览时，核对端口归属，可用 `pnpm preview:web` 构建到 5666。`vite preview` 默认代理到本机受管 SaaS，使用隔离环境时先核对实际 API 目标与数据范围。现行发布端口留给 systemd。
- PR、CI 和页面验证可并行。已明确需求的修复与常规界面调整在合并前核对受影响的页面、交互、接口联动和异常状态，结果写入 PR 说明；产品方向、新规则和重大方案取舍由产品负责人决定。
- 在需要运行前端的工作树通过已批准的本机配置准备 `apps/web/.env*`。Vben 把 API 地址写入 `dist/_app-config-*.js`；核对 API 前缀并在配置改动后重建。dev 和 preview 的样式类生成可能不同，最终用生产构建验收。
- 切换上线入口前记录回退制品、服务端/前端版本与迁移兼容性。切换后核对 readiness、目标页面和历史深链，分别回读 Web 和 Worker 采用情况。

## 2. 页面级回退（目标 <10 分钟）

1. 定位问题 PR：`git log --oneline -- apps/web/src/views/<page>`；确认其 squash 提交。
2. 从核验后的主线在独立工作树开 revert 分支：`git revert <squash-sha>`（一个 PR 一个 revert，不夹带其它改动）。
3. 必需检查全绿后合并（涉及登录与权限、资金、数据迁移、CI/门禁/发布、安全的高风险改动，另由一个不同模型独立审查 1 轮）；部署窗口按当前 service 入口采用新制品。若回到已保留的制品版本，先确认其对应 SPA、server 与数据库状态。
4. 验证清单：
   - 目标页面在生产构建预览下恢复旧行为；
   - 被该 PR 触及的深链仍可用（见 §3）；
   - 若 PR 含后端迁移：**前端回退不等于数据回退**，先确认迁移是否 additive（本仓迁移要求 additive；破坏性迁移必须单独评审）。
5. 把 revert SHA、验证输出贴进事故记录。

演练要求：每个发布列车的第一个前端 PR 合并后，在 staging（或本地 preview）做一次「revert → 构建 → 冒烟」的空跑并记录耗时；连续两个版本达标后可降为季度演练。

## 3. 历史深链（redirect ≥2 个发布版本）

`apps/web/src/router/routes/modules/legacy.ts` 维护被删除/合并路由的 redirect；调整路由时核对每条 `to` 均命中已定义路径。删除一条 redirect 前先确认它已存在 ≥2 个发布版本。

## 4. 运营台衔接（tenant ↔ ops）

- 租户界面只调用 BFF（`/api/...` 同源），权限按 scope 收敛：读 `acquisition:read`、写/复核 `acquisition:review`、运营域 `ops:read/ops:write`；
- 运营动作（渠道治理、数据源健康与判定复核）在运营台完成，站内通知走同一 `notifications` 通道（`SanctionsListStale` 等集成事件）；
- 新页面接入清单：路由模块 + `glossary.ts` 文案。
