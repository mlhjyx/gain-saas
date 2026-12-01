# 引擎侧对接前置(必须由引擎运维在部署窗口完成)

SaaS 侧代码不依赖本文件即可开发与测试;但以下 4 项不完成,**BFF 全部业务调用与事件消费都会被引擎 401/403 拒绝**(前端会看到三层文案提示"联系运营",这正是设计行为)。

> 2026-10-29 实测修正(旧版本有四处会导致静默失败):
> - `AUTH_WORKSPACE_CLAIM` 的代码默认值是 `workspace_id`,**不是** `workspace`;不显式设成 `workspace`,SaaS 的 token 全部 `TOKEN_INVALID`。
> - 因此本机走 **https 回环端点** `https://127.0.0.1:18446`(TLS 由 socat 终止,证书由引擎已信任的 `growthos-server-ca` 签发),不是 4020 裸 http。
> - `outbox_event` 对 `app_user` 启用 RLS,回填用 `OPS_APP_DATABASE_URL` 会静默读到 0 行,必须用 owner/BYPASSRLS 连接。

## 现行对接

- 用户身份继续由 SaaS 签发，引擎核对 JWKS、issuer 与 scope。引擎合同以 [engine-client](../packages/engine-client/README.md) 为准。
- R4 继续签发客户 Temporal 机器令牌和部署探针使用的 capability。签发配置、端点和换镜像核对见第 4 节。
- 寻源完成与 `LeadQualified` 从引擎事件出口进入 SaaS 的耐久 inbox。投影和 ACK 各有证据。查看状态时先确认 API、Worker 与事件游标，再追具体任务的入箱、投影和 ACK。
- SaaS 寻源任务仍向 `POST /api/v1/query-plans/{planId}/execute` 发送 `taskRef`。引擎负责内部无预算派单，SaaS 通过现有事件合同更新任务和合格线索。两仓在同一停机窗口切换。
- SaaS `/health/ready` 返回自有数据库和引擎存活探测结果。联调时核对响应体状态，再分别验证 Backend readiness、事件消费和实际业务结果。
- 操作前核对本机运行读回、部署入口和现行模式。按当次授权执行相应的操作。

## 0. 一键执行(需要 root)

> 此脚本只处理引擎身份配置和回环 JWKS。预算第二步的成套发布、数据库迁移和回退见第 4 节。

```bash
# 1) 演练:只打印将改的键,不写文件、不起服务
sudo python3 /global/gain-saas/deploy/engine-integration-apply.py

# 2) 真正执行:TLS 端点 → 归档 → 合并身份配置 → 重建 api/worker → readiness
sudo python3 /global/gain-saas/deploy/engine-integration-apply.py --apply

# 3) 验证(以 xin 身份,非 root)
node /global/gain-saas/deploy/verify-engine-integration.mjs

# 收尾:env 已写入但容器重建失败(权限/网络)时,只重建容器,不重复归档
sudo python3 /global/gain-saas/deploy/engine-integration-apply.py --restart-only

# 回退:用最近一次「会改变配置」的归档还原 env 并重建容器
sudo python3 /global/gain-saas/deploy/engine-integration-apply.py --rollback
```

> 重启容器由 **root** 直接跑 `runtime.sh`。不要降权到 xin:compose 客户端要读 `backend/.secrets/*.env`(600 root),xin 读不到(2026-10-29 实测会报 `permission denied`)。脚本已用 `GIT_CONFIG_*` 放行 root 对 xin 仓库的 `safe.directory` 检查,并固定 `DOCKER_CONTEXT=default`。

**执行前必须确认一件事**:引擎只有一个 `AUTH_JWKS_URI`/issuer。改指向 gain-saas 后,**GrowthOS(18444)签发的用户 token 不再被引擎接受**。这是产品交接决定;回退用上一条命令。

前置(已就绪):gain-saas web 在 `127.0.0.1:4020` 运行;`gain-saas/.env` 的 `ENGINE_JWT_ISSUER=https://127.0.0.1:18446`;`r4-pki` 的 `growthos-server-ca` 私钥在 `/global/local-config/pki`(root 0700)。

## 1. JWKS 验签指向 gain-saas(https 回环端点)

引擎经 `AUTH_JWKS_URI / AUTH_ISSUER / AUTH_AUDIENCE` 验签(`global/backend/apps/api/src/auth/jwks-token-verifier.ts`),env 在 `/global/backend/.secrets/backend-runtime.env`（api 和客户 worker）。

