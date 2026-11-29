<!-- 标题用 Conventional Commits：feat(scope): 中文业务摘要 / fix / docs / refactor / test / chore -->

## 给产品负责人的说明

<!-- 用业务语言写，不写实现细节；每项一两句。这是作者自述，不是机器检查，也不构成合并授权 -->

- 你会得到什么：
- 明确没有改变什么：
- 风险与回退：
- 建议：合并 / 暂缓 / 需要你决定 —— 理由：

## 概述

<!-- 一句话：这个 PR 做了什么、把哪条能力线推进到哪 -->

## 改动分组

<!-- 按主题分组，每组一句话说清「做了什么 + 为什么」 -->

-

## 文档与阶段回写

- 本次事实基线：`origin/main@<sha>`
- 是否更新状态页 / 文档 / changelog 片段：否（原因：…） / 是（已更新：…）

## 测试 / 验证

<!-- 按本次变更类型保留适用项，删去无关分组，如实附命令与结果并注明未验证项 -->

- 通用：
  - [ ] 密钥扫描无告警，当前 head 的 CI 必需检查全绿
- 纯文档 / 规则（`docs/`、根 Markdown）：
  - [ ] `pnpm lint:terms` 与 `pnpm lint:date`
  - [ ] 已人工核对相对链接、锚点与事实来源
- 后端 / 常规代码（`apps/server/`、`packages/shared/`、`packages/ops-pg/`）：
  - [ ] `pnpm lint:terms`、`pnpm lint:date`
  - [ ] `pnpm --filter @gain-saas/server test` 与 `pnpm build`
- 前端 / 界面改动（`apps/web/`、`packages/vben/`）：
  - [ ] `pnpm lint:terms`、`pnpm lint:date`、`pnpm build`
  - [ ] `pnpm exec playwright test`（并按 `AGENTS.md` §6 完成受影响页面实测与留证）
- 引擎合同变更（`packages/engine-client/`，须独立 PR）：
  - [ ] 确认目标引擎 OpenAPI 源后运行 `pnpm gen:engine`（只生成 `src/openapi.json` 与 `src/schema.d.ts`）
  - [ ] 按 `packages/engine-client/README.md` 单独更新 `engine-contract.lock.json`，并确认 `node packages/engine-client/scripts/verify-pin.mjs` 通过
- 数据库迁移（`apps/server/prisma/`）：
  - [ ] 前向 Additive、设 `lock_timeout`，新约束先 `NOT VALID` 再单独校验

## 指标影响（改动度量口径或数据链路时必填）

<!-- 不涉及时只写一行「不涉及：<一句原因>」，无需逐项填「无」；涉及时说明影响的指标口径、埋点或报表字段 -->

- 不涉及：

## 合规（涉数据源 / 联系人 / 抓取时必填）

<!-- 不涉及时只写一行「不涉及：<一句原因>」；涉及时说明数据分级（公司事实 / 职能邮箱 / 人名联系人）、权限边界与合规控制 -->

- 不涉及：

## 待续 / 已知风险

-
