# 引擎对接与部署前置

SaaS 侧代码不依赖本文件即可独立开发；但接入引擎（`global/backend`）时，以下配置不完成，**BFF 业务调用与事件消费都会被引擎 401/403 拒绝**。

> 关键约束：
> - `AUTH_WORKSPACE_CLAIM` 的代码默认是 `workspace_id`，**必须显式设为 `workspace`**，否则 SaaS 签发的 token 会报 `TOKEN_INVALID`。
> - 引擎非测试环境要求 `AUTH_JWKS_URI` 与 `AUTH_ISSUER` 同为 HTTPS，因此本机走回环 TLS 端点 `https://127.0.0.1:18446`（由 `gain-saas-jwks-tls` 终止，证书由引擎已信任的 `growthos-server-ca` 签发）。
> - `outbox_event` 对 `app_user` 启用 RLS，存量回填（`pnpm bootstrap:backfill`）必须使用 owner / `BYPASSRLS` 连接，使用 `OPS_APP_DATABASE_URL` 会静默读到 0 行。

## 现行对接概览

- 用户身份令牌由 SaaS 签发，引擎按 JWKS、issuer、audience 与角色→scope 映射验签。引擎接口合同以 [engine-client](../packages/engine-client/README.md) 为准。
- 客户 Temporal 机器令牌与验签 JWKS 由 SaaS 提供（见第 4 节）。
- 寻源完成与 `LeadQualified` 等外部集成事件从引擎事件出口进入 SaaS 耐久 `event_inbox`，由 `gain-saas-worker` 轮询入箱、派生投影并批量 ACK。
- SaaS 寻源任务向 `POST /api/v1/query-plans/{planId}/execute` 携带 `taskRef`，由引擎派单执行，再通过事件合同回写任务状态与合格线索。
- SaaS `/health/ready` 返回自有数据库和引擎存活探测结果；联调时同时核对引擎 `/api/v1/health/ready` 与 Worker 事件消费状态。

## 0. 一键执行（需要 root）

此脚本配置引擎身份验签参数与回环 JWKS TLS 端点：

```bash
# 1) 演练：只打印将改的键，不写文件、不起服务
sudo python3 /global/gain-saas/deploy/engine-integration-apply.py

# 2) 真正执行：TLS 端点 → 归档 → 合并身份配置 → 重建 api/worker → readiness
sudo python3 /global/gain-saas/deploy/engine-integration-apply.py --apply

# 3) 验证（以 xin 身份，非 root）
node /global/gain-saas/deploy/verify-engine-integration.mjs

# 收尾：env 已写入但容器重建失败时，只重建容器，不重复归档
sudo python3 /global/gain-saas/deploy/engine-integration-apply.py --restart-only

# 回退：仅用于还原旧 AUTH_JWKS_URI 切换归档（回退 AUTH_ROLE_SCOPE_MAP_JSON 请直接还原变更前备份的 backend-runtime.env）
sudo python3 /global/gain-saas/deploy/engine-integration-apply.py --rollback
```

> 重启容器须由 **root** 直接跑 `runtime.sh`（compose 客户端需读取 root `0600` 的 `backend/.secrets/*.env`）。脚本固定 `DOCKER_CONTEXT=default`。

前置：`gain-saas-web` 在 `127.0.0.1:4020` 运行；`gain-saas/.env` 的 `ENGINE_JWT_ISSUER=https://127.0.0.1:18446`；`r4-pki` 的 `growthos-server-ca` 私钥在 `/global/local-config/pki`（root `0700`）。

## 1. JWKS 验签指向 gain-saas（HTTPS 回环端点）

引擎经 `AUTH_JWKS_URI / AUTH_ISSUER / AUTH_AUDIENCE` 验签，env 在 `/global/backend/.secrets/backend-runtime.env`（api 和客户 worker）：

```bash
# /global/backend/.secrets/backend-runtime.env
AUTH_JWKS_URI=https://127.0.0.1:18446/.well-known/jwks.json
AUTH_ISSUER=https://127.0.0.1:18446
AUTH_AUDIENCE=global-backend
AUTH_WORKSPACE_CLAIM=workspace        # 必填：代码默认是 workspace_id
AUTH_ROLES_CLAIM=roles                # 默认即 roles，显式写出便于审计
```

SaaS `.env` 的 `ENGINE_JWT_ISSUER` 必须与 `AUTH_ISSUER` **逐字符一致**。

### TLS 端点

| 件 | 位置 |
| --- | --- |
| 叶子证书/私钥 | `r4-pki` 的 `gain-saas-jwks`（SAN `IP:127.0.0.1,IP:172.20.0.1,DNS:localhost`，`growthos-server-ca` 签发），分发到 `deploy/tls/server.pem|server.key`（同一证书被 `172.20.0.1:18447/18448` mTLS 复用） |
| CA（公开） | `deploy/tls/ca.pem`（`= growthos-server-ca`，供 verify 脚本校验） |
| TLS 终止 | `deploy/systemd/gain-saas-jwks-tls.service`（socat `127.0.0.1:18446` → `127.0.0.1:4020`） |

手工步骤（排障参考）：