```bash
# /global/backend/.secrets/backend-runtime.env
AUTH_JWKS_URI=https://127.0.0.1:18446/.well-known/jwks.json
AUTH_ISSUER=https://127.0.0.1:18446
AUTH_AUDIENCE=global-backend
AUTH_WORKSPACE_CLAIM=workspace        # 必填:代码默认是 workspace_id
AUTH_ROLES_CLAIM=roles                # 默认即 roles,显式写出便于审计
# AUTH_CLOCK_SKEW_S 保持现值(60)
```

SaaS 侧 `.env` 的 `ENGINE_JWT_ISSUER` 必须与 `AUTH_ISSUER` **逐字符一致**(当前已是 `https://127.0.0.1:18446`)。

### 为什么是 https 回环端点,而不是 4020 裸 http

- api/worker 是 `network_mode: host`,容器直接看到宿主 `127.0.0.1`。
- `apps/api/src/runtime/runtime-admission.ts` 的 `inspectAuth`:non-test 模式要求 JWKS 与 issuer **同时为 https**;唯一豁免是 development 下两者都是 http 且 hostname 都是 loopback。
- 引擎的 `NODE_EXTRA_CA_CERTS` 是 `/run/secrets/machine/bootstrap-ca.pem`(= `growthos-server-ca`),所以 TLS 端点用该 CA 签一张专用叶子即可,不需要改信任束。

### TLS 端点(脚本自动完成)

| 件 | 位置 |
| --- | --- |
| 叶子证书/私钥 | `r4-pki` 新增 `gain-saas-jwks`（SAN `IP:127.0.0.1,IP:172.20.0.1,DNS:localhost`，`growthos-server-ca` 签发），分发到 `deploy/tls/server.pem|server.key`（同一证书被 `172.20.0.1:18447/18448` mTLS 复用，缺少 `IP:172.20.0.1` 会报 `ERR_TLS_CERT_ALTNAME_INVALID` 阻断写入） |
| CA(公开) | `deploy/tls/ca.pem`(= growthos-server-ca,供 verify 脚本校验) |
| TLS 终止 | `deploy/systemd/gain-saas-jwks-tls.service`(socat `127.0.0.1:18446` → `127.0.0.1:4020`) |

手工步骤(等价于脚本所做,便于排障):

```bash
sudo /global/local-config/bin/r4-pki init      # 幂等;只新增缺失的 gain-saas-jwks 叶子
sudo /global/local-config/bin/r4-pki install   # 可选:按消费者分发(含 deploy/tls)
sudo cp /global/gain-saas/deploy/systemd/gain-saas-jwks-tls.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now gain-saas-jwks-tls
curl --cacert /global/gain-saas/deploy/tls/ca.pem https://127.0.0.1:18446/.well-known/jwks.json
```

证书 365 天。`r4-pki renew` 会重签它(私钥保留);续期后重跑 `r4-pki install` 并**同时重启 `gain-saas-jwks-tls` 与 `gain-saas-web`**（后者持 `172.20.0.1:18447/18448` 监听，只重启 socat 不够）。

**SaaS JWKS 私钥泄露已修 + 已轮换**:2026-10-29 之前 `/.well-known/jwks.json` 把 RSA 私钥参数(`d/p/q/dp/dq/qi`)一起公开;现在只输出 `kty/n/e/kid/alg/use`。旧私钥已在任何引擎开始信任它之前作废,新钥 `kid=dev-2026-10-29-b`(引擎首次信任的就是这一把)。验证方式如下。

```bash
curl -s --cacert /global/gain-saas/deploy/tls/ca.pem https://127.0.0.1:18446/.well-known/jwks.json \
  | python3 -c 'import json,sys; print(sorted(json.load(sys.stdin)["keys"][0]))'
# 期望:['alg', 'e', 'kid', 'kty', 'n', 'use']
```

## 2. 角色 → scope 映射(引擎 AUTH_ROLE_SCOPE_MAP_JSON)

引擎按 token 的 `roles` claim 查此映射授 scope;**未登记的角色一票 deny**。在现有 JSON 上**合并**(保留 GrowthOS 的 `TENANT_OWNER/ADMIN/MEMBER`,不替换):

```json
{
  "saas-admin": [
    "acquisition:read", "acquisition:write", "acquisition:review", "acquisition:event:ack",
    "acquisition:label:write", "acquisition:identity:review", "acquisition:export", "compliance:manage",
    "contact-discovery:read"
  ],
  "saas-member": [
    "acquisition:read", "acquisition:write", "acquisition:review", "acquisition:label:write"
  ],
  "saas-event-consumer": [
    "acquisition:read", "personal-data:read", "acquisition:event:ack"
  ],
  "saas-ops": [
    "ops:read", "ops:write"
  ]
}
```

