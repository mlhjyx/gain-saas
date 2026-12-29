import { z } from 'zod';

/**
 * 启动即校验(仿引擎 config 模式):非法配置拒绝启动。
 * 密钥与会话签名钥走环境注入,不入库不入仓。
 */
const opsUserIds = z.string().default('')
  .transform((value) => value.split(',').map((id) => id.trim().toLowerCase()).filter(Boolean))
  .pipe(z.array(z.string().uuid()));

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
  TEMPORAL_ADDRESS: z.string().default('127.0.0.1:7233'),
  TEMPORAL_NAMESPACE: z.string().default('default'),
  // 会话签名(HS256,SaaS 自有会话;与引擎 JWT 的 RS256 双钥分离)
  SESSION_SECRET: z.string().min(32, 'SESSION_SECRET 至少 32 字符(openssl rand -hex 32)'),
  // 引擎 JWT 签名钥(RS256):PEM 私钥全文 + kid;JWKS 端点据此出公钥(PRD §2.3)
  ENGINE_JWT_PRIVATE_KEY: z.string().min(1),
  ENGINE_JWT_KEY_ID: z.string().min(1),
  ENGINE_JWT_ISSUER: z.string().min(1, 'ENGINE_JWT_ISSUER 必填,且必须与引擎 AUTH_ISSUER 逐字符一致'),
  ENGINE_JWT_AUDIENCE: z.string().default('global-backend'),
  // 引擎联系人发现 attemptId（引擎镜像升级后才支持）。默认关闭时 BFF 会从转发体里
  // 剥离该字段，保持与旧引擎的 requestSha256 及 DTO 校验兼容；升级镜像后再打开。
  ENGINE_DISCOVER_ATTEMPT_ID_ENABLED: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),
  // P1 重试 attempt 维度（引擎 #791/B1 起支持）：默认关闭时 BFF 从转发体里剥离
  // attemptId，兼容未升级的引擎镜像；打开后三类写路由透传/兜底生成 attemptId，任务执行
  // 每次尝试携带独立 attemptId。
  // 与 ENGINE_DISCOVER_ATTEMPT_ID_ENABLED 是同一能力的两个名字：任一为 true 即透传。
  ENGINE_RETRY_ATTEMPT_ID_ENABLED: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),
  // 只在已部署厂家证明合同的引擎上启用；不向旧请求自动添加版本。
  ENGINE_MANUFACTURER_NETWORK_ENABLED: z.string().default('false').transform((v) => v === 'true'),
  // 联系人私人头像总开关（与引擎 CONTACT_AVATAR_ENABLED 对齐）：默认关闭，关闭时免除跨页匹配查询且旧流程不发额外请求。
  CONTACT_AVATAR_ENABLED: z.string().default('false').transform((v) => v === 'true'),
  // 启用联系人私人头像读取、标错及跨页附加查询的企业工作空间白名单（UUID 逗号分隔，默认空，非试点企业默认关闭）。
  CONTACT_AVATAR_WORKSPACES: opsUserIds,
  // 销售员工查看本人负责客户联系人头像的显式工作空间白名单（UUID 逗号分隔，默认空，须同时属于 CONTACT_AVATAR_WORKSPACES 且开启对应员工或旧版分配试点）。
  CONTACT_AVATAR_EMPLOYEE_WORKSPACES: opsUserIds,
  DISCOVERY_DISPATCH_ABANDON_HOURS: z.coerce.number().int().positive().default(24),
  DISCOVERY_CONFIRMATION_ENABLED: z.enum(['false', 'true']).default('false').transform(v => v === 'true'),
  DISCOVERY_STRICT_WORKSPACES: opsUserIds,
  DISCOVERY_DISPATCH_VERIFY_ENABLED: z.string().default('false').transform(v => v === 'true'),
  // Operator replay of quarantined inbox events. Off by default. Turning it off stops new
  // replay requests only; queued generations still drain through the generation-aware worker.
  EVENT_QUARANTINE_REPLAY_ENABLED: z.string().default('false').transform(v => v === 'true'),
  SESSION_TTL_MINUTES: z.coerce.number().default(60),
  // 官网公开表单（合作意向）允许的跨域来源：逗号分隔；`*` 或空 = 允许任意来源。
  // 端点无 cookie/登录态，限制来源是纵深防御而不是访问控制。
  PUBLIC_COOPERATION_ALLOWED_ORIGINS: z.string().default('*'),
  // 合作意向保留期由 worker 校验，非法值告警后回退默认期限。
  COOPERATION_INTENT_RETENTION_MONTHS: z.string().optional(),
  COOPERATION_INTENT_RETENTION_ENABLED: z.string().optional(),
  // SD6:design partner 阶段的注册邀请码;不配置 = 不校验(开发期)
  INVITE_CODE: z.string().optional(),
  JOIN_REQUEST_PENDING_LIMIT: z.coerce.number().int().min(1).max(1000).default(100),
  REGISTER_RATE_LIMIT_IP: z.coerce.number().int().min(1).max(1000).default(5),
  REGISTER_RATE_LIMIT_EMAIL: z.coerce.number().int().min(1).max(1000).default(3),
  REGISTER_RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().min(1).max(86_400).default(3600),
  // 事件消费(SD4):M0 默认关闭,待引擎侧角色映射配置后打开
  EVENT_CONSUMER_ENABLED: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),
  FOLLOWUP_OUTCOME_DISPATCH_ENABLED: z.string().default('false').transform(v => v === 'true'),
  EVENT_CONSUMER_INTERVAL_MS: z.coerce.number().default(120_000),
  EVENT_CONSUMER_PAGE_LIMIT: z.coerce.number().default(100),
  // 逻辑回退可暂停跟进派生和查询，继续执行擦除与旧投影。
  FOLLOWUP_ENGAGEMENTS_ENABLED: z.string().default('true').transform((v) => v === 'true'),
  // A workspace must have one explicit route. No default, wildcard, or
  // fallback from the enterprise policy to the older draft-only path.
  EMPLOYEE_CUSTOMER_READ_ENABLED: z.enum(['false','true']).default('false').transform(v => v === 'true'),
  EMPLOYEE_CUSTOMER_WORKSPACES: opsUserIds,
  EMPLOYEE_ASSIGNED_DRAFT_WORKSPACES: opsUserIds,
  EMPLOYEE_LEAD_API_CLIENT_CN: z.string().optional(),
  EMPLOYEE_CUSTOMER_CURSOR_KEY: z.string().optional(),
  // Task summaries are independent of customer access and follow-up permissions.
  EMPLOYEE_TASK_READ_ENABLED: z.enum(['false','true']).default('false').transform(v => v === 'true'),
  EMPLOYEE_TASK_WORKSPACES: opsUserIds,
  EMPLOYEE_TASK_CURSOR_KEY: z.string().optional(),
  // Assignment management never enables business data or changes seat limits.
  EMPLOYEE_ORGANIZATION_ENABLED: z.enum(['false','true']).default('false').transform(v => v === 'true'),
  EMPLOYEE_ORGANIZATION_WORKSPACES: opsUserIds,
  // Only explicit, expiring grants can add summaries to an approved employee read.
  EMPLOYEE_SHARING_ENABLED: z.enum(['false','true']).default('false').transform(v => v === 'true'),
  EMPLOYEE_SHARING_WORKSPACES: opsUserIds,
  // A separate grant is required for each restricted resource and purpose.
  EMPLOYEE_RESOURCE_ENABLED: z.enum(['false','true']).default('false').transform(v => v === 'true'),
  EMPLOYEE_RESOURCE_WORKSPACES: opsUserIds,
  EMPLOYEE_RESOURCE_API_CLIENT_CN: z.string().optional(),
  // Separate opt-in for reconciling committed suspensions. No customer route.
  EMPLOYEE_DISCOVERY_PROTECTION_ENABLED: z.enum(['false', 'true']).default('false').transform(v => v === 'true'),
  EMPLOYEE_DISCOVERY_PROTECTION_WORKSPACES: opsUserIds,
  FOLLOWUP_MESSAGE_LINKS_ENABLED: z.string().default('true').transform((v) => v === 'true'),
  // Campaign 控制面：审批 TTL（超时=拒绝）、授权 TTL/单批使用、受众规模上限，env 可调。
  CAMPAIGN_APPROVAL_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(72),
  // 触达批次审批 TTL（M2 步 11-2）：超时=拒绝，默认 72h。
  OUTREACH_APPROVAL_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(168),
  // 触达发送总开关（M2 步 11-2/11-3）：默认 false，代码级 fail-closed；只有显式打开才允许执行器发送。
  OUTREACH_SEND_ENABLED: z.string().default('false').transform((v) => v === 'true'),
  // Ownership and send-time checks must be validated together before enabling the new paths.
  OUTREACH_MAILBOX_OWNERSHIP_ENABLED: z.string().default('false').transform((v) => v === 'true'),
  // 正式手工回复总开关与工作空间名单（与隔离实验 OUTREACH_MANUAL_REPLY_WORKSPACES 完全分离，默认全部关闭）。
  OUTREACH_MANUAL_REPLY_ENABLED: z.string().default('false').transform((v) => v === 'true'),
  OUTREACH_MANUAL_REPLY_FORMAL_WORKSPACES: opsUserIds,
  // 事务性身份邮件使用独立出口。缺项或非法地址只关闭身份验证。
  IDENTITY_MAIL_ENABLED: z.string().default('false').transform((v) => v === 'true'),
  IDENTITY_MAIL_SMTP_HOST: z.string().trim().toLowerCase().default(''),
  IDENTITY_MAIL_SMTP_PORT: z.coerce.number().int().min(1).max(65535).optional().catch(undefined),
  IDENTITY_MAIL_SMTP_SECURE: z.string().default('false').transform((v) => v === 'true'),
  IDENTITY_MAIL_SMTP_STARTTLS: z.string().default('true').transform((v) => v === 'true'),
  IDENTITY_MAIL_SMTP_USER: z.string().default(''),
  IDENTITY_MAIL_SMTP_PASSWORD: z.string().default(''),
  IDENTITY_MAIL_FROM_ADDRESS: z.string().trim().default(''),
  IDENTITY_MAIL_FROM_NAME: z.string().default('GainOS'),
  IDENTITY_MAIL_ALLOWED_HOSTS: z.string().default(''),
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
  // Optional Mailpit capture port, always on 127.0.0.1. Test/demo never uses the live SMTP route.
  OUTREACH_SANDBOX_SMTP_PORT: z.coerce.number().int().min(1024).max(65535).optional(),
  OUTREACH_SMTP_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(15_000),
  // 单次发送调用的草稿上限（防止一次请求无限期占用连接）；超出部分留待下次。
  OUTREACH_SEND_BATCH_LIMIT: z.coerce.number().int().min(1).max(500).default(50),
  // 发送控制面 v1（第 5 章 P4-02 的服务层子集）：全部保守默认值，env 可覆盖。
  OUTREACH_MAILBOX_DAILY_CAP: z.coerce.number().int().min(1).max(500).default(30),
  OUTREACH_MAILBOX_WEEKLY_CAP: z.coerce.number().int().min(1).max(2000).default(120),
  OUTREACH_DOMAIN_HOURLY_CAP: z.coerce.number().int().min(1).max(100).default(5),
  // catch-all（CATCH_ALL_RISKY）全市场送达风险控量（2026-12-07 口径）：
  // 同一收件域每日首封默认 1 封（锁定单域格式失准退信半径），单信箱每日默认 5 封（占日限 30 封约 16.7%，
  // 按 15% 经验退信率折算整箱 ~2.5%，低于 3% 退信熔断红线）；置 0 即暂停 catch-all 发送。
  OUTREACH_CATCH_ALL_DOMAIN_DAILY_CAP: z.coerce.number().int().min(0).max(50).default(1),
  OUTREACH_CATCH_ALL_MAILBOX_DAILY_CAP: z.coerce.number().int().min(0).max(100).default(5),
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
    .min(10_000)
    .max(3_600_000)
    .default(30_000),
  // 回复页点击「刷新」触发工作空间 IMAP 增量同步的最短防抖冷却间隔（毫秒）。
  OUTREACH_IMAP_MANUAL_SYNC_COOLDOWN_MS: z.coerce
    .number()
    .int()
    .min(3_000)
    .max(300_000)
    .default(10_000),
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
  // contact-eligibility 检查（VALID 或通过送达风控门槛的 CATCH_ALL_RISKY 且 allowedActions 含 outreach 才放行，
  // 其中 CATCH_ALL_RISKY 再叠加收件域/信箱每日 catch-all 控量与既有退信熔断）；引擎不可达整批 fail-closed。
  // 关闭（默认）时已绑定个人联系点缺实时资格，保持待核。独立手工与公司渠道仍须分别满足各自条件。
  OUTREACH_ENGINE_ELIGIBILITY_ENABLED: z.string().default('false').transform((v) => v === 'true'),
  // Separate intake material shared only with the authorized review process.
  ENTERPRISE_INTAKE_KEYRING_JSON: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), z.string().trim().optional(),
  ),
  ENTERPRISE_INTAKE_KEY: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), z.string().trim().optional(),
  ),
  // M9-PR2: 外联 PII enc:v2 密钥环（与 global-backend M8 同标准）与 BYO 邮箱托管/OAuth2/审批模式配置
  PII_KEYRING_JSON: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().optional(),
  ),
  PII_ENCRYPTION_KEY: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().optional(),
  ),
  OUTREACH_BYO_DOH_PROVIDER: z.enum(['off', 'alidns', 'cloudflare']).default('off'),
  // 允许内网仅用于隔离测试，不能与公网 DNS 复查同时开启。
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
  CAMPAIGN_PLAN_RECOVERY_ENABLED: z.string().default('false').transform((v) => v === 'true'),
  CAMPAIGN_PLAN_RECOVERY_TIMEOUT_MINUTES: z.string().optional(),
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
  OPS_WORKSPACE_PURGE_COOLDOWN_DAYS: z.coerce.number().int().min(1).max(3650).default(30),
  OPS_WORKSPACE_PURGE_EXECUTOR_IDS: opsUserIds,
  OPS_WORKSPACE_PURGE_APPROVER_IDS: opsUserIds,
  // 运营触发整空间物理清理调用引擎 POST /api/v1/internal/workspaces/:id/purge 的内部服务令牌（缺省 fail-closed 503）
  WORKSPACE_PURGE_INTERNAL_SERVICE_TOKEN: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().trim().min(16).optional(),
  ),
  SPA_DIST_DIR: z.string().default('../web/dist'),
  R4_TEMPORAL_RUNTIME_PRIVATE_KEY: z.string().optional(),
  R4_TEMPORAL_RUNTIME_KEY_ID: z.string().optional(),
  // 运维 token（provision / 续期负例证明，r4-pki token 用 operator 钥签）的公钥。
  // 平台只从 gain-saas 的 temporal-runtime JWKS 取钥，必须同时发布这把。
  R4_TEMPORAL_OPERATOR_PUBLIC_KEY_FILE: z.string().optional(),
  R4_TEMPORAL_OPERATOR_KEY_ID: z.string().default('temporal-operator-20260922'),
  // 客户 Temporal 机器令牌的 issuer/audience 必须与引擎信任配置逐字符一致。
  R4_MACHINE_TOKEN_ISSUER: z.string().default('https://127.0.0.1:18446/temporal-runtime'),
  R4_MACHINE_TOKEN_TEMPORAL_AUDIENCE: z.string().default('global-backend:platform-temporal'),
  R4_MACHINE_SUBJECT: z.string().optional(),
  R4_MACHINE_CONFIGURATION_REVISION: z.string().optional(),
  // R4 内部 TLS 监听（P5b）：配置后在同一进程上再起一个 mTLS 服务端，
  // 证书由 r4-pki 签发，引擎侧信任根不变。默认只绑回环。
  R4_TLS_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  R4_TLS_HOST: z.string().default('127.0.0.1'),
  R4_TLS_CERT_FILE: z.string().optional(),
  R4_TLS_KEY_FILE: z.string().optional(),
  R4_TLS_CA_FILE: z.string().optional(),
  // none(默认,仅服务端 TLS,供引擎取 JWKS) | required(要求客户端证书,供机器 token)
  R4_TLS_CLIENT_AUTH: z.enum(['none', 'required']).default('none'),
  // 独立管理进程受限回环内部桥接共享密钥（32 字节 base64url，未配置时桥接端点 fail-closed 503）
  ADMIN_INTERNAL_BRIDGE_SECRET: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z
      .string()
      .regex(/^[A-Za-z0-9_-]{43}$/, 'ADMIN_INTERNAL_BRIDGE_SECRET 必须是 32 字节标准 base64url')
      .refine((v) => {
        const bytes = Buffer.from(v, 'base64url');
        return bytes.length === 32 && bytes.toString('base64url') === v;
      }, 'ADMIN_INTERNAL_BRIDGE_SECRET 必须是规范 32 字节 base64url')
      .optional(),
  ),
  // 第二个监听：要求客户端证书（机器 token），与 R4_TLS_PORT 并存（P5b）
  R4_MTLS_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  // 校验客户端证书的 CA（机器客户端 CA）；缺省回退到 R4_TLS_CA_FILE
  R4_MTLS_CA_FILE: z.string().optional(),
}).superRefine((data, ctx) => {
  if (!data.DISCOVERY_DISPATCH_VERIFY_ENABLED &&
    (data.DISCOVERY_CONFIRMATION_ENABLED || data.DISCOVERY_STRICT_WORKSPACES.length)) {
    ctx.addIssue({ code: 'custom', path: ['DISCOVERY_CONFIRMATION_ENABLED'],
      message: '确认协议需要开启派发核对' });
  }
  if (data.NODE_ENV === 'development' && !['localhost', '127.0.0.1', '::1'].includes(data.HOST)) {
    ctx.addIssue({ code: 'custom', path: ['HOST'], message: '开发服务仅允许回环监听' });
  }
  if (data.OUTREACH_BYO_DOH_PROVIDER !== 'off'
    && (data.OUTREACH_BYO_ALLOW_PRIVATE_HOSTS || !data.OUTREACH_SMTP_TLS_REJECT_UNAUTHORIZED)) {
    ctx.addIssue({
      code: 'custom',
      path: ['OUTREACH_BYO_DOH_PROVIDER'],
      message: '邮箱 DNS 复查要求禁止内网地址并启用 TLS 证书校验',
    });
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
  if (
    data.ADMIN_INTERNAL_BRIDGE_SECRET &&
    (data.ADMIN_INTERNAL_BRIDGE_SECRET === data.SESSION_SECRET ||
      data.ADMIN_INTERNAL_BRIDGE_SECRET === data.OPS_SESSION_SECRET)
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['ADMIN_INTERNAL_BRIDGE_SECRET'],
      message: 'ADMIN_INTERNAL_BRIDGE_SECRET 必须独立于 SESSION_SECRET 与 OPS_SESSION_SECRET',
    });
  }
});