```bash
sudo /global/local-config/bin/r4-pki init
sudo /global/local-config/bin/r4-pki install
sudo cp /global/gain-saas/deploy/systemd/gain-saas-jwks-tls.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now gain-saas-jwks-tls
curl -s --cacert /global/gain-saas/deploy/tls/ca.pem https://127.0.0.1:18446/.well-known/jwks.json \
  | python3 -c 'import json,sys; print(sorted(json.load(sys.stdin)["keys"][0]))'
# 期望只含公钥字段：['alg', 'e', 'kid', 'kty', 'n', 'use']
```

证书续期（`r4-pki renew` + `r4-pki install`）后需**同时重启 `gain-saas-jwks-tls` 与 `gain-saas-web`**（后者持 `172.20.0.1:18447/18448` 监听）。

## 2. 角色 → scope 映射（引擎 `AUTH_ROLE_SCOPE_MAP_JSON`）

引擎按令牌角色授予权限，未登记的角色拒绝访问。按获准范围将[角色映射](engine-role-scopes.json)合入目标环境，保留其他服务角色。运营、结果派送和员工客户读取角色须分别批准启用，常规接入脚本不会新增这三项授权。CI 按这份映射核对租户透传路由，实际权限还需核实部署配置。

说明：
- 先升级引擎，再配置只读禁联角色。后台发信只对已认领作业签发 60 秒工作空间令牌，已绑定联系点要求引擎明确返回 bindingVerified。旧镜像不支持时保持拒发。
- `personal-data:read` 仅保留给 `saas-event-consumer` 的原服务用途，包括消费、确认、重放与后台取证。2026-12-15 的员工临时借用例外在本版退出。员工不得用该角色或通用身份读取 `GET /api/v1/leads/{leadId}` 的宽详情。运行中旧实例是否已经退出须另行核实。
- `profile:write:formal` 与 `claims:review:formal` 只授予 `saas-admin`。成员保留读取、上传与提交待审建议所需的 scope。改映射前先保存原 `backend-runtime.env`。先在同一窗口换引擎镜像、执行档案建议迁移并启用新映射，再更新 SaaS 的引擎合同并上线建议入口。旧引擎遇到新 scope 会拒绝启动。
- `contact-discovery:read` 只授予 `saas-admin`，覆盖具名联系人查询、发现、补强、猜测与验证面。
- `compliance:manage` 只授予 `saas-admin`，当前用于联系人发现/补强、制裁人工复核及发信 DNC 写入管理（成员与后台只读 DNC 查询改由 `outreach:dnc:read` 覆盖）。
- `acquisition:export` 只授予 `saas-admin`，当前用于管理员周报（`/api/reports/weekly`）与多通道作战清表（`/api/reports/battle-csv`）。
- `ops:read` / `ops:write` 只授予运营台专用的 `saas-ops`（由服务端在 ops 会话下现铸，workspace claim 用哨兵 UUID `00000000-0000-4000-8000-000000000000`）。[对接脚本](engine-integration-apply.py) 维护管理员、成员、外联只读（`saas-outreach-reader`）、寻源核对与事件消费角色，合并映射时保留已存在的 `saas-ops`。

以下回退说明仅适用于档案建议。涉及员工读取时须先执行第 2.1 节的停用和回退步骤。若还要回退引擎，先撤回依赖新接口的 SaaS 版本，再按工作区 RUNBOOK §2.4 暂停新 run 准入。档案建议迁移 `20261206120000_company_profile_suggestions` 已入库时，直接接回旧镜像会触发 `MIGRATION_REVISION_MISMATCH`。

- 优先用保留已应用迁移、建议表及记录的前向修复，恢复受影响接口的原授权。构建、验证并换到与库内迁移匹配且不再要求新 scope 的引擎镜像后，再移除管理员映射中的两项授权。
- 必须切回迁移前镜像时，按 RUNBOOK 停止引擎 API 和 Worker，校验并恢复本次切换归档的 `global_dev-before-migrate.dump`。核对最新完成迁移及角色授权，用变更前备份还原 `backend-runtime.env` 和 `runtime.compose.env`，再启动并核验旧版本就绪。恢复备份会丢失备份后的写入。本次映射用变更前备份恢复，`engine-integration-apply.py --rollback` 筛选的是旧 JWKS 切换归档。

### 2.1 员工客户读取与旧草稿核验（候选配置，默认关闭）

[角色映射](engine-role-scopes.json)只声明目标配置。新角色 `saas-customer-reader` 仅授予 `customer:scoped:read`，其他角色不得持有此权限。每次读取用原发行方、受众和 JWKS，单独签发 `employee-lead-read+jwt`，只含一个角色，有效期最多 15 秒，无时钟宽限。权限绑定当前任职、会话引用、授权代次、用途、动作、字段、目标和请求摘要。游标与令牌分开签验。不得记录令牌、查询词、人员明文或绑定内容。

