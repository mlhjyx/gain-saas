# @gain-saas/engine-client

引擎（global/backend）OpenAPI 合同的固定版本与生成类型。

- 引擎 API 基路径：**`{ENGINE_ORIGIN}/api/v1`**（全局前缀 `/api` + URI 版本化，默认 v1）；文档/合同端点（`/api/docs-json`）不在版本化前缀下。
- `pnpm gen`（或根目录 `pnpm gen:engine`）：从运行中的引擎 `GET /api/docs-json` 拉取合同 → `src/openapi.json` → `openapi-typescript` 生成 `src/schema.d.ts`。只在**升级引擎合同**时运行。
- `pnpm -F @gain-saas/engine-client gen:types`：只从仓库内的固定合同重新生成 `src/schema.d.ts`（离线）。
- BFF 禁止手写与引擎平行的字段定义（技术方案 §6）；生成物不得手工编辑。

## 合同固定（pin）与 CI

`src/openapi.json` 是**显式固定**的合同副本，可以落后于引擎 head：

- `engine-contract.lock.json` 记录合同文件的 `specDigest`（SHA-256，分段存储）。CI 运行 `scripts/verify-pin.mjs`，合同字节与锁文件不一致即失败。
- CI 另跑 `gen:types` 并用 `git diff --exit-code -- src/schema.d.ts` 证明生成类型与固定合同一致。
- 运行中的引擎实例只在本机/部署机用 `pnpm gen:engine` 对账，CI 不依赖引擎实例（2026-11-11 前该检查因依赖实例而 `continue-on-error` 长期失效）。

## 升级引擎合同（独立 PR，按高风险变更处理）

1. 确认目标引擎版本（记录镜像 digest 或源码 commit；例如 `local-config/global/runtime.compose.env` 的镜像 digest 与其 `org.opencontainers.image.revision`）。
2. 在部署机对目标引擎运行 `pnpm gen:engine`，得到新的 `src/openapi.json` 与 `schema.d.ts`。
3. 审查 OpenAPI diff 与类型 diff；更新 `engine-contract.lock.json`（`specDigest` 取自新合同，`pinnedFrom` 记录引擎版本与取得日期）。
4. 补/改消费方代码；PR 正文写明引擎版本、兼容结论与回退方式。

## 已用接口清单（手工维护）

[used-operations.json](used-operations.json) 只列 SaaS 实际调用的引擎端点。新增、修改或停止调用时，在同一 PR 更新方法、完整版本化路径及源码入口。合并后，引擎仓用该提交的清单更新 `packages/contracts/consumers/gain-saas.json`，再移除对应引擎路由。

平台撤销、fence-ACK JWKS、渠道试跑和运行已移出清单。渠道注册、状态变更、探针、存量记录和审核仍在用。固定 OpenAPI 和生成类型按独立合同升级流程更新。

客户 Temporal 机器令牌和 JWKS 由 SaaS 提供给引擎侧，现行接线见 [客户 Temporal 机器身份](../../deploy/engine-integration.md#4-客户-temporal-机器身份)。

## 事件合同（已知缺口）

引擎 outbox 事件的 payload 兼容性目前没有机器校验（事件信封有 `schemaVersion`，但 SaaS 消费端只按类型分支）。升级引擎合同时必须人工核对消费端字段。
