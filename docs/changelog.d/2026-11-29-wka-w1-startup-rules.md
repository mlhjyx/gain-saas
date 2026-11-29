---
date: 2026-11-29
title: 工作区启动规则单源后补齐迁移约束与入口指向
---

- 起因：工作区目录与知识架构设计（`global-wka-20261129` W1，WKA-D1 已批准）把 `/global/AGENTS.md` 定为三家共用的唯一启动正文，原 `/global/CLAUDE.md` 中的数据库迁移约束按承接对照表移入两仓 AGENTS。
- 改动：`AGENTS.md` §3 的迁移条款补前向 Additive、`lock_timeout`、`NOT VALID` 与 `SECURITY DEFINER` 的 `search_path` 末尾 `pg_temp`；`docs/README.md` 的工作区入口不再把 `/global/CLAUDE.md` 列为单独的宿主入口，改指 `/global/AGENTS.md` 与 RUNBOOK §0。
- 测试：`pnpm lint:terms`、`pnpm lint:date`、相对链接检查。
- 未做：`docs/status/current.md` 顶部速查、历史外移与 `docs/status/` 中 E2E 证据归位属同一设计的 W3，另行提交。