| 专用 GET（无请求体，禁止通用透传） | 员工客户 `employee.customer` | 原已分配成员草稿 `legacy.assigned-draft` |
| --- | --- | --- |
| `/api/v1/employee-leads` | `query` 列表与计数，`detail` 单条摘要 | `legacy-handoff` 只核当前线索 |
| `/api/v1/employee-leads/{leadId}/delivery` | `delivery` 单次交付资料 | `company-check` 只核公司渠道 |
| `/api/v1/employee-leads/{leadId}/contacts` | `candidates` 本次获准候选 | `candidates` 或 `verify` 原人、原点复核 |

仅 query 接受查询参数，页长 1–100，搜索词最长 100 字符，`afterLeadId` 和 `orderVersion` 必须成对。SaaS 先核当前会话与责任，引擎在取数前通过独立的 API 客户端证书向 SaaS 内部监听端口发送 `POST /api/internal/v1/employee-lead-authority`。请求仅含 `workspaceId, userId, exp, claim`。HTTP 200 仍须核 `allowed`。允许时核完整标志、请求和主体绑定、动作、用途、字段、范围版本、截止及逐行关系。拒绝、超时、截断或错配均不得沿用旧结果或返回部分计数。引擎核实真实资源与审计，SaaS 在交付前用新事务终检。对象不可见为 404，版本变化为 409，合同错配为 502，无法核实为 503。响应禁止缓存。

详情只在已核实原引用且引擎已确认存在更高的有效刷新时，才能省去落后的那份交付。内部 `meta.staleQualifiedLeadIds` 仅在这种情况下出现，列出被省去的不重复编号。SaaS 逐项验证其与返回交付按原顺序组成全部授权项，不将这些编号透传给员工。错绑、缺证、乱序冲突须拒绝。可见性 404 仅识别 `EMPLOYEE_LEAD_NOT_FOUND`，普通的路由缺失或未支持版本按服务不可用处理。

**准备与核验**

1. 两侧先完成获批的兼容迁移、应用版本和独立身份核验。引擎用 `EMPLOYEE_LEAD_AUTHORITY_` 前缀下的 `ENDPOINT`、`SERVER_NAME`、`CLIENT_CN`、`CA_FILE`、`CERT_FILE`、`KEY_FILE` 指定 HTTPS 固定对端和专用凭据。SaaS 的 `EMPLOYEE_LEAD_API_CLIENT_CN` 只接受该 API 身份，必须与 worker 分开。禁止重定向、自动重试及复用 L2 身份。回查超时取剩余票期与 2 秒的较小值，响应保护上限 4 MiB。
2. SaaS 在启用跟进的前提下，以 `EMPLOYEE_CUSTOMER_READ_ENABLED` 和 `EMPLOYEE_CUSTOMER_WORKSPACES` 同时限制新入口，单独配置 `EMPLOYEE_CUSTOMER_CURSOR_KEY`。旧用途仅限 `EMPLOYEE_ASSIGNED_DRAFT_WORKSPACES` 的合格旧空间。两名单互斥，重叠或未列入均拒绝。名单不替代业务授权，进入企业策略的空间不得降格。详见[企业开通与管理权执行](enterprise-execution.md)。
3. 固定合同升级时，从 SaaS 仓根执行 `node packages/engine-client/scripts/verify-pin.mjs`、构建后的 `node packages/engine-client/scripts/verify-usage.mjs` 和 `node scripts/check-service-contracts.mjs --backend <固定引擎工作树>`。明确指定的引擎必须与固定 OpenAPI 内容一致，逆向回查也要配对。旧版本运行兼容性单独验证，不能用来豁免固定合同错配。

**运行组合与回退**

- 旧 SaaS 配旧引擎只作历史基准。先升级兼容引擎，保留旧 SaaS 的原服务。准备可单独关闭员工借用的兼容 SaaS。全部引擎实例支持新权限后，才可另批配置专用映射。新 SaaS 配旧引擎、混合实例、缺映射或回查不可用时，关闭受影响读取。不得给旧引擎加载未知权限。
- 双新切换前，先逐实例停用旧借用并读回。分别核实员工与旧草稿正例、失权拒绝及正常后台服务。按版本、实例、主体、用途和路由对账，员工借用、宽详情和未分类调用均须为零。缺实例、缺采样或无正例不能证明已退出。生产开放、证书与权限操作均须另批。
- 回退时先关闭新入口，停用旧草稿受限读取并排空在途个人取数。SaaS 退到已关闭借用的兼容版。确认所有实例不再调用新路径，才可按获批方案撤专用映射、回退引擎。保留增量表、撤权、审计及原单回执，继续事件消费、确认、重放、退订与对账。禁止逆迁、恢复宽代理或重发结果未知的原单。

### 2.2 已批准的运行结果和企业资料

仅当目标引擎的五个专用入口、双方认证、签发及回查配置逐一通过时，才可申请开通。先升级兼容原有客户操作的引擎，再按同一版 OpenAPI 固定客户端、角色清单和调用登记。两边的合同及其验证指令见[固定版本说明](../packages/engine-client/README.md)。