说明:
- `personal-data:read` 仅授予 `saas-event-consumer`(`GET /events` 的 AND 语义硬要求,SD5;该角色只存在于 worker 的机器 token,永不进用户 token)。
- `contact-discovery:read`(M4,2026-11-01)只授予 `saas-admin`:它只覆盖具名联系人面(`GET /canonical-companies/:id`、发现/猜测/验证联系人),不覆盖事件流、线索详情或建站档案的个人数据。引擎侧必须先发布该 scope 再应用本映射——引擎按闭合词表解析 role map,未知 scope 会让启动失败。
- `ops:read`/`ops:write`(P3 数据源归属,2026-11-04)只授予 `saas-ops`:这是运营台专用的引擎角色,由 gain-saas 服务端在 ops 会话下现铸(workspace claim 用哨兵 UUID `00000000-0000-4000-8000-000000000000`,平台级端点只操作全局表,不用它做租户 RLS 作用域);租户角色(`saas-admin`/`saas-member`)禁止携带 `ops:*`。**上线顺序固定**:① 引擎镜像先发布含 `ops:write` 的版本;② 再应用本文件的 role map(引擎按闭合词表解析,未知 scope 会让启动失败);③ 最后部署含 `/api/ops/channels` 的 gain-saas。运营域其余读仍走 PG 白名单。
- 运营渠道按获批配置单独核对 `saas-ops` 及其 `ops:read`、`ops:write`。 [对接脚本](engine-integration-apply.py) 维护 SaaS 管理员、成员与事件消费三种角色，合并映射时保留已存在的 `saas-ops`。首次加入该角色及其验证适用各自的授权。
- **2026-10-29 的 scope 快照**：以下是迁移时的原记录。现行禁联接口经管理员 BFF 与引擎 `compliance:manage` 接线，具名联系人按下方 M4 窄 scope 核对。用户角色和服务角色的实际映射以源码及当前授权接线为准。
- **已知的 scope 缺口(按 PRD 设计保留,不是本次遗漏)**:BFF 的 `GET /leads/:leadId`、`GET /canonical-companies/:id` 需要 `personal-data:read`,`GET /data-providers` 需要 `ops:read`,成员可见的 `/suppressions` 系列需要 `compliance:manage`;这些路由在 M3 接入前要么调整 BFF 的 access,要么由产品重新决定 scope——**不要**为了跑通就把 `personal-data:read` 塞进用户角色。
- **联系人挖掘 M4(2026-11-01,窄 scope 方案)**:引擎镜像 `d391a5f5` 已包含 `POST /canonical-companies/:id/discover-contacts`、`POST /canonical-companies/:id/guess-emails`、`POST /contact-points/:id/verify` 与 `GET /canonical-companies/:id`(2026-11-01 用 `/api/docs-json` 核实)。产品负责人已选定**窄 scope 方案**:引擎新增 `contact-discovery:read`(只覆盖具名联系人面),`saas-admin` 的映射自此包含它,`personal-data:read` 仍只授事件消费身份。上线顺序固定:① 引擎发布含 `contact-discovery:read` 的镜像;② 再应用本文件的 role map(`engine-integration-apply.py` 会拒绝在未知 scope 上启动);③ 卡片才可读写。在此之前,卡片会显示「获客能力尚未完成授权对接」并保持只读,不会误报成功。
- 事件消费验证:`EVENT_CONSUMER_ENABLED=true` 后 `gain-saas-worker` 日志不再出现"引擎拒绝事件拉取",`outbox_delivery` 的 PENDING 开始转为 ACKED。

> 配置值已用引擎仓编译好的 `JwksTokenVerifier` + `createRolesToScopesPolicy` 对运行中的 SaaS 预演(2026-10-29):https token 验签通过、三角色 scope 与预期一致、不设 `AUTH_WORKSPACE_CLAIM` 时按预期 `TOKEN_INVALID`。

## 3. 存量回放(PRD G4)

已执行(2026-10-29):引擎侧实际是 **6 个工作空间 / 382 条事件**,`outbox_delivery` 279 条 PENDING(旧文档的"11 个工作空间"是历史数据,已过期)。SaaS 的 `workspace_registry` 已登记 6 个;缺失的 SaaS `workspace` 影子行由脚本补建(registry 有外键)。

重复执行时的正确命令(必须用 owner/BYPASSRLS 连接,`app_user` 会被 RLS 过滤成 0 行):

```bash
cd /global/gain-saas
ENGINE_DATABASE_URL="$(sed -n 's/^DATABASE_URL=//p' /global/backend/packages/db/.env)" pnpm bootstrap:backfill
```

脚本同时修了三个问题:导入路径(`./shared` → `../shared`)、根 `package.json` 缺 `bootstrap:backfill`、registry 外键缺影子 workspace。

## 4. R4 机器身份与部署绑定