export type AppConfig = z.infer<typeof schema>;

const CONTACT_AVATAR_WORKSPACE_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export function isContactAvatarWorkspaceEnabled(
  config: Pick<AppConfig, 'CONTACT_AVATAR_ENABLED' | 'CONTACT_AVATAR_WORKSPACES'> | null | undefined,
  workspaceId: string | null | undefined,
): boolean {
  if (!config || config.CONTACT_AVATAR_ENABLED !== true || typeof workspaceId !== 'string') return false;
  const trimmed = workspaceId.trim();
  if (!CONTACT_AVATAR_WORKSPACE_ID_RE.test(trimmed) || !Array.isArray(config.CONTACT_AVATAR_WORKSPACES)) {
    return false;
  }
  const normalized = trimmed.toLowerCase();
  return config.CONTACT_AVATAR_WORKSPACES.some(
    (entry) =>
      typeof entry === 'string' &&
      CONTACT_AVATAR_WORKSPACE_ID_RE.test(entry.trim()) &&
      entry.trim().toLowerCase() === normalized,
  );
}

export function isStrictDiscoveryWorkspace(config: AppConfig, workspaceId: string): boolean {
  return config.DISCOVERY_STRICT_WORKSPACES?.includes(workspaceId.toLowerCase()) === true;
}

export function isManagedDiscoveryEnabled(config: AppConfig, workspaceId: string): boolean {
  return config.DISCOVERY_CONFIRMATION_ENABLED && config.DISCOVERY_DISPATCH_VERIFY_ENABLED &&
    isStrictDiscoveryWorkspace(config, workspaceId);
}

let cached: AppConfig | null = null;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  if (env === process.env && cached) return cached;
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`配置无效 —— ${issues}(参考 .env.example)`);
  }
  if (env === process.env) cached = parsed.data;
  return parsed.data;
}