- 引擎角色 `saas-resource-reader` 只对应 `resource:scoped:read`。工作空间、账号、在职任职、原登录会话、单项审批、用途、动作、范围版本及请求摘要均要一致。令牌为 `employee-resource-read+jwt`，最长 15 秒，实际以原始会话和授权的最早截止为限。拒绝混合角色和一般成员、原客户读取或工作进程的凭证。
- 内部回查在 `R4_MTLS_PORT` 监听口，路径为 `/api/internal/v1/employee-resource-authority`。核对 `EMPLOYEE_RESOURCE_API_CLIENT_CN` 与引擎客户端证书身份。引擎端使用 `EMPLOYEE_RESOURCE_AUTHORITY_` 下的 `ENDPOINT`、`SERVER_NAME`、`CLIENT_CN`、`CA_FILE`、`CERT_FILE`、`KEY_FILE`。不沿用工作进程及客户读取通道的客户端身份。回查不可用、超限、资料身份不符时停止，不降级到宽读取。
- 合同内的 `/api/v1/employee-resources/{grantId}/` 只提供单次运行摘要、资料元数据、批准原句或引用、原件和指定页图。一次检索的正文不写入 URL。只查询已经批准的证据，禁止模型调用、外部任务和业务写入。原件与页图须在交付前再回查，核实实际长度和摘要。双方处理临时文件时需有足够的可用临时空间，文件在写入数据前即解除目录引用。上传或渲染后缺少当前摘要的文件不提供下载。
- 资料和结果返回后再次核对原决定。没有专用路由的旧引擎返回通用 404 时，员工入口按依赖不可用返回 503。回退先关闭受限入口和签发，排空原请求，保留旧接口的合法服务消费者、原审批与审计。原有服务版本和落地的配置需独立核对。

## 3. 存量工作空间登记回填

需要将引擎 `outbox_event` 中已存在的工作空间补登记到 SaaS `workspace_registry` 时，使用能绕过 RLS 的连接执行：

```bash
cd /global/gain-saas
ENGINE_DATABASE_URL="$(sed -n 's/^DATABASE_URL=//p' /global/backend/packages/db/.env)" pnpm bootstrap:backfill
```

## 4. 客户 Temporal 机器身份

- `POST /api/internal/v1/platform-machine-tokens` 签发 `temporal-customer-client` 和 `temporal-customer-worker` 机器令牌。生产要求经 mTLS 监听口到达并校验客户端证书，令牌 `sub` 取证书 CN。引擎的 `TEMPORAL_MACHINE_*` 配置须与 SaaS 的 `R4_MACHINE_*` 配置逐字符对齐。
- `/.well-known/temporal-runtime-jwks.json` 发布 `temporalRuntime` 签发公钥及已配置的 Temporal 运维验签公钥；用户身份令牌通过 `/.well-known/jwks.json` 验签。
- 换镜像或轮换证书后，用客户身份核对机器令牌签发与两类 JWKS 端点。

## 5. 开启事件消费并验证

1. 在 `gain-saas/.env` 设 `EVENT_CONSUMER_ENABLED=true`，启用并启动 `gain-saas-worker`（单元文件在 `deploy/systemd/gain-saas-worker.service`）：
   ```bash
   sudo cp /global/gain-saas/deploy/systemd/gain-saas-worker.service /etc/systemd/system/
   sudo systemctl daemon-reload && sudo systemctl enable --now gain-saas-worker
   ```
2. 核对身份与就绪：
   - `node /global/gain-saas/deploy/verify-engine-integration.mjs`（确认 JWKS 仅含公钥、四角色调用 200（`saas-event-consumer`、`saas-admin`、`saas-member` 与只读禁联角色 `saas-outreach-reader`）、`saas-member` 拉事件 403 及 `saas-outreach-reader` 写禁联 403）。
   - `curl http://127.0.0.1:4020/health/ready` 确认 `status=ok`、`checks.db.ok=true`、`checks.engine.ok=true`，另核对引擎 `/api/v1/health/ready`。
