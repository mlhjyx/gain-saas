# 销售工作台工作规则

- 项目入口：[GainOS SaaS AI 开发工作流](docs/engineering/ai-workflow.md) · [模块验证地图](docs/verification-map.md)；全局原则、提示词路由、证据分级与四类风险见账号规则与 `/global/AGENTS.md`。
- **反手搓、禁硬编码与开源许可红线**：先查实际消费包 `package.json` 已装依赖（如 `apps/server` 已装 `Zod`、`apps/web-next` 已装 `dayjs`/`vue-i18n`/`Zod`）与 Node 22 原生 API（`Intl.*`）/ PostgreSQL / NestJS / Prisma / Vue 既有组件，再选宽松商用开源库（核实代码+内嵌数据集+权重三层 SPDX，仅限 MIT/Apache-2.0/BSD/ISC/MIT-0/Unlicense/CC0/CC-BY，**严禁新增 AGPL/GPL/LGPL/ODbL/CC-BY-SA/CC-BY-NC/BUSL/ELv2/SSPL 或 `ee/` 专有目录**；注意 `BSL-1.0` 为 Boost 宽松许可，不与 `BUSL` 混淆）。禁止手搓或硬编码国家/语言/币种/时区/节假日、MIME/HTML/CSV 解析、重复免费邮箱/区号/平台限额表（共享限额须单一契约或服务端下发）。涉及解析/重试/时区多语种/模板插值/防 ReDoS 须附最小对抗样本，改动退订/禁联/去重归一化须核对历史存量键双兼容；主力入口或架构边界实质变化时同步更新受影响 `README.md` 与 `docs/`。
- **业务不变量**：纯入站按真实咨询归单；同一客户可有多笔采购；线索、草稿和询盘不授予营销许可；运营身份独立；重试前先核实已发生动作。
- **模型与兼容**：产品代码经 `global-new-api` 运行，开发协作模型与其分离；接口下线前先确认所有 SaaS 调用已移除并上线；主库与渠道库分别核对迁移授权、目标库与旧版兼容。
- **代码定位与验证**：先用 `gainos-index` MCP 或 `/global/gainos-index need|docs|batch` 查主线，独立 worktree 结合 `git diff` 核对未提交改动；改动后按[验证地图](docs/verification-map.md)跑仓库检查并在隔离候选上亲自验证页面/服务/持久化结果（Stop `fast` 不查 TS/Vue，真实外发、发布、迁移与权限变更保留人工门）。