- `POST /api/internal/v1/platform-machine-tokens` 经内部 TLS 提供 `temporal-customer-client`、`temporal-customer-worker` 和 `capability-request`。生产签发继续校验 mTLS 客户端证书及其 CN。客户 Temporal 令牌用 `/.well-known/temporal-runtime-jwks.json` 验签，探针身份用 `/.well-known/machine-jwks.json` 验签。
- `POST /api/internal/v1/platform-automation/capabilities` 经内部 TLS 接收 `{ nonce }`，实时读取 `R4_DEPLOYMENT_BINDING_FILE`，对已撤销、过期或无效的绑定返回 503。响应仍为 `application/jose`，以 `/.well-known/platform-capability-jwks.json` 验签。平台任务退役后，`rows` 为空数组。
- 工作区 `gctl switch-backend` 第 5 步继续更新部署绑定。第 6、8 步的探针需验签并核对 issuer、audience、新镜像的 `backendSha`、nonce、有效期及 `rows: []`，原先检查四条 `temporal_proof` 的逻辑随定时任务退役。消费者租约表及读写路径保留，原四个平台任务的心跳已停。

### 预算第二步停机窗口

1. 停止新受理和平台调度，排空寻源、内部命令和两仓事件交付，确认旧平台工作流及未决撤销的处置。保留两库一致的恢复点、原制品和 Temporal／队列水位。
2. 停止旧进程后执行两仓迁移并成对换制品。更新部署绑定和工作区探针，核对 R4 客户身份、引擎 readiness 和制裁名单时效。
3. 按批准的验收空间跑一次建档、画像、计划、寻源、资格判断、采纳及合格线索投影，核对任务历史和事件 ACK 后开放流量。
4. DDL 未提交时核对事务已撤销。删表已提交时优先按新结构修复。需要回旧版本时，先停写并按同一水位恢复两库与配对制品，有新写入时先核对及补录增量。

## 5. 开启事件消费并验证

### 现行核验

1. SaaS 就绪查看 `/health/ready` 响应体的 `status=ok`、`checks.db.ok=true` 和 `checks.engine.ok=true`。`200/degraded` 表示降级。`checks.engine` 测量引擎存活，另核对 Backend `/api/v1/health/ready` 的状态。`capabilities.event_consumer` 是配置读数，Worker 消费和业务结果各有独立证据。 [对接检查](verify-engine-integration.mjs)
2. 只读核对事件接收时，在获批的隔离联调证据中选取一条[注册的外部集成事件](https://github.com/mlhjyx/global-backend/blob/main/apps/api/src/relay/event-registry.ts)，例如 `DiscoveryRunCompleted`。按同一事件 ID 核对引擎投递账本、SaaS 入箱、投影结果与 ACK。创建企业发出的 `CompanyProfileCreated` 是内部工作流命令，验证外部投递应选用集成事件。
3. 对接脚本的三角色回执覆盖管理员、成员及事件消费。运营渠道另按本页的 `saas-ops` 现行映射核对。真实业务验收按当次发布验收口径执行。

### 原迁移步骤（历史）

下列命令与验证顺序保留原迁移记录。当前采用和验证以获批部署手册及上方检查为准。

引擎侧配置生效后:

```bash
# 1) 打开开关
sed -i 's/^EVENT_CONSUMER_ENABLED=false/EVENT_CONSUMER_ENABLED=true/' /global/gain-saas/.env
# 2) 启动 worker（systemd 单元在 deploy/systemd/gain-saas-worker.service，仓库即唯一来源）
sudo cp /global/gain-saas/deploy/systemd/gain-saas-worker.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now gain-saas-worker
systemctl status gain-saas-worker --no-pager
# 3) 预期:按 registry 逐 workspace 拉取(每 workspace 每轮一页,默认 100 条,游标推进),
#    event_inbox 入库并被 ACK;344 条的主 workspace 需要约 4 轮(默认 2 分钟/轮)
journalctl -u gain-saas-worker -f
DB=$(grep '^DATABASE_URL=' /global/gain-saas/.env | cut -d= -f2-); psql "$DB" -c "select count(*) from event_inbox"
```

#### 验证顺序

1. `node /global/gain-saas/deploy/verify-engine-integration.mjs` → JWKS 无私钥、三种角色调用 200、`saas-member` 拉事件 403、引擎身份 JWKS 就绪。
2. `curl http://127.0.0.1:4020/health/ready` → `engine.ok=true`;浏览器注册一个工作空间,携带 cookie 调 `GET /api/leads`(经 BFF)→ 不再是 401/403 的"授权无效"文案。
3. 引擎侧制造一条事件(如 `POST /api/v1/companies`)→ worker 轮询后 SaaS `notification`/`event_inbox` 出现该事件 → `outbox_delivery.acked_at` 非空。
