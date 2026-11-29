import { z } from 'zod';

/**
 * 启动即校验(仿引擎 config 模式):非法配置拒绝启动。
 * 密钥与会话签名钥走环境注入,不入库不入仓。
 */
const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().default(4020),
  DATABASE_URL: z.string().min(1, 'SaaS 自有库连接串必填(postgresql://...)'),
  // 运行时低权限非 owner 连接串(gain_saas_app):生产必填,fail-closed;非生产缺省回退 DATABASE_URL
  APP_DATABASE_URL: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().min(1, 'APP_DATABASE_URL 不能为空').optional(),
  ),
  ENGINE_ORIGIN: z.string().default('http://127.0.0.1:3000'),
  ENGINE_OPENAPI_URL: z.string().default('http://127.0.0.1:3000/api/docs-json'),
  TEMPORAL_ADDRESS: z.string().default('127.0.0.1:7233'),
  TEMPORAL_NAMESPACE: z.string().default('default'),
  // 会话签名(HS256,SaaS 自有会话;与引擎 JWT 的 RS256 双钥分离)
  SESSION_SECRET: z.string().min(32, 'SESSION_SECRET 至少 32 字符(openssl rand -hex 32)'),
  // 引擎 JWT 签名钥(RS256):PEM 私钥全文 + kid;JWKS 端点据此出公钥(PRD §2.3)
  ENGINE_JWT_PRIVATE_KEY: z.string().min(1),
  ENGINE_JWT_KEY_ID: z.string().min(1),
  ENGINE_JWT_ISSUER: z.string().min(1, 'ENGINE_JWT_ISSUER 必填,且必须与引擎 AUTH_ISSUER 逐字符一致'),
  ENGINE_JWT_AUDIENCE: z.string().default('global-backend'),
  // W2 旧执行预算（RS256 Execution Grant / 二次 quote）旁路开关：
  // - enforce（默认）：维持既有 fail-closed 行为，启动强校验 ENGINE_BUDGET_GRANT_* 私钥，写路由先 quote 再签发 Grant；
  // - bypass：跳过二次 /api/v1/execution-budget/workspace-technical-quote 往返与 RS256 Grant 签发（消除重试 409 GRANT_REUSED），
  //   允许不配置旧 ENGINE_BUDGET_GRANT_* 私钥，与 WALLET_BILLING_ENABLED 预占/实扣/退点无缝协同。
  LEGACY_EXECUTION_BUDGET_MODE: z.enum(['enforce', 'bypass']).default('enforce'),
  // 执行预算 Grant 签名钥(RS256,与身份钥分离);enforce 模式下必填且必须与引擎 EXECUTION_BUDGET_GRANT_* 一致
  ENGINE_BUDGET_GRANT_PRIVATE_KEY: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().min(1, 'ENGINE_BUDGET_GRANT_PRIVATE_KEY 必填(与身份钥分离的 RSA 私钥)').optional(),
  ),
  ENGINE_BUDGET_GRANT_KEY_ID: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().min(1, 'ENGINE_BUDGET_GRANT_KEY_ID 必填').optional(),
  ),
  ENGINE_BUDGET_GRANT_ISSUER: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().min(1, 'ENGINE_BUDGET_GRANT_ISSUER 必填,且必须与引擎 EXECUTION_BUDGET_GRANT_ISSUER 逐字符一致').optional(),
  ),
  ENGINE_BUDGET_GRANT_TTL_SECONDS: z.coerce.number().min(1).max(300).default(240),
  // 引擎联系人发现 attemptId（引擎镜像升级后才支持）。默认关闭时 BFF 会从 quote 和转发体里
  // 剥离该字段，保持与旧引擎的 requestSha256 及 DTO 校验兼容；升级镜像后再打开。
  ENGINE_DISCOVER_ATTEMPT_ID_ENABLED: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),
  // P1 重试 attempt 维度（引擎 #791/B1 起支持）：默认关闭时 BFF 从 quote 与转发体里剥离
  // attemptId，兼容未升级的引擎镜像；打开后三类写路由透传/兜底生成 attemptId，任务执行
  // 每次尝试携带独立 attemptId（新请求哈希 → 新预算账户）。
  // 与 ENGINE_DISCOVER_ATTEMPT_ID_ENABLED 是同一能力的两个名字：任一为 true 即透传。
  ENGINE_RETRY_ATTEMPT_ID_ENABLED: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),
  // 只在已部署厂家证明合同的引擎上启用；不向旧请求自动添加版本。
  ENGINE_MANUFACTURER_NETWORK_ENABLED: z.string().default('false').transform((v) => v === 'true'),
  SESSION_TTL_MINUTES: z.coerce.number().default(60),
  // 官网公开表单（合作意向）允许的跨域来源：逗号分隔；`*` 或空 = 允许任意来源。
  // 端点无 cookie/登录态，限制来源是纵深防御而不是访问控制。
  PUBLIC_COOPERATION_ALLOWED_ORIGINS: z.string().default('*'),
  // SD6:design partner 阶段的注册邀请码;不配置 = 不校验(开发期)
  INVITE_CODE: z.string().optional(),
  // 事件消费(SD4):M0 默认关闭,待引擎侧角色映射配置后打开
  EVENT_CONSUMER_ENABLED: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),
  EVENT_CONSUMER_INTERVAL_MS: z.coerce.number().default(120_000),
  EVENT_CONSUMER_PAGE_LIMIT: z.coerce.number().default(100),
  // workspace 累计预算/配额（Phase 1b 拒绝钱包攻击）：签发 Grant 前检查滚动窗口内的
  // run 次数与花费。存量 workspace 由迁移 seed 为 enabled=false（豁免）；
  // 新 workspace 懒创建 policy 行，按这里的默认值执行。
  WORKSPACE_QUOTA_ENFORCE: z
    .string()
    .default('true')
    .transform((v) => v === 'true'),
  WORKSPACE_QUOTA_WINDOW_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  WORKSPACE_QUOTA_MAX_RUNS: z.coerce.number().int().min(1).default(30),
  // M9 商业化充值钱包（Prepaid Credits Wallet W1）：默认 false 灰度开关，打开后核心收费动作走 hold -> execute -> settle/release
  WALLET_BILLING_ENABLED: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),
  // 新企业注册自动赠送试用积分（0 = 关闭；打开钱包计费后避免新注册租户首单即 402）
  WALLET_SIGNUP_BONUS_CREDITS: z.coerce.number().int().min(0).max(1_000_000).default(0),
  // 注册赠送积分有效天数（0 = 永久有效）
  WALLET_SIGNUP_BONUS_EXPIRES_DAYS: z.coerce.number().int().min(0).max(3650).default(0),
  WALLET_HOLD_TTL_MINUTES: z.coerce.number().int().min(5).max(1440).default(360),
  WALLET_HOLD_SWEEP_ENABLED: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),
  WALLET_HOLD_SWEEP_INTERVAL_MS: z.coerce.number().int().min(10_000).max(3_600_000).default(600_000),
  // M2.0 Campaign 控制面（docs/technical/campaign-control-plane-m2-0.md §11 D-i3）：
  // 审批 TTL（超时=拒绝）、授权 TTL/单批使用、受众规模上限，env 可调。
  CAMPAIGN_APPROVAL_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(72),
  // 触达批次审批 TTL（M2 步 11-2）：超时=拒绝，默认 72h。
  OUTREACH_APPROVAL_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(72),
  // 触达发送总开关（M2 步 11-2/11-3）：默认 false，代码级 fail-closed；只有显式打开才允许执行器发送。
  OUTREACH_SEND_ENABLED: z.string().default('false').transform((v) => v === 'true'),
  // 触达 SMTP 出口（M2 步 11-3）：未配置 host/from 时执行器拒绝发送；默认端口/STARTTLS 只是建议值。
  OUTREACH_SMTP_HOST: z.string().min(1).optional(),
  OUTREACH_SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  // 发送出口白名单（M2 步 11-3 硬约束）：默认只有回环地址；指向真实域名前必须显式加入。
  OUTREACH_SMTP_ALLOWED_HOSTS: z
    .string()
    .default('127.0.0.1,localhost,::1'),
  // DKIM（M2 步 11-3）：本地测试域用 test selector；私钥可用 PEM 环境变量或文件路径。
  OUTREACH_DKIM_DOMAIN: z.string().min(1).optional(),
  OUTREACH_DKIM_SELECTOR: z.string().min(1).optional(),
  OUTREACH_DKIM_PRIVATE_KEY: z.string().min(1).optional(),
  OUTREACH_DKIM_PRIVATE_KEY_PATH: z.string().min(1).optional(),
  // 默认要求 DKIM：真实发送不得裸奔；本地无密钥的临时实验可显式置 false。
  OUTREACH_DKIM_REQUIRED: z
    .string()
    .default('true')
    .transform((v) => v === 'true'),
  OUTREACH_SMTP_SECURE: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),
  OUTREACH_SMTP_STARTTLS: z
    .string()
    .default('true')
    .transform((v) => v === 'true'),
  OUTREACH_SMTP_USER: z.string().min(1).optional(),
  OUTREACH_SMTP_PASSWORD: z.string().min(1).optional(),
  OUTREACH_SMTP_FROM_ADDRESS: z.string().email().optional(),
  OUTREACH_SMTP_FROM_NAME: z.string().default('GainOS'),
  OUTREACH_SMTP_TLS_REJECT_UNAUTHORIZED: z
    .string()
    .default('true')
    .transform((v) => v === 'true'),
  OUTREACH_SMTP_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(15_000),
  // 单次发送调用的草稿上限（防止一次请求无限期占用连接）；超出部分留待下次。
  OUTREACH_SEND_BATCH_LIMIT: z.coerce.number().int().min(1).max(500).default(50),
  // 发送控制面 v1（第 5 章 P4-02 的服务层子集）：全部保守默认值，env 可覆盖。
  OUTREACH_MAILBOX_DAILY_CAP: z.coerce.number().int().min(1).max(500).default(30),
  OUTREACH_MAILBOX_WEEKLY_CAP: z.coerce.number().int().min(1).max(2000).default(120),
  OUTREACH_DOMAIN_HOURLY_CAP: z.coerce.number().int().min(1).max(100).default(5),
  OUTREACH_BATCH_MAX_RECIPIENTS: z.coerce.number().int().min(1).max(500).default(50),
  OUTREACH_SEND_WINDOW_START: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, '发送窗口起点必须是 HH:MM')
    .default('09:00'),
  OUTREACH_SEND_WINDOW_END: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, '发送窗口终点必须是 HH:MM')
    .default('17:00'),
  OUTREACH_SEND_WEEKDAYS: z
    .string()
    .regex(/^[1-7](,[1-7])*$/, '发送星期必须是 1-7 的逗号分隔列表')
    .default('1,2,3,4,5'),
  OUTREACH_BOUNCE_WINDOW_DAYS: z.coerce.number().int().min(1).max(90).default(7),
  OUTREACH_BOUNCE_MIN_SAMPLE: z.coerce.number().int().min(1).default(20),
  // 2025–2026 Gmail / Microsoft 发信红线（Batch 1.4 收紧）：硬退信 2% 预警 / 3% 熔断；投诉 0.1% 预警 / 0.25% 熔断。
  OUTREACH_BOUNCE_RATE_WARN: z.coerce.number().min(0).max(1).default(0.02),
  OUTREACH_BOUNCE_RATE_HALT: z.coerce.number().min(0).max(1).default(0.03),
  // 域级退信率红线（收紧至 3%，防止跑到 10% 时发信域名已不可逆报废）。
  OUTREACH_DOMAIN_BOUNCE_HALT_RATE: z.coerce.number().min(0).max(1).default(0.03),
  OUTREACH_COMPLAINT_MIN_SAMPLE: z.coerce.number().int().min(1).default(100),
  OUTREACH_COMPLAINT_RATE_WARN: z.coerce.number().min(0).max(1).default(0.001),
  OUTREACH_COMPLAINT_RATE_HALT: z.coerce.number().min(0).max(1).default(0.0025),
  // 发送成本估算（µUSD/封，全载摊销口径 §5.3.5.5），用于授权预算上限校验。
  OUTREACH_COST_PER_EMAIL_MICROS: z.coerce.number().int().min(0).default(37000),
  // CAN-SPAM 物理邮政地址（US 收件人必需）与 CNIL 来源告知（FR 收件人必需）：缺省时对应国家拒发。
  OUTREACH_US_POSTAL_ADDRESS: z.string().min(1).optional(),
  OUTREACH_FR_SOURCE_NOTICE: z.string().min(1).optional(),
  // 执行影子模式（M2.1 absence spec 交接项）：默认 on。开启时执行器完成门序校验与事件
  // 记录，但不投递、不消费授权、不改台账；关闭后才真实发送（与 OUTREACH_SEND_ENABLED 双开关）。
  // fail-safe 解析：只有显式 'false' 关闭影子（空串/'TRUE'/'1' 都保持 on）——与
  // OUTREACH_SEND_ENABLED 的 fail-closed 方向相反，因为两者的「安全侧」相反。
  CAMPAIGN_EXECUTION_SHADOW: z.string().default('true').transform((v) => v !== 'false'),
  // IMAP 入站轮询（P4-06）：默认关闭。v1 为进程级单信箱凭据（多信箱 secret_ref 卡片后再扩展）；
  // imapflow 客户端按需惰性加载，未安装时轮询器记录错误但绝不影响其他功能。
  OUTREACH_IMAP_ENABLED: z.string().default('false').transform((v) => v === 'true'),
  OUTREACH_IMAP_HOST: z.string().min(1).optional(),
  OUTREACH_IMAP_PORT: z.coerce.number().int().min(1).max(65535).default(993),
  OUTREACH_IMAP_USER: z.string().min(1).optional(),
  OUTREACH_IMAP_PASSWORD: z.string().min(1).optional(),
  OUTREACH_IMAP_POLL_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(30_000)
    .max(3_600_000)
    .default(300_000),
  // 真实收件箱名（IMAP mailbox），不是邮箱地址；Gmail/Workspace 收件箱为 INBOX。
  OUTREACH_IMAP_MAILBOX: z.string().min(1).max(128).default('INBOX'),
  // Wave 3 I3：高并发弹性外联 Worker 并发池上限、单箱硬超时与租约/退避参数（PgBouncer 事务池安全）。
  OUTREACH_IMAP_CONCURRENCY: z.coerce.number().int().min(1).max(50).default(20),
  OUTREACH_SENDER_CONCURRENCY: z.coerce.number().int().min(1).max(50).default(20),
  OUTREACH_MAILBOX_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(15_000),
  OUTREACH_IMAP_LEASE_TTL_MS: z.coerce.number().int().min(15_000).max(600_000).default(60_000),
  OUTREACH_IMAP_BACKOFF_BASE_MS: z.coerce.number().int().min(1_000).max(300_000).default(30_000),
  OUTREACH_IMAP_BACKOFF_MAX_MS: z.coerce.number().int().min(10_000).max(86_400_000).default(3_600_000),
  // Wave 3 I4：单工作空间隔离 SSE 实时事件流连接上限、心跳、聚合窗口与双进程 DB 增量桥接周期（0=关闭）。
  SSE_MAX_CONNECTIONS_PER_WORKSPACE: z.coerce.number().int().min(1).max(200).default(25),
  SSE_MAX_TOTAL_CONNECTIONS: z.coerce.number().int().min(10).max(20_000).default(2000),
  SSE_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().min(5_000).max(120_000).default(25_000),
  SSE_COALESCE_WINDOW_MS: z.coerce.number().int().min(0).max(5_000).default(250),
  SSE_CROSS_PROCESS_SYNC_MS: z.coerce.number().int().min(0).max(60_000).default(5_000),
  // 发送 job 队列 worker（P4-04）：默认关闭；仅在 OUTREACH_SEND_ENABLED=true 且影子关闭时才真正轮询。
  OUTREACH_SENDER_ENABLED: z.string().default('false').transform((v) => v === 'true'),
  OUTREACH_SENDER_INTERVAL_MS: z.coerce.number().int().min(5_000).max(300_000).default(15_000),
  OUTREACH_SENDER_CLAIM_LIMIT: z.coerce.number().int().min(1).max(100).default(20),
  OUTREACH_SEND_JOB_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(3),
  // 发送失败重试退避（秒，逗号分隔；第 n 次失败用第 n 项，越界取末项）。
  OUTREACH_SEND_JOB_RETRY_BACKOFF_SECONDS: z
    .string()
    .regex(/^\d+(,\d+)*$/, '退避必须是逗号分隔的秒数')
    .default('30,120,600'),
  // 窗口外/限速/额度命中时的顺延间隔（秒）。
  OUTREACH_SEND_JOB_DEFER_SECONDS: z.coerce.number().int().min(60).max(86_400).default(1800),
  // 熔断评估 worker（P4-08）：默认关闭；评估也可以由运营手动触发 POST /api/outreach/health/evaluate。
  OUTREACH_HEALTH_EVAL_ENABLED: z.string().default('false').transform((v) => v === 'true'),
  OUTREACH_HEALTH_EVAL_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(60_000)
    .max(86_400_000)
    .default(3_600_000),
  // HALF_OPEN 复核小批上限（ch05 §5.3.5.6：人工恢复后先发 ≤10 封）。
  OUTREACH_HALF_OPEN_BATCH_LIMIT: z.coerce.number().int().min(1).max(50).default(10),
  // 法审口径（用户 2026-11-09 决定）：默认允许「负责人内部风险接受」自签（reviewerKind=
  // OWNER_RISK_ACCEPTANCE，审计如实记录、不冒充律师）；置 true 恢复「必须外部律师书面意见」发布门。
  OUTREACH_LEGAL_REQUIRE_COUNSEL: z.string().default('false').transform((v) => v === 'true'),
  // 触达授权签发（P4-03 签发侧）：默认不自动签发（批次批准后由管理员端点手动签发）；
  // 授权 TTL 默认 7 天且不超过计划窗口 notAfter；计划窗口默认 7 天。
  OUTREACH_AUTHORIZATION_AUTO_ISSUE: z.string().default('false').transform((v) => v === 'true'),
  OUTREACH_AUTHZ_TTL_MINUTES: z.coerce.number().int().min(5).max(43200).default(10080),
  OUTREACH_AUTHZ_SCHEDULE_DAYS: z.coerce.number().int().min(1).max(90).default(7),
  // 日对账 worker（P4-14）：默认关闭；也可由 GET /api/outreach/reconciliation 手动触发。
  OUTREACH_RECONCILE_ENABLED: z.string().default('false').transform((v) => v === 'true'),
  OUTREACH_RECONCILE_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(3_600_000)
    .max(86_400_000)
    .default(86_400_000),
  // 指标与成本报表（P4-09）：默认窗口 4 周；周快照 worker 默认关闭（可由 API 手动触发）。
  OUTREACH_METRICS_WINDOW_DAYS: z.coerce.number().int().min(1).max(90).default(28),
  OUTREACH_METRICS_SNAPSHOT_ENABLED: z.string().default('false').transform((v) => v === 'true'),
  OUTREACH_METRICS_SNAPSHOT_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(3_600_000)
    .max(2_592_000_000)
    .default(604_800_000),
  // 退订链接的对外基址（M2 步 11-4）；生产必须是用户可访问的 HTTPS 域名。
  OUTREACH_UNSUBSCRIBE_BASE_URL: z.string().url().default('http://127.0.0.1:4020'),
  // 发送前可投递性预检（P1-16 接线，缺口 3）：开启后批次发送在 DNC 门后追加引擎
  // contact-eligibility 检查（state=VALID 才放行）；引擎不可达整批 fail-closed。
  // 关闭（默认）时不调用引擎，行为与历史一致。
  OUTREACH_ENGINE_ELIGIBILITY_ENABLED: z.string().default('false').transform((v) => v === 'true'),
  // M9-PR2: 外联 PII enc:v2 密钥环（与 global-backend M8 同标准）与 BYO 邮箱托管/OAuth2/审批模式配置
  PII_KEYRING_JSON: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().optional(),
  ),
  PII_ENCRYPTION_KEY: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().optional(),
  ),
  // BYO SMTP/IMAP 是否允许连接内网/回环主机（默认 false 防 SSRF；仅本地自动化测试放行）。
  OUTREACH_BYO_ALLOW_PRIVATE_HOSTS: z.string().default('false').transform((v) => v === 'true'),
  // 企业多级审批策略开关：默认 false（中小租户可走「合规自动预检 → 一键确认发送」快捷通道，仍保留全部法律与熔断红线）；
  // 设为 true 时禁用一键确认，强制走两段式提交→审批流程。
  OUTREACH_ENTERPRISE_APPROVAL_REQUIRED: z.string().default('false').transform((v) => v === 'true'),
  // 批次数据库行级发送租约锁 TTL（秒，崩溃自动释放）。
  OUTREACH_SEND_LOCK_TTL_SECONDS: z.coerce.number().int().min(30).max(3600).default(300),
  // Google Workspace / Microsoft 365 OAuth2 BYO 发信箱授权配置（未配置时对应 OAuth 入口返回 503）。
  OUTREACH_OAUTH_GOOGLE_CLIENT_ID: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().optional(),
  ),
  OUTREACH_OAUTH_GOOGLE_CLIENT_SECRET: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().optional(),
  ),
  OUTREACH_OAUTH_GOOGLE_REDIRECT_URI: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().url().optional(),
  ),
  OUTREACH_OAUTH_M365_CLIENT_ID: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().optional(),
  ),
  OUTREACH_OAUTH_M365_CLIENT_SECRET: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().optional(),
  ),
  OUTREACH_OAUTH_M365_REDIRECT_URI: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().url().optional(),
  ),
  OUTREACH_OAUTH_M365_TENANT: z.string().trim().min(1).default('common'),
  // 平台级抑制写入的引擎服务令牌（须与引擎 OUTREACH_INTERNAL_SERVICE_TOKEN 一致）；
  // 未配置时退订仍生效，但跨租户抑制写入被跳过并记 warning。
  OUTREACH_ENGINE_SERVICE_TOKEN: z.string().min(16).optional(),
  CAMPAIGN_AUTHZ_TTL_MINUTES: z.coerce.number().int().min(1).max(1440).default(30),
  CAMPAIGN_AUDIENCE_SIZE_CAP_MAX: z.coerce.number().int().min(1).max(10000).default(1000),
  // 跨服务 verify 端点的服务令牌；未配置时端点 fail-closed（503）。
  CAMPAIGN_INTERNAL_SERVICE_TOKEN: z.string().min(1).optional(),
  // M2.1 受限 Campaign Planner：BFF 触发引擎内部 draft 端点的服务令牌
  // （须与引擎 CAMPAIGN_PLAN_INTERNAL_SERVICE_TOKEN 一致；未配置时触发端点 503 fail-closed）。
  CAMPAIGN_PLAN_ENGINE_SERVICE_TOKEN: z.string().min(1).optional(),
  // 回滚开关：false 时触发端点 503，不影响既有 job 的轮询与内部回调。
  CAMPAIGN_PLAN_JOB_ENABLED: z
    .string()
    .default('true')
    .transform((v) => v === 'true'),
  WORKSPACE_QUOTA_MAX_SPEND_MICROS: z.coerce.number().int().min(1).default(15_000_000),
  // 运营域(SD9):未配置时运营域整体 503,不影响租户域
  OPS_APP_DATABASE_URL: z.string().optional(),
  OPS_OWNER_DATABASE_URL: z.string().optional(),
  // 运营会话独立签名钥(HS256):生产必填且不得与 SESSION_SECRET 相同;非生产缺省时从 SESSION_SECRET HKDF 隔离派生
  OPS_SESSION_SECRET: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().min(32, 'OPS_SESSION_SECRET 至少 32 字符(openssl rand -hex 32)').optional(),
  ),
  OPS_SESSION_TTL_MINUTES: z.coerce.number().min(5).max(24 * 60).default(480),
  /** 运营台批量导出：每个操作员每小时的导出次数上限（进程内滑动窗口）。 */
  OPS_EXPORT_HOURLY_LIMIT: z.coerce.number().int().min(1).max(1000).default(20),
  // 租户离网注销冷却期天数（MT-P1：默认 7 天，冷却期内管理员可撤回，到期后运营触发物理清理）
  WORKSPACE_OFFBOARDING_COOL_OFF_DAYS: z.coerce.number().int().min(1).max(30).default(7),
  // 运营触发整空间物理清理调用引擎 POST /api/v1/internal/workspaces/:id/purge 的内部服务令牌（缺省 fail-closed 503）
  WORKSPACE_PURGE_INTERNAL_SERVICE_TOKEN: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().trim().min(16).optional(),
  ),
  SPA_DIST_DIR: z.string().default('../web/dist'),
  // Wave 3 平台权威模式：
  // - r4（默认）：100% 保留既有 R4 密钥族、7 天部署绑定、30s capability/租约心跳、mTLS 监听与自动撤销；
  // - internal_db：轻量化内部数据库模式，启动不依赖 7 天 R4_DEPLOYMENT_BINDING_FILE、5 套 RSA 密钥、
  //   18446/18447/18448 TLS 监听与后台轮询，R4 定时任务静默停机，运营与健康端点返回 mode='internal_db'。
  PLATFORM_AUTHORITY_MODE: z.enum(['r4', 'internal_db']).default('r4'),
  // R4 平台权威密钥族(P1)。与身份钥、预算钥完全分离;生产缺失时对应 JWKS 端点 503,
  // 开发/测试缺失时生成临时密钥(仅进程内有效,重启即换)。
  R4_CAPABILITY_PRIVATE_KEY: z.string().optional(),
  R4_CAPABILITY_KEY_ID: z.string().optional(),
  R4_TEMPORAL_RUNTIME_PRIVATE_KEY: z.string().optional(),
  R4_TEMPORAL_RUNTIME_KEY_ID: z.string().optional(),
  // 运维 token（provision / 续期负例证明，r4-pki token 用 operator 钥签）的公钥。
  // 平台只从 gain-saas 的 temporal-runtime JWKS 取钥，必须同时发布这把。
  R4_TEMPORAL_OPERATOR_PUBLIC_KEY_FILE: z.string().optional(),
  R4_TEMPORAL_OPERATOR_KEY_ID: z.string().default('temporal-operator-20260922'),
  R4_SITE_BUILD_BUDGET_PRIVATE_KEY: z.string().optional(),
  R4_SITE_BUILD_BUDGET_KEY_ID: z.string().optional(),
  R4_MACHINE_PRIVATE_KEY: z.string().optional(),
  R4_MACHINE_KEY_ID: z.string().optional(),
  // 机器 token 签发（P2）：issuer/audience 必须与引擎 trust 逐字符一致；
  // subject 与 configurationRevision 由部署侧给出（迁移后在 P7 与 mTLS 身份对齐）。
  R4_MACHINE_TOKEN_ISSUER: z.string().default('https://127.0.0.1:18446/temporal-runtime'),
  // capability 机器 token 的 iss：引擎用 CAPABILITY_MACHINE_ISSUER 逐字比对，与
  // TEMPORAL_MACHINE_ISSUER（带 /temporal-runtime）不是同一个字符串。
  R4_CAPABILITY_MACHINE_ISSUER: z.string().default('https://127.0.0.1:18444/'),
  R4_MACHINE_TOKEN_TEMPORAL_AUDIENCE: z.string().default('global-backend:platform-temporal'),
  R4_MACHINE_SUBJECT: z.string().optional(),
  R4_MACHINE_CONFIGURATION_REVISION: z.string().optional(),
  // capability 签发（P3）：issuer/audience 必须与引擎 PLATFORM_CAPABILITY_* 逐字符一致。
  // TTL 上限 30 秒是引擎的新鲜度硬约束，配置只能更短。
  R4_CAPABILITY_ISSUER: z.string().default('https://127.0.0.1:18446/'),
  R4_CAPABILITY_AUDIENCE: z.string().default('global-backend:platform-temporal'),
  R4_CAPABILITY_NAMESPACE: z.string().default('platform-automation'),
  R4_CAPABILITY_TTL_SECONDS: z.coerce.number().int().min(1).max(30).default(30),
  // 部署绑定文件（backendSha / 摘要 / validUntil，7 天有效，由运维工具生成）
  R4_DEPLOYMENT_BINDING_FILE: z.string().optional(),
  // 后端基址（P4 撤销投递目标；P7 切换前可不配）
  R4_BACKEND_BASE_URL: z.string().url().optional(),
  R4_REVOCATION_TTL_SECONDS: z.coerce.number().int().min(1).max(300).default(120),
  // 后端 fence-ack 的签发者（P5 验 ACK 用；与 R4_BACKEND_BASE_URL 一起配置）
  R4_FENCE_ACK_ISSUER: z.string().optional(),
  // egress 期望值文件（引擎容器内推导出的 JSONL，P3d）
  R4_EGRESS_EXPECTED_FILE: z.string().optional(),
  // P8：从 GrowthOS 冻结过来的公钥 JWKS 目录（引擎三处遗留信任根改指向这里）
  R4_LEGACY_JWKS_DIR: z.string().optional(),
  // R4 内部 TLS 监听（P5b）：配置后在同一进程上再起一个 mTLS 服务端，
  // 证书由 r4-pki 签发，引擎侧信任根不变。默认只绑回环。
  R4_TLS_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  R4_TLS_HOST: z.string().default('127.0.0.1'),
  R4_TLS_CERT_FILE: z.string().optional(),
  R4_TLS_KEY_FILE: z.string().optional(),
  R4_TLS_CA_FILE: z.string().optional(),
  // none(默认,仅服务端 TLS,供引擎取 JWKS) | required(要求客户端证书,供机器 token)
  R4_TLS_CLIENT_AUTH: z.enum(['none', 'required']).default('none'),
  // 第二个监听：要求客户端证书（机器 token），与 R4_TLS_PORT 并存（P5b）
  R4_MTLS_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  // 校验客户端证书的 CA（机器客户端 CA）；缺省回退到 R4_TLS_CA_FILE
  R4_MTLS_CA_FILE: z.string().optional(),
  // P3c：真实 Temporal schedule 读取与租约心跳（默认关闭，P7 才开）
  R4_TEMPORAL_ENABLED: z.string().default('false').transform((v) => v === 'true'),
  R4_TEMPORAL_ADDRESS: z.string().default('127.0.0.1:17233'),
  R4_TEMPORAL_NAMESPACE: z.string().default('platform-automation'),
  R4_TEMPORAL_TLS_CERT_FILE: z.string().optional(),
  R4_TEMPORAL_TLS_KEY_FILE: z.string().optional(),
  R4_TEMPORAL_TLS_CA_FILE: z.string().optional(),
  // gRPC 主机名覆盖：reader 身份必须走 SNI temporal-platform-reader 才会被要求客户端证书
  R4_TEMPORAL_SERVER_NAME: z.string().default('temporal-platform-reader'),
  // 平台机器策略里 schedule 只读身份只有一个固定 subject（与 GrowthOS reader 共用）
  R4_TEMPORAL_READER_SUBJECT: z.string().default('growthos-temporal-reader'),
  // 平台运行 Grant 签发（P7 后准入 v2）：逐 schedule 的每次运行金额上限（µUSD，JSON 映射）。
  // 默认值取引擎 policy matrix 的 required_cap_per_run_microusd（2026-10-31 实测值）。
  R4_PLATFORM_GRANT_MAX_CAP_MICROUSD: z
    .string()
    .default('{"acq-sweep":"1","patents-cache-refresh":"1","intent-sweep":"10000000","sanctions-refresh":"1"}'),
  R4_PLATFORM_GRANT_TTL_SECONDS: z.coerce.number().int().min(1).max(300).default(300),
  // 权威自己的策略副本：逐 schedule 期望的 schedule_request_sha256 与执行包络摘要。
  // 值取自引擎 policy matrix v2（2026-10-31）；策略矩阵变更必须同步更新这里。
  R4_PLATFORM_GRANT_EXPECTED: z
    .string()
    .default(
      '{"acq-sweep":{"requestSha256":"5e960ccef72129aa32bdd9464c9d7b546e5ed6dd7a639caad46df77edea3448e","envelopeSha256":"73a3bfea34b90f0c0916cd55a051cbfd3ce704656431362aacb9e6d012f1c44f"},' +
        '"patents-cache-refresh":{"requestSha256":"3fbcd9326937d66243f1395d3f0c4f098c6748977d00ae90017d0f8f04202db6","envelopeSha256":"5988e194df7c1a3b911964b5d6e9ee3cb5a0e18b38aecff247a7d8017da65caf"},' +
        '"intent-sweep":{"requestSha256":"9ef4afce408c36472e00db01a80b6e3a3e461a2b13af7f456d9ce31a7676c34a","envelopeSha256":"9d41fe91658a834aec03ee3f235b92494c5171ed5c877f2e7b7f75b3923d6688"},' +
        '"sanctions-refresh":{"requestSha256":"50b8dfae274bb16a825147c648f46789ea0eb291b3d32964c8bacf385340dffe","envelopeSha256":"c9e22f1fdad8d91f459dc084aa779c195c38dc3f018f158fd8b4987a0f088e64"}}',
    ),

  // P4-P3 渠道抓取 Grant（platform.channel_crawl）：默认关闭；运营按需开启。
  // 开启后仍要求请求与权威策略副本一致（technicalPolicyRevision = v3 工件
  // channel_crawl 小节的 canonical sha256，2026-11-05 = e22cfd85…add15aa72）。
  R4_CHANNEL_CRAWL_GRANT_ENABLED: z.string().default('false').transform((v) => v === 'true'),
  R4_CHANNEL_CRAWL_MAX_CAP_MICROUSD: z.string().regex(/^[1-9][0-9]*$/).optional(),
  R4_CHANNEL_CRAWL_EXPECTED_TECHNICAL_POLICY_REVISION: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  // 只接受这个客户端证书 CN 的 mTLS 调用（平台 worker）
  R4_PLATFORM_GRANT_CLIENT_SUBJECT: z.string().default('global-backend-platform-worker'),
  R4_LEASE_HEARTBEAT_ENABLED: z.string().default('false').transform((v) => v === 'true'),
  // 进程角色：worker.ts 在建 Nest 上下文前注入 worker；投递循环只在 web 进程运行，
  // 避免 worker（若启用）与 web 同时推进同一个撤销请求。
  PROCESS_ROLE: z.enum(['web', 'worker']).default('web'),
  // P9 撤销自动触发（默认关闭）。开启后才有策略状态同步、绑定撤销监视与投递循环。
  R4_REVOCATION_TRIGGER_ENABLED: z.string().default('false').transform((v) => v === 'true'),
  // 自动来源（政策停用/绑定撤销）的请求是否免人工确认直接投递。
  // 受审计重开路径就绪前保持 false（设计 D4）；操作员发起的请求不受此开关影响。
  R4_REVOCATION_AUTO_CONFIRM: z.string().default('false').transform((v) => v === 'true'),
  // 三个有 egress 的 schedule 的策略状态镜像（必须与后端 policy asset 的 desired_mode
  // 同窗口一致；不一致时引擎 capability 校验失败并 fail closed）。
  R4_PLATFORM_POLICY_MODES: z
    .string()
    .default('{"acq-sweep":"ENABLED","intent-sweep":"ENABLED","sanctions-refresh":"ENABLED"}'),
  // 撤销 target 的候选上限：只在该 schedule 最近 N 张未过期的 Grant 里找 locator。
  R4_REVOCATION_MAX_TARGET_CANDIDATES: z.coerce.number().int().min(1).max(32).default(8),
}).superRefine((data, ctx) => {
  if (data.LEGACY_EXECUTION_BUDGET_MODE === 'enforce') {
    if (!data.ENGINE_BUDGET_GRANT_PRIVATE_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['ENGINE_BUDGET_GRANT_PRIVATE_KEY'],
        message: 'ENGINE_BUDGET_GRANT_PRIVATE_KEY 必填(与身份钥分离的 RSA 私钥)',
      });
    }
    if (!data.ENGINE_BUDGET_GRANT_KEY_ID) {
      ctx.addIssue({
        code: 'custom',
        path: ['ENGINE_BUDGET_GRANT_KEY_ID'],
        message: 'ENGINE_BUDGET_GRANT_KEY_ID 必填',
      });
    }
    if (!data.ENGINE_BUDGET_GRANT_ISSUER) {
      ctx.addIssue({
        code: 'custom',
        path: ['ENGINE_BUDGET_GRANT_ISSUER'],
        message: 'ENGINE_BUDGET_GRANT_ISSUER 必填,且必须与引擎 EXECUTION_BUDGET_GRANT_ISSUER 逐字符一致',
      });
    }
  }
  if (data.NODE_ENV === 'production' && !data.APP_DATABASE_URL) {
    ctx.addIssue({
      code: 'custom',
      path: ['APP_DATABASE_URL'],
      message: '生产环境必须配置低权限非 owner 连接串 APP_DATABASE_URL (gain_saas_app)',
    });
  }
  if (data.NODE_ENV === 'production' && !data.OPS_SESSION_SECRET) {
    ctx.addIssue({
      code: 'custom',
      path: ['OPS_SESSION_SECRET'],
      message: '生产环境必须配置独立的 OPS_SESSION_SECRET(至少 32 字符)',
    });
  }
  if (data.OPS_SESSION_SECRET && data.OPS_SESSION_SECRET === data.SESSION_SECRET) {
    ctx.addIssue({
      code: 'custom',
      path: ['OPS_SESSION_SECRET'],
      message: 'OPS_SESSION_SECRET 不能与 SESSION_SECRET 相同',
    });
  }
});

export type AppConfig = z.infer<typeof schema>;

let cached: AppConfig | null = null;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  if (cached) return cached;
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`配置无效 —— ${issues}(参考 .env.example)`);
  }
  cached = parsed.data;
  return cached;
}

/** 测试用:清缓存 */
export function resetConfigCache(): void {
  cached = null;
}