3. 按[事件合同](../packages/engine-client/README.md#事件合同)核对消费版本和字段。选取一条注册的外部集成事件（如 `DiscoveryRunCompleted`、`LeadQualified`），按事件 ID 核对引擎投递账本、SaaS `event_inbox` 入箱、业务投影及 ACK（`outbox_delivery.acked_at` 非空）。ACK 只确认入箱进度，另查投影状态、隔离原因及业务记录。

### 跟进档案历史回填

SaaS 迁移部署并构建完成后，在获准的换版窗口用部署环境执行以下命令。它使用低权限 `APP_DATABASE_URL`、现有 `saas-event-consumer` 身份和同一档案派生逻辑。命令默认扫描活跃空间，也可通过 `--workspace <UUID>` 限定空间，`--page-size` 接受 1–200。

```bash
pnpm --filter @gain-saas/server followup:backfill-deliveries --page-size 50
```

以存在的 LeadQualified 投影为输入，接受 APPLIED 收据，以及在投影状态列启用前已写入投影的旧收据。命令按空间、UTC 创建时间和 ID 分页，分别统计两种投影来源。重复执行时，已关联交付沿用原关系并补齐较新的联系修订，无需再次请求引擎。

过期的交付可以保留冻结档案。已被明确撤回或归属冲突的未关联交付不补写。命令仅输出聚合数，包含擦除、缺键、无效日期、冲突和失效，以及本轮因实时查验未获确认而新建的冻结关系。发件前仍须使用实时合格包与交付快照重验。

跟进派生和查询需要回退时，在 Web 和 Worker 都设置 `FOLLOWUP_ENGAGEMENTS_ENABLED=false`。旧线索投影与擦除继续运作。恢复时开启开关，再用同一命令补齐差额。

### 跟进邮件关联与回退

建稿可同时提交 `deliveryId` 和 `engagementId`。具名邮箱需要声明 `contactId` 和 `contactPointId`，由服务端核对交付、联系人、联系点和地址。公司邮箱以交付快照和实时合格包的相同邮箱为准，由服务端生成 `companyChannelRef`。使用旧参数建稿时保留原手工流程。

已有档案查询支持 `afterTouch` 和 `afterThread`，分别使用触达和线程页的游标。只列出已经归属该档案的线程和邮件摘要。独立邮箱归属不明时，按[待核保留配置](../apps/server/src/followup/mail-links.service.ts)暂存加密摘录，共享箱归属不明时保留未读。擦除会清除可定位的密文和主体引用，保留带钥收件凭据以拒绝重放。个人级擦除事件已退役。历史待核记录仍按已有擦除标记限制读取，不能由此推断新记录会自动进入擦除冻结。解绑邮箱删除凭据，历史线程、原邮箱命名空间和擦除凭据继续保留。

需要逻辑回退时，在 Web 和 Worker 设置 `FOLLOWUP_MESSAGE_LINKS_ENABLED=false`，暂停新关联和 IMAP 取件。已有关联草稿暂停发送，旧手工流程和数据擦除继续。保留迁移及收件凭据以便复查与恢复。

### 外联后台服务身份

迁移后，活跃空间为每个白名单作业预置独立 UUID。新空间首次启用作业时由受限函数创建。服务主体没有用户、成员、会话或用户角色。IMAP 回信、停发、系统商机结果及服务审计一起提交，结果意图用 `outcome_pending` 保留，供后续出箱转换。

引擎结果 v2 的 `outreach:outcome:write` 仅对应出箱派送角色 `saas-outcome-writer`。A2 只记录本地意图。投递回写继续使用已有 `x-service-token`。公共退订先在本空间停联。需要同步的记录用服务凭据调用 `/api/v1/outreach/dnc/workspace/suppress-service`。旧名称 global 沿用至今，平台级硬退信另行处理。测试、演示及缺少可同步地址的处置见[后台作业](../docs/engineering/worker-operations.md)。失败记录由独立的全局非登录服务主体重放，联系擦除或空间清理后仍保留，收到引擎确认后清除地址，已确认空间不存在时删除记录，终态失败时移除密文。发送前按[积压记录的地址归属](../apps/server/src/outreach/outreach-send.service.ts)复查。可定位时只阻止命中的真实外发，无法可靠定位时暂停空间内的真实外发。平台汇总仅供排查，test/demo 的隔离传输不受影响。引擎只读 DNC 查询由 `saas-member` 与后台 60 秒单角色 `saas-outreach-reader` 通过 `outreach:dnc:read` 完成，无需 `compliance:manage`；写禁联、撤回及审批等管理员操作仍走既有鉴权和审批。

回退前暂停 IMAP、发送 Worker 和 live 真实发信，保留已提交的回信、未读投递、服务主体及待同步队列。人工登记仍可通过原入口。恢复具备工作空间退订检查的版本并确认队列清空后，再启用真实发信。

## 6. SaaS 发布包构建与单元说明

- **构建发布包前复制前端环境变量**：用 `git archive <sha>` 构建发布目录（如 `/global/releases/gain-saas-<sha7>-<日期>/`）时，被 `.gitignore` 忽略的 `apps/web/.env` 与 `apps/web/.env.production` 不会打进归档，直接构建可能缺失 `VITE_GLOB_API_URL`。客户端设有 `/api` 回退，仍需核对实际请求地址和响应。构建前必须从根 checkout 复制这两个文件：
  ```bash
  cp -p /global/gain-saas/apps/web/.env /global/gain-saas/apps/web/.env.production <发布目录>/repo/apps/web/
  ```
  构建完成后核对 `apps/web/dist/_app-config-*.js` 包含 `"VITE_GLOB_API_URL":"/api"`。切换时核对进程工作目录和 SPA_DIST_DIR 解析到同一发布包，再比对公网首页及入口脚本摘要，确认浏览器访问 `/api/auth/session` 得到 JSON。
- **systemd 单元与运行进程说明**：现行托管服务为 `gain-saas-web`、`gain-saas-worker`、`gain-saas-channel-worker` 与 `gain-saas-jwks-tls`（样本见 `deploy/systemd/`），另可按需独立运行统一管理后台进程 `start:admin`（`dist/admin-main.js`，见下文 ADM-01）；SaaS 数据库已并入 `global-postgres:5432`（详见工作区 RUNBOOK §13）。
- **实时推送撤权**：当前由一个 `gain-saas-web` 进程持有浏览器 SSE 连接，独立的 worker 写入数据库，Web 轮询读取业务事件。Web 在撤权事务提交后立即关闭本进程的受影响连接，并每约 30 秒按活动工作空间批量检查成员和会话。若扩成多 Web 实例，其他实例由数据库复核发现撤权。要在多实例下保持立即断开，需要在扩容前增加跨实例撤权通知。


## 战役规划回执超时

先部署迁移和支持定向通知的新版本 Web、worker，再在 worker 设置 `CAMPAIGN_PLAN_RECOVERY_ENABLED=true`。旧 Web 会将新类型的通知视为空间共读，所有旧 Web 退出后才能开启巡检。

worker 独立于引擎事件拉取，每 5 分钟扫描一次。以数据库记录的作业最近一次可信写入为起点，默认 75 分钟。`CAMPAIGN_PLAN_RECOVERY_TIMEOUT_MINUTES` 接受 1 到 10080 的整数，非法配置告警并使用默认值。待投影的失败事件最多获得一个扫描周期补投影，仍无终态时关联该回执后转人工。

达到阈值的活跃作业转为 `NEEDS_HUMAN / PLANNER_CALLBACK_OVERDUE` 并释放活跃名额。处置、定向通知与审计同时提交。作业发起人和战役创建人按此顺序承担责任，且必须仍是有效的空间成员。两人都无法接手时，作业进入运营台空间治理的处置队列，并通知仍有效的空间管理员。管理员也可用通知链接打开指定作业。迟到成功只保存摘要并以 409 回复引擎。引擎因这个 409 回写的拒绝码归并为同一次成功回执，首次归并留一条审计。真实迟到失败的回调与事件仍可登记，作业继续等待人工核对。

暂停新处置时将 `CAMPAIGN_PLAN_RECOVERY_ENABLED` 设为 `false`。已提交的处置及定向通知继续由新版 Web 读取，迟到回执继续由新版 Web 和 worker 保护。

## 寻源原请求核对

1. 先部署兼容的 `task_run` 和 `dispatch_review` 迁移。旧行的 `dispatch_state` 为空。
2. 部署支持原请求快照的 Web 和 worker。引擎须支持 v4 的 execution-attempts GET，验签配置为角色 `saas-discovery-reconciler` 独占 `acquisition:admission:read`。该 GET 的令牌只含本次空间和这个角色，签发后 60 秒过期。
3. 所有实例换完后开启 `DISCOVERY_DISPATCH_VERIFY_ENABLED=true`。默认关闭。回退先关闭新发单格式和原单续发，保留新版状态页、事件消费者和只读核对 worker，直到待核单处置完成。

租户按 `GET /api/tasks/{taskId}/runs/{taskRunId}` 查看原单。收到 202 时保留已有意图键。缺键请求会回读同一用户、任务、计划与参数的原记录。要再次执行已终结的请求，调用方须主动生成新键。

超过 15 分钟仍未确认时，运营通过 `GET /api/ops/workspaces/{workspaceId}/dispatch-reviews` 查看待办。对指定记录的 `/{taskRunId}/actions` 提交 `action` 和当前 `expectedVersion`。认领用 `claim`。手动核对用 `recheck`，只唤醒 GET。连续读主库未见绑定后，认领人核实原主体、任务和计划、v4 唯一键仍受保留，且没有清理或删除，才能提交 `authorize-resume`，并将 `originalBindingVerified`、`v4KeyRetained`、`noDeletionOrPurge` 置为 true。原用户在状态页显式继续，租户端点用操作键和版本只允许一次续发。迟到的受理回执会关闭处置记录。

通用 execute 路由每次响应记一条 `discovery.generic_execute` 计数，按日期、调用方角色和状态码汇总。退役观察从发布后起算，连续七天为零后再评估切换。


运营台在“工作空间 → 治理 → 寻源待核处置”列出原单。进入 REVIEW 满 `DISCOVERY_DISPATCH_ABANDON_HOURS` 小时（默认 24）后，运营可填写理由，确认“放弃待核并解锁”。原用户已离开空间时可立即执行。操作保留原单及只读核对，关闭待办并释放计划。审计记录原键、有效键、冻结摘要、操作人、时间、理由及已接受的重复运行风险。新旧两笔请求都有可能被引擎受理。迟到受理绑定原单，租户任务历史和运营台放弃记录可查。

## 隔离事件重放

1. 先部署 `event_inbox` 代次、隔离时间、载荷格式和 `event_replay_operation` 两段迁移。旧行代次为 0，隔离时间未知，载荷格式为空。新版 worker 入箱时，载荷满足数据库格式约束才写格式 1；入箱即隔离且载荷不是对象的，只存 `{redacted, reason}` 占位。旧版 worker 入箱仍写空格式，两者可以混跑。
2. 换完全部 Web 和 worker。新版 worker 抢行和回写都比对工作空间、事件、代次、尝试次数和 PENDING，旧版 worker 不认识代次，不能和已排队的新一代混跑。
3. 所有实例换完后，在 Web 开启 `EVENT_QUARANTINE_REPLAY_ENABLED=true`。默认关闭。关闭时运营台仍可查看隔离事件和重放记录，只拒绝新的重放申请。

运营台在“工作空间 → 治理 → 隔离事件与重放”查看本空间的隔离事件，接口前缀为 `/api/ops/workspaces/{workspaceId}/event-quarantine`。列表、详情和重放记录只返回脱敏诊断，每次查询在同一事务写审计，审计写不进去就不返回数据。首批只开放 `DiscoveryRunCompleted`、`CandidateBatchCompleted`、`LeadQualified`，其他类型直接返回 409 `TYPE_NOT_ENABLED`，不写回执。以下情况申请会被拒绝并留下回执：`projection_status` 为空的历史行、只剩脱敏占位、无法还原发生时间、当前解析规则仍不接受；工作空间有整空间清理回执或未消费的清理审批（`WORKSPACE_PURGE_PENDING`），或不是 ACTIVE、登记表未启用（`WORKSPACE_INACTIVE`）。

重放前与 worker 执行重放时均在空间锁内检查工作空间状态与整空间清理状态：工作空间已进入清理或非活跃时拒绝重放，载荷已为历史脱敏占位（`redacted: true`）的事件同样拒绝重放。个人级 `DeletionCompleted` 事件已退役，不再由引擎派发或触发 SaaS 级联擦除。

重放申请带操作键、`expectedGeneration`、原因、工单号和修复版本（目前只有 `passthrough-v1`，原样重读并按当前解析规则复验）。同键同参返回原回执，同键异参或代次已变化返回 409。已投影成功的事件再申请只返回已有结果。重放只在本地把事件置为新一代 PENDING，由现有 worker 投影，不重新 ACK 引擎，不回拨拉取游标，也不生成新的事件号。

回退时先关闭 `EVENT_QUARANTINE_REPLAY_ENABLED`，保留表和回执，不回拨游标。已排队的代次由新版 worker 继续处理完，确认没有 `QUEUED` 回执后才能把 worker 退回不认识代次的旧版本。工作空间停用、登记表关闭或进入清理流程后，已排队的重放不会再被正常消费；新版 worker 每分钟扫一次这类空间，把排队中的重放收尾为失败（结果码同上），事件回到隔离中，空间恢复后可以用新操作键重新申请。

## 统一管理后台试点（ADM-01，2026-12-22）

旧运营台保存的份数与上传判定不同源。管理端只提出变更，引擎在空间锁内按版本执行。客服通过空间和原请求查历史拒绝；客户重新上传并能读回原件，才算业务恢复。引擎不依赖管理服务完成客户请求。继续使用业务后端的 Idempotency-Key 转发、Prisma 和 PostgreSQL 事务，避免引入另一套队列。审批丢回执时仅查原操作，代价是未决申请需要人工复核。企业开通、管理权执行、首任激活、员工状态管理与采购交接规程见 [企业开通与管理权执行](enterprise-execution.md)。

### 启用顺序与边界

1. 两端先做兼容迁移，保留旧数据。确认引擎具备资料份数查询、按操作号应用、上传重试与清理能力。升级客户上传端再开放试点，迁移前未记录会话号的在途分片先完成或重新初始化。旧版客户端缺少申请键时，已接管的空间拒绝新申请。
2. 独立构建 `@gain-saas/admin-web` 和 `@gain-saas/server`。管理站专域 HTTPS，站内 `/api/admin/v1` 转发到管理进程的回环监听端口，保留 Host、Origin 及 Sec-Fetch-Site。管理进程运行 `pnpm --filter @gain-saas/server start:admin`。默认关闭；单独检查 `/api/admin/v1/health/ready` 的 business 字段和受限查询，不能用存活代替引擎已接入。不要复制客户进程的环境文件。管理入口不信任任意转发 IP，反向代理后有共享的每分钟 60 次登录上限和独立的每账号限制。试点前应在可信入口按来源控制登录请求，按实际负载验证并发。
3. 开通需另行批准。仅管理进程配置 ADMIN_ENABLED、ADMIN_PORT、ADMIN_ORIGIN、ADMIN_DATABASE_URL、ADMIN_SIGNING_KEY、ADMIN_FACTOR_KEY。签名与因子密钥分别取独立的 32 字节随机值并使用 base64url。数据库角色 gain_saas_admin 无角色继承来源、无属主和绕过 RLS 权限。仅授 public 模式 USAGE，admin_locked_grants(uuid)、admin_login_account(text)、current_workspace_id() 的 EXECUTE，admin_identity 的 SELECT 和 last_counter 更新，admin_session 的 SELECT、INSERT 和 revoked_at 更新，admin_login_throttle 的增删读改，admin_document_entitlement 的 SELECT，admin_document_change 与 workspace_storage_quota 的 SELECT、INSERT、UPDATE，以及 admin_document_audit 的 SELECT、INSERT。授权后核查当前角色、跨空间拒绝和强审计。不要向管理进程授予账号、岗位或权益写权限。
4. 独立服务身份使用专门的 ADMIN_DOCUMENT_PRIVATE_KEY（RS256 PKCS8）和 ADMIN_DOCUMENT_KEY_ID。对应公钥经单独 HTTPS JWKS 发布，引擎配置 ADMIN_DOCUMENT_JWKS_URI。不可与客户签发密钥或 JWKS 共用。管理进程 ADMIN_ENGINE_ORIGIN 指定引擎地址。请求只访问 GET/POST /api/v1/admin/document-limits，签名绑定空间、动作、操作者和实际参数。沿用 jose 并限制用途，参考 [RFC 8725](https://www.rfc-editor.org/rfc/rfc8725.html)。同一站点使用 [OTPAuth](https://github.com/hectorm/otpauth) 做第二因素校验，登录限流独立于客户表。
5. 由已批准的外部双人流程办理初次开通和恢复。仅为活动运营人员登记管理因子及限时空间岗位。单独核合同上限、有效期、试点空间和旧额度当前值，在同一事务初始化该空间的 workspace_storage_quota 和 admin_document_entitlement。权益记录存在即由新入口管理份数，过期停止新改额。先用客服查因，再由经办人预览、另一位复核人确认。经办人正常退出不撤销已登记的申请。复核时重新核对账号、身份、目标空间授权与有效期。权益、目标空间权限或影响范围变化后重新申请。拒绝数据的留存和删除期限、当前角色的实际权限须在真实试点前确认。

### 对账与停写

若回执未知，保留原操作号，重查引擎生效版本和操作。超过签发有效期且在锁内确认未执行后才允许重新申请。降额保留已获准且仍有效的占位，超限停止净新增。若出现重复占用、越权、双写或失去关键审计，停止管理写入并核实未决操作。恢复额度使用递增版本，保留判定记录和上传对象。可关闭管理进程，保持兼容引擎运行；不要直接回退到不能识别有效版本的旧上传服务，也不要通过删除权益恢复旧运营台写入。

### 查因、交接和外部凭证

目录版本上线前，先按迁移流程安装 `20261222200000_admin_directory`，再由数据库管理员单独授予 `gain_saas_admin` 对 `public.admin_directory_people(text,uuid)` 和 `public.admin_directory_companies(uuid)` 的 EXECUTE。管理进程启动时检查这两项权限。禁止授予用户、成员、工作空间表的直接读取权限。回退时先切回旧管理进程，再撤销两项执行权限。企业目录只使用空间建档引用，不能用于认定合同主体。

管理端只读查因沿用同一管理会话。部署管理角色还需要执行 admin_acquisition_read(uuid, uuid)、admin_support_people(text)、admin_support_owners()，读取 admin_member_storage_snapshot 和 admin_evidence，读取与新增 admin_support_audit，读取和新增 admin_support_case 并仅更新 owner_id、state、next_step、review_at、version、updated_at。它不直接读取客户账号、其他空间的任务或存储目录，不写业务账本。

- 获客查询使用本空间内的任务、受理、交付及采购事实。业务域另行核准的权益、余额、技术限额、来源许可和销售端可见回执经 admin_acquisition_evidence 提供，按空间、任务、计划、请求、申请人及版本核对。用户付款、技术报价和销售端可见是三个独立事实。遇到冲突只做查证与交接，不能重新发起付费请求。
- 成员容量快照经 admin_member_storage_snapshot 提供。原归属人的占用、有效预占与其他成员未用保留量一起试算，缺证时不推断可写；试算不预占资源。
- 来源状态、备份与费用仅消费 admin_evidence 中业务域授权发布的空间摘要。每份凭证同时记录 reference、observed_at、valid_until、data_at 和是否隔离。来源的抓取时间不能替代数据日期，需区分解析失败、上游未发布和可用来源降级。数据库和备份按 engine、saas、channels、workflows、objects、media、patents、models 分开登记。缺少有效恢复演练和覆盖说明的备份不能认定可恢复。费用录入为每次执行的完整尝试、交付和账单快照，使用整数最小单位和精度。补录后追加新快照，不覆盖旧版。管理端不接触供应商密钥、不直接调用第三方。
- 管理程序无上述凭证的导入权限。真实生产者、审核人、有效期和留存策略另行接入前，未取得的凭证保持待核。演练只使用专用隔离数据库。停止写入时保留工单、原请求、快照和历史审计。

## 员工原单的受限保护用途

配对引擎的 `/api/v1/discovery-runs/{runId}/employee-protection`。只允许专用服务凭据与签发时确定的原运行号、HTTP 方法相配。POST 对应 register，GET 对应 status，不接受业务正文或查询参数。内部签发用途为 `saas-discovery-protector`，仅匹配 `acquisition:employee-protection`，有效期最多 15 秒。不得分给人员或复用既有对账身份。默认角色配置没有开放此用途。

SaaS 在核准原单后签发，声明包含原暂停号与序号、任职、原发起人、原确认与引用、计划、画像、任务、两端运行号、尝试和原摘要。引擎按原运行引用确认记录，不用当前计划最新确认替代。查回未登记不等于未受理，冲突保留原记录。响应必须禁止缓存。只有首次核准登记会写原运行的保护归属和停止意图，不能据此确认实际终态。

联验先用受限临时角色、双仓增量迁移及固定客户端。在无映射、错误用途、其他企业或原单错配时均不得产生登记。迁移、引擎兼容版本、SaaS 消费和正式用途映射须分开核对。实际运行启用与回退另批，不改变已部署的服务配置。
