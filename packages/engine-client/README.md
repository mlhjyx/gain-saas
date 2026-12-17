# @gain-saas/engine-client

引擎（global/backend）OpenAPI 合同的固定版本与生成类型。

- 引擎 API 基路径：**`{ENGINE_ORIGIN}/api/v1`**（全局前缀 `/api` + URI 版本化，默认 v1）；文档/合同端点（`/api/docs-json`）不在版本化前缀下。
- `pnpm gen`（或根目录 `pnpm gen:engine`）：从运行中的引擎 `GET /api/docs-json` 拉取合同 → `src/openapi.json` → `openapi-typescript` 生成 `src/schema.d.ts`。只在**升级引擎合同**时运行。
- `pnpm -F @gain-saas/engine-client gen:types`：只从仓库内的固定合同重新生成 `src/schema.d.ts`（离线）。
- BFF 禁止手写与引擎平行的字段定义；生成物不得手工编辑。

## 合同固定（pin）与 CI

`src/openapi.json` 是**显式固定**的合同副本，可以落后于引擎 head：

- `engine-contract.lock.json` 记录合同文件的 `specDigest`（SHA-256，分段存储）。CI 运行 `scripts/verify-pin.mjs`，合同字节与锁文件不一致即失败。
- CI 另跑 `gen:types` 并用 `git diff --exit-code -- src/schema.d.ts` 证明生成类型与固定合同一致。
- 运行中的引擎实例只在本机/部署机用 `pnpm gen:engine` 对账，CI 全程离线校验、不依赖引擎实例。

## 升级引擎合同（独立 PR，按高风险变更处理）

1. 确认目标引擎版本（记录镜像 digest 或源码 commit；例如 `local-config/global/runtime.compose.env` 的镜像 digest 与其 `org.opencontainers.image.revision`）。
2. 在部署机对目标引擎运行 `pnpm gen:engine`，得到新的 `src/openapi.json` 与 `schema.d.ts`。
3. 审查 OpenAPI diff 与类型 diff；更新 `engine-contract.lock.json`（`specDigest` 取自新合同，`pinnedFrom` 记录引擎版本与取得日期）。
4. 补/改消费方代码；PR 正文写明引擎版本、兼容结论与回退方式。

## 已用接口清单

[调用清单](used-operations.json) 标记 SaaS 仍依赖的端点。[检查器](scripts/verify-usage.mjs) 在服务端构建后核对固定合同、路由表和可静态识别的直连来源。动态拼接、转发封装和实际部署状态仍需核实。停用时先确认所有 SaaS 调用已移除并上线，再由引擎移除路由并标记 `breaking-api`。

客户 Temporal 机器令牌和 JWKS 由 SaaS 提供给引擎侧，现行接线见 [客户 Temporal 机器身份](../../deploy/engine-integration.md#4-客户-temporal-机器身份)。

## 事件合同

OpenAPI 固定副本不包含 outbox 载荷。升级前在工作台仓根运行 `node scripts/check-service-contracts.mjs --backend <引擎工作树>`，对照恢复事件清单、寻源终态和联系人刷新字段。省略 `--backend` 时仅检查仓内声明。

[入箱和重放预检](../../apps/server/src/service/event-projection-input.ts)接受版本 1，另接受 `LeadQualified` 版本 2，并按类型核对部分字段。预检通过不代表可重放，仍受[重放类型与状态限制](../../apps/server/src/service/event-replay.ts)。升级时逐项人工核对消费字段、可空性、取值语义和旧载荷，例如联系人刷新合同允许布尔值，但引擎和工作台都只接受 `personal_data: true`。分别核对入箱、投影、隔离和 ACK，见[事件链路](../../deploy/engine-integration.md)。

## 通信隔离合同

仅供本地测试应用使用，要求引擎处于 test 和 stub 模式。普通客户端不导入通信路由。工作台服务从 `@gain-saas/engine-client/isolated` 仅导入类型。先构建引擎合同包和 API，在引擎仓库根执行第一行，再从工作台仓库根执行其余命令。临时路径由调用方指定。

```bash
NODE_ENV=test COMMUNICATION_MODE=stub node apps/api/scripts/export-isolated-communication.cjs > "$SNAPSHOT"
node packages/engine-client/scripts/isolated-communication.mjs "$SNAPSHOT"
node packages/engine-client/scripts/verify-pin.mjs
```

核对引擎导出与固定副本，确认仅有一个专用身份的 POST 入口、六种请求及其对应响应。验证命令在本地重新生成类型，核对副本、类型入口和锁文件。普通接口升级仍按上文处理。隔离合同同步不启用真实模型或外发。
