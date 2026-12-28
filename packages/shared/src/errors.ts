import { SAAS_ERROR_COPY } from './saas-error-copy.js';

/**
 * 引擎错误码 → 用户三层文案(PRD §14.4:「发生了什么 / 为什么 / 怎么办」)。
 *
 * BFF 把引擎错误映射到这里;「技术详情」(错误码/trace)由前端折叠展示。
 * 覆盖 PRD D6 的 409 阻断族与已知业务错误;未登记的码走 fallback,
 * 不允许把 fallback 文案当兜底语义长期使用——新码出现时补表。
 */

export interface ErrorCopy {
  /** 发生了什么(一句话) */
  readonly title: string;
  /** 为什么 */
  readonly why: string;
  /** 怎么办(用户可执行的行动) */
  readonly next: string;
  /** 英文三层文案：BFF 依 Accept-Language 选用（en-US 界面不再回落到中文）。 */
  readonly en?: { readonly next: string; readonly title: string; readonly why: string };
}

export const ENGINE_ERROR_COPY = {
  ...SAAS_ERROR_COPY,
  REQUIRED_SOURCE_UNAVAILABLE: {
    title: '当前来源无法覆盖计划', why: '部分必要来源不可用或无法核实覆盖范围。', next: '查看受影响的市场与来源，调整计划后重新确认。',
    en: { title: 'Source coverage is incomplete', why: 'Required sources are unavailable or their coverage could not be verified.', next: 'Check the affected markets and sources before confirming the revised plan.' },
  },
  SOURCE_SCOPE_UNPROVEN: {
    title: '当前来源无法覆盖计划', why: '部分必要来源不可用或无法核实覆盖范围。', next: '查看受影响的市场与来源，调整计划后重新确认。',
    en: { title: 'Source coverage is incomplete', why: 'Required sources are unavailable or their coverage could not be verified.', next: 'Check the affected markets and sources before confirming the revised plan.' },
  },
  PLAN_SCOPE_CHANGED: {
    title: '需要重新核对计划', why: '计划内容、版本或确认依据已失效。', next: '刷新计划，核对范围后请有权限的同事确认。',
    en: { title: 'Review the plan again', why: 'The plan or its confirmation is no longer valid.', next: 'Refresh the scope and ask an authorized colleague to confirm it.' },
  },
  CONFIRMATION_STALE: {
    title: '需要重新核对计划', why: '计划内容、版本或确认依据已失效。', next: '刷新计划，核对范围后请有权限的同事确认。',
    en: { title: 'Review the plan again', why: 'The plan or its confirmation is no longer valid.', next: 'Refresh the scope and ask an authorized colleague to confirm it.' },
  },
  CONFIRMATION_CHAIN_INVALID: {
    title: '需要重新核对计划', why: '计划内容、版本或确认依据已失效。', next: '刷新计划，核对范围后请有权限的同事确认。',
    en: { title: 'Review the plan again', why: 'The plan or its confirmation is no longer valid.', next: 'Refresh the scope and ask an authorized colleague to confirm it.' },
  },
  CONFIRMATION_REQUIRED: {
    title: '需要重新核对计划', why: '计划内容、版本或确认依据已失效。', next: '刷新计划，核对范围后请有权限的同事确认。',
    en: { title: 'Review the plan again', why: 'The plan or its confirmation is no longer valid.', next: 'Refresh the scope and ask an authorized colleague to confirm it.' },
  },
  INVALID_PLAN: {
    title: '需要重新核对计划', why: '计划内容、版本或确认依据已失效。', next: '刷新计划，核对范围后请有权限的同事确认。',
    en: { title: 'Review the plan again', why: 'The plan or its confirmation is no longer valid.', next: 'Refresh the scope and ask an authorized colleague to confirm it.' },
  },
  ICP_SNAPSHOT_INVALID: {
    title: '需要重新核对计划', why: '计划内容、版本或确认依据已失效。', next: '刷新计划，核对范围后请有权限的同事确认。',
    en: { title: 'Review the plan again', why: 'The plan or its confirmation is no longer valid.', next: 'Refresh the scope and ask an authorized colleague to confirm it.' },
  },
  ICP_PRODUCT_SCOPE_INVALIDATED: {
    title: '画像依据已变化', why: '产品、市场或相关资料与计划不再一致。', next: '核对画像和资料，更新计划后再确认。',
    en: { title: 'Profile information changed', why: 'The products, markets or source documents no longer match the plan.', next: 'Review the profile and documents before confirming a revised plan.' },
  },
  ICP_DOCUMENT_SOURCE_STALE: {
    title: '画像依据已变化', why: '产品、市场或相关资料与计划不再一致。', next: '核对画像和资料，更新计划后再确认。',
    en: { title: 'Profile information changed', why: 'The products, markets or source documents no longer match the plan.', next: 'Review the profile and documents before confirming a revised plan.' },
  },
  ICP_MARKET_SCOPE_CHANGED: {
    title: '画像依据已变化', why: '产品、市场或相关资料与计划不再一致。', next: '核对画像和资料，更新计划后再确认。',
    en: { title: 'Profile information changed', why: 'The products, markets or source documents no longer match the plan.', next: 'Review the profile and documents before confirming a revised plan.' },
  },
  EXECUTION_COST_UNPROVEN: {
    title: '暂时无法核实执行条件', why: '授权、费用或来源库存尚未核实。', next: '稍后查看原任务状态，避免重复发起。',
    en: { title: 'Execution checks are unavailable', why: 'Authorization, cost or source inventory could not be verified.', next: 'Check the original task later to avoid a duplicate request.' },
  },
  SOURCE_INVENTORY_UNKNOWN: {
    title: '暂时无法核实执行条件', why: '授权、费用或来源库存尚未核实。', next: '稍后查看原任务状态，避免重复发起。',
    en: { title: 'Execution checks are unavailable', why: 'Authorization, cost or source inventory could not be verified.', next: 'Check the original task later to avoid a duplicate request.' },
  },
  MANAGED_ADMISSION_UNAVAILABLE: {
    title: '暂时无法核实执行条件', why: '授权、费用或来源库存尚未核实。', next: '稍后查看原任务状态，避免重复发起。',
    en: { title: 'Execution checks are unavailable', why: 'Authorization, cost or source inventory could not be verified.', next: 'Check the original task later to avoid a duplicate request.' },
  },
  CONFIRMATION_BINDING_CONFLICT: {
    title: '操作与原请求不一致', why: '该操作编号已经关联其他请求。', next: '返回原任务核对进度。',
    en: { title: 'Request mismatch', why: 'This attempt is already linked to a different request.', next: 'Check the original task for its status.' },
  },
  DISCOVERY_ATTEMPT_REQUEST_CONFLICT: {
    title: '操作与原请求不一致', why: '该操作编号已经关联其他请求。', next: '返回原任务核对进度。',
    en: { title: 'Request mismatch', why: 'This attempt is already linked to a different request.', next: 'Check the original task for its status.' },
  },
  IMAGE_REVIEW_INVALID: {
    title: '无法提交核验', why: '核验依据或状态不匹配。', next: '请刷新联系人状态，核对后再操作。',
    en: { title: 'Cannot submit review', why: 'The evidence or status is inconsistent.', next: 'Refresh Contacts and check the current status before proceeding.' },
  },
  IMAGE_REVIEW_FORBIDDEN: {
    title: '没有核验权限', why: '需要管理员或当前线索的负责人处理。', next: '请刷新联系人状态，核对后再操作。',
    en: { title: 'Review not allowed', why: 'Only the administrator or the assigned owner can review this contact.', next: 'Refresh Contacts and check the current status before proceeding.' },
  },
  IMAGE_CONTACT_NOT_FOUND: {
    title: '未找到可核验的渠道', why: '此渠道已更新或不可见。', next: '请刷新联系人状态，核对后再操作。',
    en: { title: 'Contact unavailable', why: 'This channel changed or is no longer visible.', next: 'Refresh Contacts and check the current status before proceeding.' },
  },
  IMAGE_REVIEW_CONFLICT: {
    title: '渠道状态已变化', why: '此渠道可能已由其他人核验。', next: '请刷新联系人状态，核对后再操作。',
    en: { title: 'Contact changed', why: 'Another reviewer may have changed this contact.', next: 'Refresh Contacts and check the current status before proceeding.' },
  },
  TOKEN_SCOPE_INVALID: {
    title: '本次授权不可用', why: '操作与授权范围不符。', next: '请刷新联系人状态，核对后再操作。',
    en: { title: 'Authorization unavailable', why: 'The action is outside the granted scope.', next: 'Refresh Contacts and check the current status before proceeding.' },
  },
  IMAGE_REVIEW_UNCERTAIN: {
    title: '尚未确认保存结果', why: '未收到完整的核验结果。', next: '请刷新联系人状态，核对后再操作。',
    en: { title: 'Review result unknown', why: 'The response was incomplete.', next: 'Refresh Contacts and check the current status before proceeding.' },
  },
  UNKNOWN: {
    title: '操作没有成功',
    why: '系统暂时无法完成请求。',
    next: '请稍后重试。若问题持续，请提供错误码并联系平台支持。',
    en: {
      title: 'The operation could not be completed',
      why: 'The system could not complete the request.',
      next: 'Try again later. If the problem persists, share the error code with support.',
    },
  },
  UPSTREAM_AUTH_REJECTED: {
    title: '服务授权校验暂未通过',
    why: '获客引擎拒绝了平台的服务凭据。',
    next: '请联系平台运营检查服务授权。已有执行结果未确认时，先查询原操作。',
    en: {
      title: 'Service authorization could not be verified',
      why: 'The acquisition engine rejected the platform’s service credentials.',
      next: 'Ask platform support to check service authorization. Check the original operation if its result is still unconfirmed.',
    },
  },
  SCOPE_REQUIRED: {
    title: '此操作需要额外的引擎权限',
    why: '获客引擎拒绝了当前请求的权限范围。',
    next: '请联系平台运营检查当前角色的引擎权限。',
    en: {
      title: 'This action requires additional engine permissions',
      why: 'The acquisition engine denied the current permission scope.',
      next: 'Ask platform support to review the engine permissions for your role.',
    },
  },
  COMPLIANCE_DECLARATION_RETIRED: {
    title: '工作空间合规声明已改为只读',
    why: '平台统一提供数据处理的合法依据。',
    next: '可在合规设置中查看平台依据和历史声明。',
    en: {
      title: 'Workspace compliance declarations are now read-only',
      why: 'The platform provides the lawful basis for data processing.',
      next: 'Open compliance settings to view the platform’s lawful basis and past declarations.',
    },
  },
  GONE: {
    title: '此功能已停用',
    why: '当前请求使用的入口已退役。',
    next: '刷新页面，使用当前可用的入口。',
    en: {
      title: 'This feature has been retired',
      why: 'The requested endpoint is no longer available.',
      next: 'Refresh the page and use the current entry point.',
    },
  },
  SERVICE_UNAVAILABLE: {
    title: '服务暂不可用',
    why: '服务现在无法完成请求。',
    next: '请稍后重试。若问题持续，请联系平台支持。',
    en: {
      title: 'Service temporarily unavailable',
      why: 'The service cannot complete the request right now.',
      next: 'Try again later. Contact support if the problem persists.',
    },
  },
  INVALID_BODY: {
    title: '请求体不是合法 JSON',
    why: '系统无法解析提交的内容。',
    next: '检查请求体格式后再提交。',
    en: {
      title: 'The request body is not valid JSON',
      why: 'The submitted content could not be parsed.',
      next: 'Check the request body format and submit it again.',
    },
  },
  OPS_CAMPAIGN_METRICS_INVALID_FILTERS: {
    title: '运营指标查询条件有误',
    why: '开始和结束时间必须使用 ISO 格式，开始时间须早于结束时间，查询跨度最长为 365 天。工作空间 ID 必须为 UUID。',
    next: '修正查询条件后重试。',
    en: {
      title: 'Invalid operations metrics filters',
      why: 'Use ISO timestamps with a start before the end, a range of at most 365 days, and a UUID for the workspace ID.',
      next: 'Correct the filters and try again.',
    },
  },
  AUTH_FAILED: {
    title: '邮箱或密码不正确',
    why: '平台无法验证提交的登录凭据。',
    next: '检查邮箱和密码后重试。',
    en: {
      title: 'Incorrect email or password',
      why: 'The platform could not verify the credentials.',
      next: 'Check your email and password and try again.',
    },
  },
  OPS_AUTH_REQUIRED: {
    title: '请登录运营台',
    why: '运营台需要有效的运营会话。',
    next: '登录运营台后重试。',
    en: {
      title: 'Sign in to the operations console',
      why: 'The operations console requires a valid operator session.',
      next: 'Sign in to the operations console and try again.',
    },
  },
  OPS_BAD_CREDENTIALS: {
    title: '运营账号的邮箱或密码不正确',
    why: '平台无法验证提交的运营账号凭据。',
    next: '检查运营账号的邮箱和密码后重试。',
    en: {
      title: 'Incorrect operator email or password',
      why: 'The platform could not verify the operator credentials.',
      next: 'Check your operator email and password and try again.',
    },
  },
  CAMPAIGN_PLAN_INVALID: {
    title: '计划未通过校验',
    why: '部分计划字段不符合要求。',
    next: '检查计划中的字段后再次提交。',
    en: {
      title: 'The plan did not pass validation',
      why: 'Some plan fields do not meet the requirements.',
      next: 'Check the plan fields and submit it again.',
    },
  },
  PROFILE_SUGGESTION_STALE: {
    title: '档案已变更',
    why: '这条建议基于较早的档案版本。',
    next: '刷新档案后重新提交。审核时可以驳回旧建议。',
    en: {
      title: 'The profile has changed',
      why: 'This suggestion uses an earlier profile version.',
      next: 'Refresh the profile and submit again. Reviewers can reject the earlier suggestion.',
    },
  },
  PROFILE_SUGGESTION_ALREADY_REVIEWED: {
    title: '这条建议已处理',
    why: '这条建议已被批准或驳回。',
    next: '刷新待审列表。',
    en: {
      title: 'This suggestion has been reviewed',
      why: 'It has already been approved or rejected.',
      next: 'Refresh the list of pending suggestions.',
    },
  },
  COMPANY_NOT_EDITABLE: {
    title: '当前档案无法编辑',
    why: '只有草稿档案支持编辑和应用修改建议。',
    next: '刷新后查看档案状态。管理员可以驳回待审建议。',
    en: {
      title: 'This profile cannot be edited',
      why: 'Only draft profiles support edits and suggested changes.',
      next: 'Refresh to check the profile status. Administrators can reject pending suggestions.',
    },
  },
  SUPPRESSED: {
    title: '该对象在禁联名单中,不能继续操作',
    why: '退订、投诉或删除请求过的对象,任何对外动作前都会被拦下,这是合规红线。',
    next: '如认为禁联记录有误，请联系管理员核查。',
    en: {
      title: "This contact is on the do-not-contact list",
      why: "Unsubscribes, complaints or erasure requests are blocked before any outbound action — a hard compliance rule.",
      next: "If you believe the do-not-contact record is incorrect, ask an admin to review it.",
    },
  },
  SUPPRESSED_CONTACT_UNREACHABLE: {
    title: '当前联系不上这家公司',
    why: '系统没有找到可用的公司级联系路径(官网联系页/表单等)。',
    next: '可先判断其他线索;该公司补充联系路径后会重新参与评分。',
    en: {
      title: "We cannot reach this company right now",
      why: "No usable company-level contact path (contact page or form) was found.",
      next: "Judge other leads first; this company re-enters scoring once a contact path is found.",
    },
  },
  CONTACT_DISCOVERY_SCOPE_MISMATCH: {
    title: '本次找人的产品或画像已变更',
    why: '当前买家、画像或已确认的产品与这份任务不一致，无法确定应找哪个岗位。',
    next: '刷新买家详情，核对产品和画像，再从对应任务发起找人。',
    en: {
      title: 'The product or buyer profile has changed',
      why: 'The buyer, profile or confirmed product no longer matches this task.',
      next: 'Refresh the buyer details, check the product and profile, then retry from the matching task.',
    },
  },
  CONTACT_DISCOVERY_LAWFUL_BASIS_REQUIRED: {
    title: '发现决策人前需要先声明合法性依据',
    why: '具名联系人属于个人数据,引擎要求每次发现都带上明确的合法性基础(GDPR Art.6),并留下可审计的依据引用。',
    next: '在「发现联系人」弹窗里选择合法性依据、填写依据引用后重试;操作没有写入任何数据。',
    en: {
      title: "Declare a lawful basis before discovering decision makers",
      why: "Named contacts are personal data; each discovery needs an explicit lawful basis (GDPR Art.6) with an auditable reference.",
      next: "Pick a lawful basis and reference in the discovery dialog, then retry; nothing was written.",
    },
  },
  NO_DOMAIN: {
    title: '这家公司没有可用于推断的域名',
    why: '邮箱猜测需要公司域名来学习邮箱格式;没有域名时引擎不会凭空猜测。',
    next: '先在公司档案里补齐官网域名,再回来猜邮箱。',
    en: {
      title: "This company has no domain to infer from",
      why: "E-mail guessing needs a company domain to learn the address pattern; the engine never invents one.",
      next: "Add the website domain in the company profile first, then guess addresses here.",
    },
  },
  NO_PROVIDER: {
    title: '所需的数据源还没有启用',
    why: '引擎没有找到可用的数据源(联系人发现或邮箱验证),因此没有发起任何外部调用。',
    next: '联系运营启用对应的数据源后重试。',
    en: {
      title: "The required data source is not enabled",
      why: "No data source was available (contact discovery or e-mail verification), so no external call was made.",
      next: "Ask operations to enable the matching data source, then retry.",
    },
  },
  STORAGE_RIGHTS_NOT_GRANTED: {
    title: '缺少该线索的数据使用授权',
    why: '交付这条线索需要保存对方公开信息,但当前工作空间的数据授权未覆盖。',
    next: '请联系管理员确认数据使用授权范围。',
    en: {
      title: "This lead lacks a data-use authorization",
      why: "Delivering this lead requires storing public information, which the current workspace authorization does not cover.",
      next: "Ask an admin to confirm the scope of the data-use authorization.",
    },
  },
  SANCTIONS_HOLD_UNRESOLVED: {
    title: '该线索命中制裁名单,待合规核验',
    why: '制裁名单命中必须由管理员人工核验后才能放行,系统不能自动跳过。',
    next: '管理员可到线索详情中完成合规复核。',
    en: {
      title: "This lead hit the sanctions list and awaits compliance review",
      why: "Sanctions hits must be cleared by a human admin; the system cannot skip them.",
      next: "An admin can complete the compliance review in the lead details.",
    },
  },
  CONFLICT: {
    title: '操作冲突,请刷新后重试',
    why: '这条数据刚被其他操作修改过,当前操作基于的是旧状态。',
    next: '刷新页面查看最新状态后再次尝试。',
    en: {
      title: "The operation conflicted — refresh and retry",
      why: "Another action just changed this record, so this operation was based on a stale state.",
      next: "Refresh to see the latest state, then try again.",
    },
  },
  INVALID_STATE: {
    title: '当前状态不允许这个操作',
    why: '该线索/任务所处阶段与操作不匹配。',
    next: '刷新页面确认当前状态;若持续出现请联系运营。',
    en: {
      title: "The current state does not allow this action",
      why: "The lead or task is in a stage that does not match this operation.",
      next: "Refresh to confirm the current state; contact operations if it persists.",
    },
  },
  REASON_CODE_REQUIRED: {
    title: '请先选择原因',
    why: '「暂不跟进」必须留下原因,系统用它改进后续推荐质量。',
    next: '在弹出的原因选项中选择最接近的一项。',
    en: {
      title: "Choose a reason first",
      why: "'Not following up' requires a reason; the system uses it to improve future recommendations.",
      next: "Pick the closest option in the reason dialog.",
    },
  },
  UNDERSTANDING_IN_PROGRESS: {
    title: '企业画像正在解析中，暂时无法重算',
    why: '当前档案仍有进行中的企业理解任务，需等待本轮完成后再触发重算。',
    next: '请稍候刷新页面，待解析完成后再次点击重算。',
    en: {
      title: 'Company profile analysis is currently running',
      why: 'An understanding task is still in progress for this company profile.',
      next: 'Wait for the current run to finish, refresh the page, and retry recomputation.',
    },
  },
  INVALID_REASON_CODE: {
    title: '原因选项无效',
    why: '提交的原因不在可选范围。',
    next: '重新从列表中选择。',
    en: {
      title: "The reason option is invalid",
      why: "The submitted reason is outside the allowed options.",
      next: "Choose again from the list.",
    },
  },
  VALIDATION_ERROR: {
    title: '填写内容有误',
    why: '部分字段不符合要求。',
    next: '按页面提示修正标红的字段后重试。',
    en: {
      title: "Some fields need fixing",
      why: "One or more fields do not meet the requirements.",
      next: "Correct the highlighted fields as prompted and retry.",
    },
  },
  NOT_FOUND: {
    title: '内容不存在或没有权限',
    why: '可能已被删除,或不属于当前工作空间。',
    next: '返回列表;若链接来自他人,请确认已加入对应工作空间。',
    en: {
      title: "Not found, or you lack access",
      why: "It may have been deleted, or it belongs to another workspace.",
      next: "Go back to the list; if the link came from someone else, confirm you joined the right workspace.",
    },
  },
  RUNTIME_ADMISSION_CLOSED: {
    title: '获客服务暂时无法接受新的操作',
    why: '服务当前已暂停接收新的操作请求。',
    next: '请稍后重试。如果仍失败，请联系平台支持。',
    en: {
      title: 'The acquisition service cannot accept new actions right now',
      why: 'The service has paused admission of new actions.',
      next: 'Try again later. If the problem persists, contact platform support.',
    },
  },

  MODEL_UPSTREAM_UNUSABLE: {
    title: '系统服务暂时不可用',
    why: '上游服务暂时故障,与你的操作无关。',
    next: '稍后重试;持续失败请联系运营。',
    en: {
      title: "A system service is temporarily unavailable",
      why: "An upstream service is failing; this is unrelated to your input.",
      next: "Retry later; contact operations if it persists.",
    },
  },
  BUYER_NOT_ELIGIBLE: {
    title: '请重新确认买家核实状态',
    why: '当前核实依据或交付名单无法确认这家企业符合操作条件。',
    next: '刷新线索，确认买家已核实且仍在交付名单内，再继续操作。',
    en: {
      title: 'Check buyer verification',
      why: 'The current evidence or delivery list does not confirm that this company is eligible.',
      next: 'Refresh the lead and confirm that the buyer is verified and still on the delivery list.',
    },
  },
  OUTREACH_DRAFT_PRODUCT_EVIDENCE_MISSING: {
    title: '缺少已核准的产品资料',
    why: '当前产品范围内没有足够的已核准事实来撰写开发信。',
    next: '请核对产品范围，补充并确认相应的产品资料后再生成草稿。',
    en: {
      title: 'Verified product facts are missing',
      why: 'There are too few approved facts about the selected products to write a draft.',
      next: 'Check the product selection and add or confirm the relevant product facts before drafting.',
    },
  },
  OUTREACH_DRAFT_LEAD_NOT_ACCEPTED: {
    title: '这条线索还不能生成开发信草稿',
    why: '草稿只对已接受的线索生成;当前线索还没被接受。',
    next: '先在「待判断」里接受这条线索,再回来生成草稿。',
    en: {
      title: "A first-contact draft needs an accepted lead",
      why: "Drafts are generated only for accepted leads; this lead has not been accepted yet.",
      next: "Accept the lead in 'To review' first, then come back to draft.",
    },
  },
  OUTREACH_DRAFT_UNGROUNDED: {
    title: '这版草稿没有通过事实校验',
    why: '模型引用了未提供的公司事实,系统已丢弃这版草稿,没有存进线索。',
    next: '重新生成一版;若反复出现请联系运营检查模型输出。',
    en: {
      title: "This draft failed fact grounding",
      why: "The model referenced company facts that were not provided; the draft was discarded and not saved to the lead.",
      next: "Regenerate a draft; if it keeps happening, contact operations to check model output.",
    },
  },
  OUTREACH_DRAFT_VERSION_CONFLICT: {
    title: '草稿版本冲突',
    why: '同一线索的草稿刚被另一个请求更新过,本次版本号落空。',
    next: '刷新后重新生成。',
    en: {
      title: "Draft version conflict",
      why: "The draft for this lead was just updated by another request; this version number is stale.",
      next: "Refresh and regenerate.",
    },
  },
  // ── P5 补表：租户/引导/档案高频码（设计 2026-11-08-p5-user-loop §5.4）──────────
  NO_APPROVED_CLAIMS: {
    title: '还没有已确认的企业事实，暂时无法生成买家画像',
    why: '买家画像只能建立在你确认过的企业事实上，系统不会凭空生成。',
    next: '到「公司档案 → 企业事实」确认至少一条；没有待确认事实时，先用「从档案生成事实草稿」补齐。',
    en: {
      title: "No confirmed company facts yet, so a buyer profile cannot be generated",
      why: "Profiles can only build on facts you confirmed; the system never invents them.",
      next: "Confirm at least one fact under Company profile → Facts; if none are pending, use 'Generate fact drafts from profile' first.",
    },
  },
  AUTH_REQUIRED: {
    title: '登录已过期',
    why: '你的登录状态已失效——这是为了保护账号安全，不是操作出错。',
    next: '重新登录即可继续；未保存的草稿会保留。',
    en: {
      title: "Your session has expired",
      why: "Your sign-in state is no longer valid — this protects your account and is not an error of your operation.",
      next: "Sign in again to continue; unsaved drafts are kept.",
    },
  },
  SESSION_EXPIRED: {
    title: '登录已过期',
    why: '你的登录状态已失效——这是为了保护账号安全，不是操作出错。',
    next: '重新登录即可继续；未保存的草稿会保留。',
    en: {
      title: "Your session has expired",
      why: "Your sign-in state is no longer valid — this protects your account and is not an error of your operation.",
      next: "Sign in again to continue; unsaved drafts are kept.",
    },
  },
  WORKSPACE_DISABLED: {
    title: '当前工作空间已停用',
    why: '空间被停用或归档后，所有读写都会暂停（数据仍保留）。',
    next: '联系运营确认原因并恢复；恢复后刷新页面继续。',
    en: {
      title: "This workspace is disabled",
      why: "A disabled or archived workspace pauses all reads and writes (data is kept).",
      next: "Ask operations for the reason and to restore it; refresh once restored.",
    },
  },
  ONBOARDING_INCOMPLETE: {
    title: '先完成建档向导',
    why: '公司信息与主营产品是后续能力的基础，完成向导前业务功能暂不开放。',
    next: '按页面引导完成建档（公司、产品、目标市场）。',
    en: {
      title: "Finish the setup wizard first",
      why: "Company information and products are the base for everything else; business features stay closed until the wizard is complete.",
      next: "Complete the guided setup (company, products, target markets).",
    },
  },
  ONBOARDING_UNDERSTANDING_IN_PROGRESS: {
    title: '官网还在理解中',
    why: '系统正在阅读企业官网，理解结束前写入信息会被稍后的结果覆盖。',
    next: '等预览结果出现后再勾选确认；通常只需要 1–3 分钟。',
    en: {
      title: "Your website is still being read",
      why: "We are still reading the company website; details written now would be overwritten when it finishes.",
      next: "Confirm once the preview appears — it usually takes 1–3 minutes.",
    },
  },
  ONBOARDING_FACTS_NOT_ALLOWED: {
    title: '当前档案状态不能完成建档',
    why: '档案已进入不可编辑的状态（例如正在理解或已生效）。',
    next: '刷新页面查看最新状态；如仍失败，请到公司档案页处理或联系运营。',
    en: {
      title: "The profile cannot take these details right now",
      why: "The profile is in a state that is not editable (for example, still being read or already active).",
      next: "Refresh to see the latest state; if it persists, use the company profile page or contact operations.",
    },
  },
  UNKNOWN_INDUSTRY_CODE: {
    title: '所选行业不在行业词表中',
    why: '行业使用受控词表，客户端提交了词表之外的代码。',
    next: '刷新页面后重新选择行业；若仍失败请联系运营。',
    en: {
      title: "That industry is not in the list",
      why: "Industry uses a controlled list; the submitted code is not part of it.",
      next: "Refresh and pick the industry again; contact operations if it keeps failing.",
    },
  },
  INVALID_CONTENT: {
    title: '提交内容需要修改',
    why: '提交的文字里含有不支持的字符或格式（例如 HTML 标签、脚本片段）。',
    next: '去掉尖括号或代码片段后重试；若反复出现请联系运营。',
    en: {
      title: "Some of the submitted text needs changing",
      why: "The text contains unsupported characters or markup such as HTML tags or script snippets.",
      next: "Remove angle brackets or code-like fragments and retry; contact operations if it keeps failing.",
    },
  },
  RATE_LIMITED: {
    title: '操作太频繁，请稍后再试',
    why: '登录与敏感操作有频率限制，用于保护账号安全。',
    next: '等待几分钟后重试；反复出现请联系运营。',
    en: {
      title: "Too many attempts — try again shortly",
      why: "Sign-in and sensitive actions are rate limited to protect the account.",
      next: "Wait a few minutes and retry; contact operations if it keeps happening.",
    },
  },
  EMAIL_TAKEN: {
    title: '该邮箱已注册',
    why: '同一邮箱只能注册一个账号。',
    next: '直接登录；忘记密码请走重置流程。',
    en: {
      title: "This e-mail is already registered",
      why: "One e-mail can only hold one account.",
      next: "Sign in instead; use the reset flow if you forgot the password.",
    },
  },
  SANCTIONS_LIST_STALE: {
    title: '合规筛查暂停，暂时不能接受这条线索',
    why: '合规核查用的制裁名单数据已超过更新时限（或名单源异常），筛查不能自动放行——这是合规保护，不是你的操作有问题。',
    next: '名单刷新后会自动恢复；请联系运营确认刷新进度，稍后再来接受这条线索。',
    en: {
      title: "Compliance screening is paused for this lead",
      why: "The sanctions list used for compliance checks is past its refresh deadline (or a list source is failing), so screening cannot auto-approve — this is a compliance safeguard, not a mistake on your side.",
      next: "It recovers automatically once the list refreshes; ask operations for the refresh status and retry later.",
    },
  },
  COMPANY_WORKSPACE_EXISTS: {
    title: '贵司已开通工作空间',
    why: '该企业已注册过工作空间。按「一企一空间」原则，同一企业只有一个工作空间，同事通过邀请加入，不再重复开通。',
    next: '请联系贵司管理员在「设置 → 成员」生成邀请链接；若这不是贵司的工作空间，请联系运营处理。',
    en: {
      title: "Your company already has a workspace",
      why: "This company already opened a workspace. One company keeps exactly one workspace; colleagues join via invitation instead of re-registering.",
      next: "Ask your company admin for an invite link (Settings → Members); if this isn't your company's workspace, contact operations.",
    },
  },
  ALREADY_MEMBER: {
    title: '该用户已是工作空间成员',
    why: '邀请的对象已经在成员列表里。',
    next: '到「设置 → 成员」查看现有成员，无需重复邀请。',
    en: {
      title: "This user is already a workspace member",
      why: "The invitee is already on the member list.",
      next: "Check existing members under Settings → Members; no new invite is needed.",
    },
  },
  FORBIDDEN: {
    title: '当前账号没有执行这一步的权限',
    why: '该操作只对工作空间管理员开放。',
    next: '请管理员完成该操作，或请管理员调整你的角色。',
    en: {
      title: "Your account lacks permission for this step",
      why: "This action is limited to workspace admins.",
      next: "Ask an admin to perform it, or to adjust your role.",
    },
  },
  WRITE_NOT_ALLOWED: {
    title: '该运营写入已被拒绝',
    why: '写入操作未登记，或操作员身份无效。',
    next: '请联系平台运营核对写入权限。',
    en: {
      title: 'This operations write was denied',
      why: 'The write is not registered, or the operator identity is invalid.',
      next: 'Contact platform operations to verify write access.',
    },
  },
  NOT_A_MEMBER: {
    title: '你已不在该工作空间',
    why: '成员资格被移除后，原会话立即失效。',
    next: '重新登录；若应保留权限，请联系工作空间管理员重新邀请。',
    en: {
      title: "You are no longer in this workspace",
      why: "Membership removal invalidates the existing session immediately.",
      next: "Sign in again; if you should keep access, ask the workspace admin to re-invite you.",
    },
  },
  LAST_ADMIN: {
    title: '至少保留一名管理员',
    why: '退出、移除或降级最后一名管理员会让工作空间无人可管理。',
    next: '先把另一位成员设为管理员，再执行本次操作。',
    en: {
      title: 'Keep at least one admin',
      why: 'Having the last admin leave, or removing or demoting them, leaves the workspace unmanageable.',
      next: 'Make another member an admin first, then repeat this action.',
    },
  },
  LAST_MEMBER: {
    title: '你是最后一名成员，暂时不能退出',
    why: '每个工作空间至少需要保留一名成员，避免空间无人维护。',
    next: '请先邀请同事并移交管理权限后再退出。如需整空间注销，请联系平台运营。',
    en: {
      title: 'You are the last member and cannot leave',
      why: 'Every workspace must keep at least one active member so it is not left unmanaged.',
      next: 'Invite a colleague and hand over admin access before leaving. To close the workspace, contact platform operations.',
    },
  },
  TASK_NOT_FOUND: {
    title: '找不到这条挖掘任务',
    why: '该任务可能已被删除，或不属于当前工作空间。',
    next: '返回挖掘任务列表刷新查看；如链接来自他人，请确认已切换到对应工作空间。',
    en: {
      title: 'Prospecting task not found',
      why: 'This task may have been deleted or belongs to another workspace.',
      next: 'Return to the tasks list and refresh; if someone shared the link, confirm you are in the right workspace.',
    },
  },
  TASK_ARCHIVED: {
    title: '该挖掘任务已归档',
    why: '已归档的任务为只读留档状态，不能再次发起执行或恢复运行。',
    next: '如需继续挖掘同类买家，请新建一条挖掘任务。',
    en: {
      title: 'This prospecting task is archived',
      why: 'Archived tasks are kept for reference only and cannot be started or resumed.',
      next: 'Create a new prospecting task if you want to continue finding similar buyers.',
    },
  },
  VERSION_CONFLICT: {
    title: '这条内容刚被更新过',
    why: '你看到的是旧版本，系统拒绝用旧内容覆盖新内容。',
    next: '刷新页面查看最新内容后重新操作。',
    en: {
      title: "This content was just updated",
      why: "You are looking at an older version; the system refuses to overwrite newer content with it.",
      next: "Refresh to see the latest content, then redo the action.",
    },
  },
  IDEMPOTENCY_CONFLICT: {
    title: '这次操作使用了不同的提交内容',
    why: '系统已为这次操作记录过另一份提交。',
    next: '核对原操作记录。如果仍失败，请联系平台支持。',
    en: {
      title: 'The request differs from an earlier submission',
      why: 'The system already recorded different input for this operation.',
      next: 'Review the original operation. If the problem persists, contact platform support.',
    },
  },
  UNDERSTANDING_WEBSITE_REQUIRED: {
    title: '先补充公司官网',
    why: '企业理解需要从官网抓取内容，没有官网时不会启动。',
    next: '在「公司档案」补齐官网后重试；也可以先用「从档案生成事实草稿」继续。',
    en: {
      title: "Add the company website first",
      why: "Company understanding reads the website; it does not start without one.",
      next: "Add the website under Company profile and retry; you can also continue with 'Generate fact drafts from profile'.",
    },
  },
  UNDERSTANDING_ALREADY_PENDING: {
    title: '企业理解已在进行中',
    why: '同一家公司的理解任务已在排队或执行。',
    next: '稍后刷新公司档案查看进度。',
    en: {
      title: "Company understanding is already in progress",
      why: "The understanding task for this company is queued or executing.",
      next: "Refresh the company profile shortly to check progress.",
    },
  },
  UNDERSTANDING_RETRY_NOT_ALLOWED: {
    title: '当前状态不能重新理解',
    why: '只有草稿状态的档案可以启动或重试理解。',
    next: '刷新页面确认档案状态；已完成理解则无需重试。',
    en: {
      title: "The current state cannot be re-understood",
      why: "Only draft profiles can start or retry understanding.",
      next: "Refresh to confirm the profile state; a finished profile needs no retry.",
    },
  },
  COMPANY_NOT_DELETABLE: {
    title: '只有草稿档案可以删除',
    why: '已进入理解或已可用的档案被下游引用，不能直接删除。',
    next: '如需停用请联系运营处理。',
    en: {
      title: "Only draft profiles can be deleted",
      why: "A profile that entered understanding or is already usable is referenced downstream and cannot be deleted directly.",
      next: "Contact operations if you need it disabled.",
    },
  },
  INVALID_URL: {
    title: '这个网址不可用',
    why: '只接受可公开访问的 http/https 地址；内网地址或无法解析的域名会被拒绝。',
    next: '填写公司官网首页地址（例如 https://example.com）后重试。',
    en: {
      title: "This URL is not usable",
      why: "Only publicly reachable http/https addresses are accepted; intranet hosts or unresolvable domains are rejected.",
      next: "Enter the company's homepage (for example https://example.com) and retry.",
    },
  },
  INVITE_INVALID: {
    title: '邀请链接无效或已过期',
    why: '邀请已被使用、撤销或超过有效期。',
    next: '请管理员重新发送邀请。',
    en: {
      title: "The invite link is invalid or expired",
      why: "The invite was used, revoked, or has expired.",
      next: "Ask an admin to send a new invite.",
    },
  },
  SANCTIONS_CONFIRMED_IMMUTABLE: {
    title: '已确认的制裁命中不可直接解除',
    why: '真命中结论只能经更高层级的人工合规流程变更。',
    next: '联系运营走合规升级流程。',
    en: {
      title: "Confirmed sanctions hits cannot be cleared directly",
      why: "A true-hit conclusion can only be changed through the higher-level human compliance process.",
      next: "Contact operations to start the compliance escalation.",
    },
  },
  INTERNAL: {
    title: '系统出了点问题，操作没有完成',
    why: '服务端遇到未预期的错误，与你的输入无关。',
    next: '请重试；若反复出现，请复制「技术详情」联系运营。',
    en: {
      title: "Something went wrong and the action did not complete",
      why: "The server hit an unexpected error unrelated to your input.",
      next: "Retry; if it keeps happening, copy the technical details and contact operations.",
    },
  },
  // ── M2 步 10：商机域（QGO/SAO/Outcome）────────────────────────────────────
  QGO_EVIDENCE_REQUIRED: {
    title: '提升为商机需要需求或时机证据',
    why: '商机必须有至少一条支撑证据（客户回复、采购页、招标命中、海关信号等）和明确的下一步，避免把「只是匹配」当成商机。',
    next: '在提升表单里补充证据链接或说明，并填写下一步动作后重试。',
    en: {
      title: "Promoting to an opportunity needs demand or timing evidence",
      why: "An opportunity requires at least one supporting evidence item (customer reply, procurement page, tender hit, customs signal…) and a clear next step, so a mere match is not treated as an opportunity.",
      next: "Add an evidence link or note and a next step in the promotion form, then retry.",
    },
  },
  LEAD_NOT_QUALIFIED: {
    title: '只有已接受的线索才能提升为商机',
    why: '机器候选还不是线索——先在「买家线索」里接受它，系统才会留下可追溯的接受记录（LeadQualified）。',
    next: '到「买家线索」接受这条线索，再回来提升为商机。',
    en: {
      title: "Only accepted leads can become opportunities",
      why: "Machine candidates are not leads yet — accept the lead under 'Buyer leads' first so the acceptance is recorded (LeadQualified).",
      next: "Accept this lead under 'Buyer leads', then promote it again.",
    },
  },
  INVALID_OUTCOME: {
    title: '结果类型不在允许范围',
    why: '商机结果只接受固定选项：已回复 / 已约会议 / 已报价 / 赢单 / 丢单 / 无响应 / 不合格。',
    next: '从下拉列表选择一项结果后重试。',
    en: {
      title: "This outcome type is not allowed",
      why: "Outcomes accept a fixed set: replied / meeting booked / quote sent / won / lost / no response / disqualified.",
      next: "Pick one from the list and retry.",
    },
  },
  // ── 第 5 章 P4：触达发送门（法域同意 / 执行授权 / 控制面）─────────────────
  JURISDICTION_CONSENT_REQUIRED: {
    title: '该收件人所在国家要求事先同意',
    why: '德国/奥地利法律要求对电子邮件广告取得事先明示同意，这位收件人目前没有同意记录。',
    next: '补充同意记录（表单/展会 opt-in）后再发送，或从本批次移除该联系人。',
    en: {
      title: "This recipient's country requires prior consent",
      why: "German/Austrian law requires explicit prior consent for e-mail advertising; this recipient has no consent on file.",
      next: "Record consent (form or fair opt-in) before sending, or remove this contact from the batch.",
    },
  },
  JURISDICTION_EMBARGOED: {
    title: '禁运国家或地区禁止发信',
    why: '该收件人位于制裁禁运国家或地区（朝鲜、伊朗、叙利亚、古巴），系统禁止任何外联发送。',
    next: '请勿向禁运国家或地区发信，并从待发列表中移除该草稿。',
    en: {
      title: 'Outreach to embargoed countries is prohibited',
      why: 'This recipient is in an embargoed jurisdiction (KP, IR, SY, CU), where outreach is strictly blocked.',
      next: 'Remove this recipient from your outreach list.',
    },
  },
  OUTREACH_RECIPIENT_SUPPRESSION_PENDING: {
    title: '该收件人的退订/投诉正在同步，暂不发信',
    why: '该收件人刚产生退订或投诉记录，禁联同步尚未完成，仅暂停发往该邮箱，不影响其他收件人。',
    next: '请勿再向该邮箱发信；等待后台同步完成后状态会自动更新。',
    en: {
      title: 'Suppression sync pending for this recipient',
      why: 'An unsubscribe or complaint for this address is still syncing; only this recipient is paused.',
      next: 'Do not send to this address; other unaffected recipients can continue normally.',
    },
  },
  OUTREACH_BATCH_ALREADY_EXECUTED: {
    title: '该批次已进入发送或已有投递记录，不能撤回重编',
    why: '批次已开始投递或产生发送尝试，为保持发信与回执台账一致，不支持直接撤回。',
    next: '如需重新写信，请新建草稿。',
    en: {
      title: 'Batch has already been executed and cannot be withdrawn',
      why: 'Sending has started or delivery attempts already exist, so the batch can no longer be withdrawn for editing.',
      next: 'Create a new draft if you need to compose a revised email.',
    },
  },
  JURISDICTION_REVIEW_REQUIRED: {
    title: '该收件人国家暂未开放发送',
    why: '系统的法域策略默认只覆盖 US/FR/DE/AT；该国别（或草稿缺少收件人国家）需要运营先启用。',
    next: '在草稿里补齐收件人国家，或联系运营为该国家启用发送策略。',
    en: {
      title: "Outreach to this country is not enabled yet",
      why: "The jurisdiction policy covers US/FR/DE/AT by default; this country (or a missing recipient country) needs operator enablement first.",
      next: "Add the recipient country to the draft, or ask operations to enable this country.",
    },
  },
  JURISDICTION_US_POSTAL_ADDRESS_REQUIRED: {
    title: '缺少美国发信所需的公司邮寄地址',
    why: '美国 CAN-SPAM 法规要求商业邮件末尾包含真实的公司邮寄地址；当前工作空间尚未填写邮寄地址，因此暂未发出。',
    next: '在发信弹窗或「设置 → 发信邮箱与域名自检 → 合规页脚」中补填本公司邮寄地址后即可发送。',
    en: {
      title: 'Company postal address required for U.S. recipients',
      why: 'CAN-SPAM requires a real physical postal address in commercial emails; no workspace postal address is configured yet.',
      next: 'Fill in your company postal address in the send prompt or Outreach Settings, then retry.',
    },
  },
  JURISDICTION_FR_SOURCE_NOTICE_REQUIRED: {
    title: '缺少法国要求的来源告知页脚',
    why: 'CNIL 要求面向职业邮箱的推广告知数据来源与反对方式；系统尚未配置来源说明，因此不会发出这封邮件。',
    next: '联系运营配置来源告知（OUTREACH_FR_SOURCE_NOTICE）后重试。',
    en: {
      title: "The French data-source notice footer is missing",
      why: "CNIL requires telling business recipients where their data came from and how to object; no notice is configured, so this message is not sent.",
      next: "Ask operations to configure the source notice (OUTREACH_FR_SOURCE_NOTICE), then retry.",
    },
  },
  OUTREACH_WINDOW_CLOSED: {
    title: '邮件目标国家当前非工作日或非发送时段',
    why: '发送窗口按收件人当地时区（默认工作日 09:00–17:00）判定，当前不在允许发送窗口内，邮件已延缓推送。',
    next: '可等待目标国家工作时段继续发送，或经二次确认后使用「强制发送」跳过工作日限制。',
    en: {
      title: 'Outside recipient working send window',
      why: 'The send window follows the recipient country local time (default weekdays 09:00–17:00), so delivery was deferred.',
      next: 'Wait for the next working window or confirm Force Send to override the send window.',
    },
  },
  OUTREACH_MAILBOX_DAILY_CAP: {
    title: '发件信箱今日额度已用完',
    why: '每个发件信箱每天有发送上限，用于保护域名声誉与送达率。',
    next: '无需操作：该封已顺延，草稿保留在批次里，明天或换信箱后再次发送即可。',
    en: {
      title: "Today's mailbox sending quota is used up",
      why: "Each sending mailbox has a daily cap that protects domain reputation and deliverability.",
      next: "No action needed: this message is deferred and the draft stays in the batch for tomorrow.",
    },
  },
  OUTREACH_MAILBOX_WEEKLY_CAP: {
    title: '发件信箱本周额度已用完',
    why: '每个发件信箱每周有发送上限，用于保护域名声誉与送达率。',
    next: '无需操作：该封已顺延，草稿保留在批次里，下周再次发送即可。',
    en: {
      title: "This week's mailbox sending quota is used up",
      why: "Each sending mailbox has a weekly cap that protects domain reputation and deliverability.",
      next: "No action needed: this message is deferred and the draft stays in the batch for next week.",
    },
  },
  OUTREACH_DOMAIN_RATE_LIMITED: {
    title: '同一家公司的收件过多',
    why: '同一收件域每小时最多发送 5 封，避免同一公司同时收到多封造成骚扰与投诉。',
    next: '无需操作：该封已顺延到下一小时，草稿保留在批次里。',
    en: {
      title: "Too many messages to the same company domain",
      why: "At most 5 messages per recipient domain per hour, to avoid flooding one company.",
      next: "No action needed: this message is deferred to the next hour and the draft stays in the batch.",
    },
  },
  OUTREACH_CATCH_ALL_DOMAIN_DAILY_CAP: {
    title: '该收件域今日全收邮箱发送额度已满',
    why: 'Catch-All 全收域存在异步退信风险，系统对同一收件域每天限制首封发送数量（默认 1 封/天），以保护发信域名声誉。',
    next: '无需操作：该封已顺延，草稿保留在批次里，明天再发即可。',
    en: {
      title: "Daily catch-all quota reached for this recipient domain",
      why: "Catch-all domains carry higher asynchronous bounce risk, so daily catch-all sends per recipient domain are capped (default 1/day) to protect sender reputation.",
      next: "No action needed: this message is deferred and the draft stays in the batch for tomorrow.",
    },
  },
  OUTREACH_CATCH_ALL_MAILBOX_DAILY_CAP: {
    title: '发件信箱今日全收邮箱额度已满',
    why: '为避免全收邮箱集中退信触发退信熔断，单个发件信箱每天限制 Catch-All 发送上限（默认 5 封/天）。',
    next: '无需操作：该封已顺延，草稿保留在批次里，明天或切换其他发件信箱再发即可。',
    en: {
      title: "Today's catch-all sending quota for this mailbox is used up",
      why: "Daily catch-all sends per mailbox are capped (default 5/day) to keep bounce rates below the circuit-breaker threshold.",
      next: "No action needed: this message is deferred and the draft stays in the batch for tomorrow.",
    },
  },
  OUTREACH_MAILBOX_PAUSED: {
    title: '发送已暂停：退信率超过熔断线',
    why: '滚动 7 天的硬退信率达到 5% 熔断线，继续发送会损害域名声誉，整批已停止。',
    next: '联系运营复核名单质量（剔除 catch-all/猜测地址），清除原因后再恢复发送。',
    en: {
      title: "Sending paused: bounce rate above the circuit-breaker line",
      why: "The rolling 7-day hard-bounce rate reached the 5% breaker; continuing would damage domain reputation, so the batch was stopped.",
      next: "Ask operations to review list quality (drop catch-all/guessed addresses), then resume once the cause is cleared.",
    },
  },
  OUTREACH_DOMAIN_PAUSED: {
    title: '发送已暂停：投诉率超过红线',
    why: '滚动 7 天的投诉率达到 0.3% 红线（Gmail 硬线），继续发送可能导致域名被封。',
    next: '联系运营复核模板与名单；根因清除并人工确认后才可恢复。',
    en: {
      title: "Sending paused: complaint rate above the hard line",
      why: "The rolling 7-day complaint rate reached the 0.3% hard line (Gmail's threshold); continuing risks domain blocking.",
      next: "Ask operations to review templates and lists; resume only after the root cause is cleared and confirmed.",
    },
  },
  OUTREACH_AUTHORIZATION_SCOPE_MISMATCH: {
    title: '执行授权与当前批次不一致',
    why: '授权绑定的是某一次批准冻结的批次内容与收件人范围；当前批次内容或范围与授权不符，系统拒绝发送。',
    next: '重新提交该批次审批，取得与当前内容一致的新授权后再发送。',
    en: {
      title: "The execution authorization does not match this batch",
      why: "An authorization is bound to the approved, frozen content and recipient set; this batch no longer matches it, so sending is refused.",
      next: "Re-submit this batch for approval to obtain a matching authorization, then send.",
    },
  },
  OUTREACH_SCHEDULE_OUT_OF_WINDOW: {
    title: '当前不在授权计划的发送时段',
    why: '执行授权带有计划发送区间（notBefore–notAfter），现在不在该区间内。',
    next: '到授权计划时间再发送；若计划有误，重新提交审批调整窗口。',
    en: {
      title: "Outside the authorized send schedule",
      why: "The execution authorization carries a planned window (notBefore–notAfter); the current time is outside it.",
      next: "Send within the planned window, or re-submit for approval to adjust it.",
    },
  },
  CAMPAIGN_AUTHORIZATION_USES_EXHAUSTED: {
    title: '执行授权次数已用完',
    why: '执行授权按收件人数逐封消费，剩余次数不足以覆盖本次待发邮件。',
    next: '重新提交审批以取得新的授权后再发送。',
    en: {
      title: "The execution authorization is used up",
      why: "Each authorization is consumed once per recipient; the remaining uses cannot cover this send.",
      next: "Re-submit for approval to obtain a fresh authorization, then send.",
    },
  },
  CAMPAIGN_AUTHORIZATION_INVALID: {
    title: '批次没有有效的执行授权',
    why: '发送必须持有与批次绑定的执行授权；当前批次缺少授权或授权不可用。',
    next: '重新提交该批次审批，待授权签发并绑定后再发送。',
    en: {
      title: "This batch has no valid execution authorization",
      why: "Sending requires an execution authorization bound to the batch; it is missing or unusable.",
      next: "Re-submit the batch for approval and send once a new authorization is issued and bound.",
    },
  },
  CAMPAIGN_AUTHORIZATION_REVOKED: {
    title: '执行授权已被撤销',
    why: '授权会在同意撤销、批次取消或工作空间停用时联动失效。',
    next: '确认原因并重新提交审批，取得新授权后再发送。',
    en: {
      title: "The execution authorization was revoked",
      why: "Authorizations are revoked automatically when consent is withdrawn, the batch is cancelled, or the workspace is disabled.",
      next: "Confirm the cause and re-submit for approval to obtain a fresh authorization.",
    },
  },
  CAMPAIGN_AUTHORIZATION_EXPIRED: {
    title: '执行授权已过期',
    why: '执行授权有有效期；过期后不能再用于发送。',
    next: '重新提交审批，取得新授权后再发送。',
    en: {
      title: "The execution authorization expired",
      why: "Execution authorizations are time-limited and cannot be used after expiry.",
      next: "Re-submit for approval to obtain a fresh authorization, then send.",
    },
  },
  OUTREACH_BATCH_SIZE_EXCEEDED: {
    title: '单批收件人超过上限',
    why: '单个批次最多 50 位收件人，这是发送质量与可审计性约束（扩量靠加信箱与加域）。',
    next: '拆分为多个批次后重新提交审批。',
    en: {
      title: "Too many recipients in one batch",
      why: "A batch is capped at 50 recipients to protect quality and auditability; scale comes from more mailboxes and domains.",
      next: "Split into several batches and re-submit for approval.",
    },
  },
  OUTREACH_MAILBOX_NOT_FOUND: {
    title: '发件信箱不存在',
    why: '该信箱可能已被删除，或不属于当前工作空间。',
    next: '刷新信箱列表后重试。',
    en: {
      title: "The sending mailbox does not exist",
      why: "It may have been deleted or belong to another workspace.",
      next: "Refresh the mailbox list and retry.",
    },
  },
  OUTREACH_MAILBOX_IN_USE: {
    title: '邮箱未删除，如需停发请先暂停',
    why: '这个邮箱仍有关联的邮件批次、待核发送或人工回复记录。',
    next: '删除失败不会自动暂停发信。请先核对关联记录。',
    en: {
      title: "Mailbox not deleted. Pause it first to stop sending.",
      why: "This mailbox is linked to an open batch, an unconfirmed send or a manual reply.",
      next: "A failed deletion does not pause sending. Review the linked records before trying again.",
    },
  },
  OUTREACH_MAILBOX_DUPLICATE: {
    title: '该发件信箱已存在',
    why: '同一工作空间内，一个发件地址只能登记一次。',
    next: '在现有信箱上修改配置，而不是重复创建。',
    en: {
      title: "This sending mailbox already exists",
      why: "A sending address can be registered only once per workspace.",
      next: "Edit the existing mailbox instead of creating a duplicate.",
    },
  },
  OUTREACH_DOMAIN_NOT_FOUND: {
    title: '发件域不存在',
    why: '该域名还没有任何信箱或种子测试记录。',
    next: '先创建该域下的发件信箱，或核对域名拼写。',
    en: {
      title: "The sending domain does not exist",
      why: "No mailbox or seed test has been recorded for this domain yet.",
      next: "Create a mailbox on this domain first, or check the spelling.",
    },
  },
  OUTREACH_HALF_OPEN_CAP: {
    title: '熔断复核期只允许小批发送',
    why: '该发件资产因退信/投诉熔断后刚恢复，复核期先发不超过 10 封验证情况，其余邮件已顺延。',
    next: '无需操作：草稿保留在批次里；复核通过（运营关闭熔断）后可继续发送。',
    en: {
      title: "Only a small batch is allowed during breaker review",
      why: "This sending asset tripped the bounce/complaint breaker and is now under HALF_OPEN review; at most 10 messages go out and the rest are deferred.",
      next: "No action needed: drafts stay in the batch; sending resumes after operations close the breaker.",
    },
  },
  OUTREACH_BREAKER_NOT_FOUND: {
    title: '熔断器记录不存在',
    why: '该发件资产没有熔断记录，可能从未触发过熔断。',
    next: '刷新健康面板核对发件资产的范围与引用名。',
    en: {
      title: "No breaker record found",
      why: "This sending asset has no breaker record; it may never have tripped.",
      next: "Refresh the health panel and check the scope and reference name.",
    },
  },
  OUTREACH_BREAKER_NOT_OPEN: {
    title: '该熔断器不处于熔断态',
    why: '只有 OPEN（已熔断）的记录可以执行「恢复复核」。',
    next: '刷新健康面板确认当前状态（CLOSED / OPEN / HALF_OPEN）。',
    en: {
      title: "This breaker is not open",
      why: "Only an OPEN breaker can move to review (HALF_OPEN).",
      next: "Refresh the health panel to see the current state (CLOSED / OPEN / HALF_OPEN).",
    },
  },
  OUTREACH_BREAKER_NOT_HALF_OPEN: {
    title: '该熔断器不处于复核态',
    why: '只有 HALF_OPEN（复核中）的记录可以执行「复核通过、恢复发送」。',
    next: '刷新健康面板确认当前状态后再操作。',
    en: {
      title: "This breaker is not under review",
      why: "Only a HALF_OPEN breaker can be closed back to normal sending.",
      next: "Refresh the health panel and retry when it is HALF_OPEN.",
    },
  },
  OUTREACH_HOLDOUT: {
    title: '该联系人属于实验对照组',
    why: '运行中的实验把该联系人划入 holdout（不触达）组，用来衡量触达的真实增量；实验窗口内任何批次都不会给他发信。',
    next: '无需操作：这是实验设计的一部分；实验归档后该联系人恢复正常处理。',
    en: {
      title: "This contact is in an experiment holdout",
      why: "A running experiment assigned this contact to the holdout arm to measure true incremental lift; no batch will contact them during the experiment window.",
      next: "No action needed: this is part of the experiment design; the contact returns to normal handling once the experiment is archived.",
    },
  },
  OUTREACH_EXPERIMENT_NOT_FOUND: {
    title: '实验不存在',
    why: '该实验可能已被删除，或不属于当前工作空间。',
    next: '刷新实验列表后重试。',
    en: {
      title: "The experiment does not exist",
      why: "It may have been deleted or belong to another workspace.",
      next: "Refresh the experiment list and retry.",
    },
  },
  OUTREACH_EXPERIMENT_NOT_DRAFT: {
    title: '只有草稿状态的实验可以启动',
    why: '实验一旦启动，分配盐与口径即冻结；已启动/已归档的实验不能再次启动。',
    next: '刷新实验状态；需要新实验时请新建一个。',
    en: {
      title: "Only a draft experiment can be started",
      why: "Starting an experiment freezes its salt and definitions; started or archived experiments cannot be started again.",
      next: "Refresh the experiment state, or create a new experiment.",
    },
  },
  OUTREACH_EXPERIMENT_NOT_RUNNING: {
    title: '实验未在运行中',
    why: '对象分配只对 RUNNING 状态的实验开放，保证分配发生在观察窗口内。',
    next: '先启动实验，再分配对象。',
    en: {
      title: "The experiment is not running",
      why: "Assignments are only accepted while the experiment is RUNNING, so they fall inside the observation window.",
      next: "Start the experiment first, then assign subjects.",
    },
  },
  OUTREACH_EXPERIMENT_ARCHIVED: {
    title: '实验已归档',
    why: '归档后的实验只读，不能再变更状态或分配对象。',
    next: '需要继续试验时请新建实验。',
    en: {
      title: "The experiment is archived",
      why: "Archived experiments are read-only; states and assignments can no longer change.",
      next: "Create a new experiment to continue testing.",
    },
  },
  OUTREACH_TEMPLATE_NOT_FOUND: {
    title: '模板版本不存在',
    why: '该模板可能已被删除，或不属于当前工作空间。',
    next: '刷新模板列表后重试。',
    en: {
      title: "The template version does not exist",
      why: "It may have been deleted or belong to another workspace.",
      next: "Refresh the template list and retry.",
    },
  },
  OUTREACH_TEMPLATE_STATE_INVALID: {
    title: '模板当前状态不允许该操作',
    why: '模板要按 草稿→法审→已批准→已生效 的顺序流转，跳步会被拒绝。',
    next: '刷新模板状态，按流程完成上一步后再试。',
    en: {
      title: "The template state does not allow this action",
      why: "Templates move draft → legal review → approved → active; skipping steps is rejected.",
      next: "Refresh the state and complete the previous step first.",
    },
  },
  OUTREACH_TEMPLATE_REVIEW_MISMATCH: {
    title: '法审内容与当前模板不一致',
    why: '模板内容在法审之后被修改过；法审哈希只对当时审阅的版本有效。',
    next: '重新提交当前版本做法审，用新的法审记录激活。',
    en: {
      title: "The legal review does not match this template",
      why: "The template changed after review; a review hash only covers the version that was reviewed.",
      next: "Send the current version for review again and approve with the new review.",
    },
  },
  OUTREACH_LEGAL_REVIEW_NOT_FOUND: {
    title: '法审记录不存在',
    why: '该记录可能已被删除，或不属于当前工作空间。',
    next: '刷新法审列表后重试。',
    en: {
      title: "The legal review record does not exist",
      why: "It may have been deleted or belong to another workspace.",
      next: "Refresh the legal review list and retry.",
    },
  },
  OUTREACH_LEGAL_REVIEW_NOT_APPROVED: {
    title: '法审结论不是通过',
    why: '只有 APPROVED 的法审记录可以激活模板；CONDITIONS 需要按意见修改后重新送审。',
    next: '按法审意见修改模板并重新送审，取得 APPROVED 记录后再激活。',
    en: {
      title: "The legal review is not approved",
      why: "Only an APPROVED review can activate a template; CONDITIONS require changes and a new review.",
      next: "Apply the review's conditions, re-submit, and activate once an APPROVED review exists.",
    },
  },
  OUTREACH_LEGAL_REVIEW_KIND_MISMATCH: {
    title: '法审类型与模板类型不匹配',
    why: '邮件模板需要 email_template 法审；电话话术/同意措辞各自需要对应类型的法审。',
    next: '用与模板类型匹配的法审记录重新绑定。',
    en: {
      title: "The legal review kind does not match the template",
      why: "Email templates need an email_template review; phone scripts and consent wording need their own kinds.",
      next: "Bind a review whose kind matches the template.",
    },
  },
  OUTREACH_CALL_BASIS_NOT_FOUND: {
    title: '拨号依据不存在',
    why: '没有依据就没有拨号：每条依据要能回答「为什么打给这个人」并附证据。',
    next: '先在「电话依据」里为该联系人建立依据，再记录拨号。',
    en: {
      title: "The call basis does not exist",
      why: "No basis, no call: each basis must answer why this person is being called, with evidence.",
      next: "Create a call basis for this contact before recording any call.",
    },
  },
  OUTREACH_CALL_BASIS_EXPIRED: {
    title: '拨号依据已过期',
    why: '德国法下推定同意需要时效内的具体事实（默认 90 天）；过期依据不能再用于拨号。',
    next: '重新采集展会/询盘等事实证据并建立新依据后再拨号。',
    en: {
      title: "The call basis has expired",
      why: "Presumed consent under German law needs fresh, specific facts (90 days by default); expired bases cannot support calls.",
      next: "Collect fresh evidence (fair visit, inquiry, etc.) and create a new basis before calling.",
    },
  },
  OUTREACH_CALL_SCRIPT_NOT_APPROVED: {
    title: '拨号话术尚未通过法审并激活',
    why: '只有 ACTIVE 的 phone_script 模板版本才能用于拨号；话术必须先完成法审。',
    next: '联系运营完成话术法审与激活（模板 → 提交法审 → 批准 → 激活）。',
    en: {
      title: "The call script is not legally approved and active",
      why: "Only an ACTIVE phone_script template can back calls; the script must pass legal review first.",
      next: "Ask operations to complete legal review and activate the script.",
    },
  },
  OUTREACH_CALL_LEGAL_REVIEW_REQUIRED: {
    title: '拨号依据缺少通过的书面意见',
    why: '每条拨号依据必须引用 APPROVED 的 phone_script 书面意见（外部律师意见，或负责人内部风险接受记录）。',
    next: '先录入书面意见/风险接受记录，再建立拨号依据。',
    en: {
      title: "The call basis lacks an approved written opinion",
      why: "Every call basis must reference an APPROVED phone_script review — either outside counsel's opinion or the owner's documented risk acceptance.",
      next: "Record the opinion or risk acceptance first, then create the basis.",
    },
  },
  OUTREACH_LEGAL_COUNSEL_REQUIRED: {
    title: '当前要求外部律师书面意见',
    why: '环境开关要求外部律师意见（OUTREACH_LEGAL_REQUIRE_COUNSEL=true）；负责人风险接受记录不能替代。',
    next: '取得并录入律师书面意见，或由负责人调整该开关。',
    en: {
      title: "Outside counsel is required in this environment",
      why: "OUTREACH_LEGAL_REQUIRE_COUNSEL=true requires a lawyer's written opinion; owner risk acceptance cannot substitute.",
      next: "Record counsel's written opinion, or have the owner change the switch.",
    },
  },
  OUTREACH_CALL_OBJECTED: {
    title: '该联系人已在电话渠道明确反对联系',
    why: '对方在通话中拒绝或要求不再来电（OPT_OUT），任何后续拨号都会被拦下。',
    next: '尊重反对：不再拨打；如需联系只能走对方另行同意的渠道。',
    en: {
      title: "This contact has opted out of phone contact",
      why: "They objected during a call or asked not to be called again (OPT_OUT); further calls are blocked.",
      next: "Respect the objection: do not call again; use another channel only with fresh consent.",
    },
  },
  // ── MT-P0：资料下载、文档转事实、DSR 主体与上传/权限控制 ─────────────────
  SELLER_DOCUMENT_SEARCH_UNAVAILABLE: {
    title: '资料检索暂不可用，请稍后重试',
    why: '检索服务未能完成本次查询，暂时无法判断资料中是否有答案。',
    next: '请稍后再试，也可以直接打开原文查阅。',
    en: {
      title: 'Document search is temporarily unavailable. Please try again later.',
      why: 'The search did not finish, so we could not determine whether your documents contain an answer.',
      next: 'Try again later or open the original document to check it yourself.',
    },
  },
  SELLER_DOCUMENT_NOT_READY: {
    title: '资料尚未处理完成，暂时不能下载',
    why: '这份资料仍在上传、排队或解析中，文件尚未就绪。',
    next: '等待状态变为「已就绪」后再下载；如长时间未就绪，请点「重试理解」或重新上传。',
    en: {
      title: 'This document is not ready to download yet',
      why: 'The file is still uploading, queued, or being parsed.',
      next: 'Wait until its status becomes Ready and try again, or retry/re-upload if it stays stuck.',
    },
  },
  SELLER_DOCUMENTS_STORAGE_UNAVAILABLE: {
    title: '资料存储服务暂时不可用',
    why: '文档存储服务当前无法读取该文件，这与你的权限或文件本身无关。',
    next: '稍后刷新页面重试；若持续不可用，请联系平台运营检查存储服务。',
    en: {
      title: 'Document storage is temporarily unavailable',
      why: 'The file store could not serve this document right now; this is unrelated to your permissions or the file.',
      next: 'Refresh and retry shortly; if it persists, ask operations to check document storage.',
    },
  },
  SUBJECT_NOT_FOUND: {
    title: '找不到对应的删除对象',
    why: '该买家公司或联系人编号不存在，或不属于当前工作空间。',
    next: '从买家列表重新选择公司，或核对联系人记录编号后再提交。',
    en: {
      title: 'Target record could not be found',
      why: 'That buyer company or contact ID does not exist or belongs to another workspace.',
      next: 'Pick the company from the selector again, or verify the contact ID before submitting.',
    },
  },
  DOCUMENT_CLAIM_EXPECTED_VERSION_REQUIRED: {
    title: '文档事实审批缺少版本信息，请刷新后重试',
    why: '从企业资料提炼的事实要求校验最新版本号，防止覆盖刚变更的记录。',
    next: '刷新「企业事实」清单获取最新版本后重新勾选提交。',
    en: {
      title: 'Fact review is missing its version number',
      why: 'Facts extracted from company documents require the latest version to prevent stale updates.',
      next: 'Refresh the Company facts list to load the latest version and submit again.',
    },
  },
  DOCUMENT_CLAIM_SOURCE_UNAVAILABLE: {
    title: '资料分段暂不可用，无法提炼企业事实',
    why: '文档尚未解析就绪，或刚被更新/删除，当前引用已失效。',
    next: '刷新资料库确认文档已就绪并重新打开该分段后再提交。',
    en: {
      title: 'Document passage is unavailable for fact extraction',
      why: 'The document is not ready yet, or it was updated or removed so this reference is stale.',
      next: 'Refresh the document list, verify it is Ready, and reopen the passage before submitting.',
    },
  },
  DOCUMENT_CLAIM_REQUEST_MISMATCH: {
    title: '预览与提交内容不一致，已拦截保存',
    why: '你在预览之后修改了摘录区间、事实类型或陈述，当前摘要已过期。',
    next: '先重新点击「预览校验」确认原文与摘要，再保存为待审事实。',
    en: {
      title: 'Preview and submission do not match',
      why: 'The quote selection, fact type, or statement changed after the preview was generated.',
      next: 'Run the preview check again to refresh the binding, then save the fact draft.',
    },
  },
  DOCUMENT_CLAIM_CONFLICT: {
    title: '该来源分段已存在不同的企业事实记录',
    why: '同一引文绑定已有另一条不同陈述的记录，不能直接覆盖。',
    next: '到「企业事实」清单查看已有事实，或修改陈述后作为新事实补充。',
    en: {
      title: 'A different fact already uses this document reference',
      why: 'Another fact with a different statement is already bound to this exact reference.',
      next: 'Check existing facts in the Company facts tab, or revise your selection before submitting.',
    },
  },
  PAYLOAD_TOO_LARGE: {
    title: '上传文件超出大小上限',
    why: 'PDF 画册单文件上限为 200 MB，Office 文档为 50 MB，纯文本为 10 MB。',
    next: '压缩文件或拆分成多个较小文档后重新上传。',
    en: {
      title: 'File exceeds the size limit',
      why: 'Upload limits are 200 MB for PDF catalogs, 50 MB for Office documents, and 10 MB for text files.',
      next: 'Compress the file or split it into smaller documents before uploading again.',
    },
  },
  SELLER_DOCUMENT_ALREADY_PROCESSING: {
    title: '该资料正在读取中，暂不能重复发起重读',
    why: '后台已有读取任务正在处理这份资料，重复触发会造成额外开销或版本冲突。',
    next: '等待当前读取进度完成后再查看结果或发起重读。',
    en: {
      title: 'This document is already being read',
      why: 'A parsing job is already running for this document; starting another now could cause conflicts.',
      next: 'Wait for the current reading progress to finish before retrying.',
    },
  },
  UNSUPPORTED_CONTENT_ENCODING: {
    title: '不支持的上传传输编码',
    why: '上传请求使用了服务端不接受的压缩或内容编码格式。',
    next: '请使用浏览器直接选择原始文件重新上传。',
    en: {
      title: 'Unsupported upload content encoding',
      why: 'The upload request used a compression or content encoding that the server does not accept.',
      next: 'Select the original file directly in the browser and upload again.',
    },
  },
  SELF_REMOVAL: {
    title: '不能在成员列表里移除自己',
    why: '为避免误操作把当前登录账号踢出工作空间，移除自己需走「退出工作空间」流程。',
    next: '如需离开当前空间，请使用「退出工作空间」功能，或先由其他管理员处理。',
    en: {
      title: 'You cannot remove yourself from the member list',
      why: 'To prevent accidentally locking out your own session, leaving a workspace uses the Leave workspace action.',
      next: 'Use Leave workspace instead, or ask another admin to manage memberships.',
    },
  },
  ADMIN_REQUIRED: {
    title: '需要工作空间管理员权限',
    why: '该操作涉及删除、权限或合规管理，只对当前工作空间管理员开放。',
    next: '请联系工作空间管理员执行，或请管理员将你的角色调整为管理员。',
    en: {
      title: 'Workspace admin permission required',
      why: 'This action involves deletion, permissions, or compliance management and is limited to workspace admins.',
      next: 'Ask a workspace admin to complete this action, or ask them to grant you the admin role.',
    },
  },
  // ── MT-P1：异步租户数据导出与整空间离网注销 ──────────────────────────────
  CONFIRM_NAME_MISMATCH: {
    title: '确认的工作空间名称不一致',
    why: '整空间清理需要输入当前工作空间的完整名称。',
    next: '核对页面展示的工作空间名称，完整输入后再提交。',
    en: {
      title: 'Workspace confirmation name does not match',
      why: 'Purging the workspace requires entering its exact current name.',
      next: 'Verify the displayed workspace name, type it exactly, and submit again.',
    },
  },
  WORKSPACE_ALREADY_PURGED: {
    title: '已开始物理清理的工作空间不能恢复',
    why: '该空间已有清理标记或回执，不能重新启用。',
    next: '需要继续业务时，请创建新的工作空间。',
    en: {
      title: 'Workspace purge has already started',
      why: 'A workspace with a purge marker or receipt cannot be reactivated.',
      next: 'Create a new workspace if you need to continue working.',
    },
  },
  OUTREACH_GLOBAL_SUPPRESSION_PENDING: {
    title: '全局退订待同步，真实发信暂停',
    why: '还有全局退订未收到确认，系统暂时停止真实投递。',
    next: '等待后台同步完成后重试。',
    en: {
      title: 'Sending paused while unsubscribe requests sync',
      why: 'At least one global unsubscribe is waiting for confirmation.',
      next: 'Try again after synchronization completes.',
    },
  },
  OUTREACH_GLOBAL_SUPPRESSION_CHANGED: {
    title: '退订状态已更新，需要重新检查',
    why: '发信检查期间有新的退订，原检查结果已失效。',
    next: '重新发起发送，让系统检查最新状态。',
    en: {
      title: 'Unsubscribe status changed during send checks',
      why: 'A new unsubscribe made the earlier send checks stale.',
      next: 'Start the send again to check the current status.',
    },
  },
  OUTREACH_GLOBAL_SUPPRESSION_GATE_UNAVAILABLE: {
    title: '暂时无法确认全局退订状态',
    why: '发信前必须确认已同步的退订信息。',
    next: '请稍后重试，持续发生时联系平台运营。',
    en: {
      title: 'Global unsubscribe status is temporarily unavailable',
      why: 'Sending requires a successful unsubscribe status check.',
      next: 'Try again later. Contact support if the issue persists.',
    },
  },
  ONBOARDING_PRODUCTS_ENGINE_LIMIT: {
    title: '当前引擎版本暂仅支持最多保存 5 项主营产品',
    why: '前端已支持选择最多 20 项主营产品，但当前连接的后端引擎版本尚未升级到 20 项上限。',
    next: '请先将已选主营产品保留在 5 项以内再保存，或待后端引擎升级上线后重试。',
    en: {
      title: 'The current engine version supports saving up to 5 main products',
      why: 'The interface allows selecting up to 20 products, but the connected backend engine is still limited to 5.',
      next: 'Keep 5 or fewer products to save now, or retry after the backend engine upgrade is deployed.',
    },
  },
  OUTREACH_CALL_DURATION_CONFIRMATION_REQUIRED: {
    title: '通话时长超过 2 小时，需要二次确认',
    why: '录入的通话时长超过 7200 秒，为避免单位填错（如将分钟当成秒），系统要求人工二次确认后再保存。',
    next: '核对通话时长无误后勾选确认并重新提交。',
    en: {
      title: 'Call duration exceeds 2 hours — confirmation required',
      why: 'Recorded call duration is over 7,200 seconds; confirm to avoid unit entry mistakes.',
      next: 'Verify the duration and resubmit with confirmation.',
    },
  },
  WORKSPACE_PURGE_NOT_CONFIGURED: {
    title: '整空间物理清理服务尚未配置',
    why: '服务端未配置内部清理服务令牌，按安全默认策略拒绝执行物理清理。',
    next: '请联系平台运维配置清理服务令牌后重试。',
    en: {
      title: 'Workspace physical purge is not configured',
      why: 'The internal purge service token is not configured, so physical purge fails closed.',
      next: 'Ask platform operations to configure the internal purge service token and retry.',
    },
  },
  LEAD_ASSIGNMENT_REQUIRED: {
    title: '该线索已由其他成员负责',
    why: '线索已有负责人时，决策人公开职务、来源与联系人查找请求仅负责人和空间管理员可用；公司公开渠道仍可正常查看。',
    next: '如需查看或跟进，请联系管理员调整负责人。',
    en: {
      title: 'Lead is assigned to another member',
      why: 'When a lead has an assigned owner, public decision-maker roles, sources, and contact lookup requests are limited to the owner and admins. Public company channels remain visible.',
      next: 'Ask a workspace admin to reassign the lead if you need access.',
    },
  },
  ENGAGEMENT_ALREADY_ASSIGNED: {
    title: '该跟进已有负责人',
    why: '其他成员已先领取或被指派负责该条跟进，不能覆盖已有负责人。',
    next: '请刷新查看最新负责人；如需调整请联系空间管理员指派。',
    en: {
      title: 'This follow-up already has an owner',
      why: 'Another active member already owns this follow-up engagement and cannot be overwritten by claiming.',
      next: 'Refresh to view the current owner, or ask a workspace administrator to reassign it.',
    },
  },
  ENGAGEMENT_NOT_CLAIMABLE: {
    title: '当前跟进状态不可领取',
    why: '该跟进已暂停或已关闭，不能直接自助领取。',
    next: '请先核查跟进档案状态或联系空间管理员处理。',
    en: {
      title: 'This follow-up cannot be claimed',
      why: 'The engagement is paused or closed and cannot be self-claimed.',
      next: 'Check the engagement status or contact a workspace administrator.',
    },
  },
  LOOKUP_ALREADY_EXECUTING: {
    title: '该联系人查找请求正在执行中',
    why: '已有管理员触发了本次付费查找，系统已锁定请求以防重复扣费。',
    next: '请稍后刷新联系人面板查看执行结果，不要重复点击。',
    en: {
      title: 'This contact lookup request is already running',
      why: 'Another admin already started this paid lookup, and the request is locked to prevent duplicate charges.',
      next: 'Refresh the contacts panel shortly instead of clicking again.',
    },
  },
  LOOKUP_EXECUTION_UNCERTAIN: {
    title: '付费联系人查找超时或结果未确认',
    why: '上游执行超时或服务中途重启，系统已将其标记为结果待核实以防自动重复扣费。',
    next: '请先刷新并核实是否已经返回联系人结果；如已有结果请选择「核实后关闭」，确认未执行时可用同一防重复标识重新执行。',
    en: {
      title: 'Paid contact lookup timed out or returned an uncertain state',
      why: 'The previous execution timed out or was interrupted, so the request is marked uncertain to prevent automatic duplicate billing.',
      next: 'Refresh and verify whether contacts were already returned. Choose Verify & close if handled, or retry with the same idempotency key.',
    },
  },
  SUGGESTION_ALREADY_APPLYING: {
    title: '该资料建议正在写入中',
    why: '另一位管理员正在将这条建议写入企业档案。',
    next: '请稍后刷新页面查看最新档案；若超过 10 分钟仍未完成，可重新点击采纳。',
    en: {
      title: 'This profile suggestion is already being applied',
      why: 'Another admin is currently writing this suggestion to the company profile.',
      next: 'Refresh shortly to see the updated profile. If it stays stuck for over 10 minutes, you can approve it again.',
    },
  },
  CONTACT_ACCESS_RESTRICTED: {
    title: '该线索处于受限状态，不能查找联系人',
    why: '该线索已被禁联或命中制裁复核限制。',
    next: '请先联系管理员核查禁联或制裁状态。',
    en: {
      title: 'Contact lookup is restricted for this lead',
      why: 'This lead is currently suppressed or on a sanctions hold.',
      next: 'Ask an admin to review its suppression or sanctions status first.',
    },
  },
  REQUEST_ALREADY_DECIDED: {
    title: '该联系人查找请求已处理',
    why: '请求已经被批准、执行或驳回。',
    next: '请刷新列表查看最新状态。',
    en: {
      title: 'This contact lookup request was already decided',
      why: 'The request has already been approved, executed, or declined.',
      next: 'Refresh the list to view the latest status.',
    },
  },
  SUGGESTION_ALREADY_DECIDED: {
    title: '该资料修改建议已处理',
    why: '建议已经被管理员确认或驳回。',
    next: '请刷新列表查看最新状态。',
    en: {
      title: 'This profile suggestion was already decided',
      why: 'An admin has already approved or declined this suggestion.',
      next: 'Refresh the list to see the latest status.',
    },
  },
  COMPANY_REFERENCE_MISSING: {
    title: '线索缺少买家主体编号',
    why: '该线索尚未绑定有效的买家企业档案，暂时无法发起联系人查找。',
    next: '请稍后刷新线索档案包，或联系管理员核对线索数据。',
    en: {
      title: 'Missing buyer company reference',
      why: 'This lead does not have a valid buyer company reference yet.',
      next: 'Refresh the lead package later or ask an admin to check the lead record.',
    },
  },
} as const satisfies Record<string, ErrorCopy>;

export type EngineErrorCode = keyof typeof ENGINE_ERROR_COPY;

export function copyForError(code: string, lang?: string | null): ErrorCopy {
  const copy: ErrorCopy =
    ENGINE_ERROR_COPY[code as EngineErrorCode] ?? {
      title: '操作没有成功',
      why: '系统返回了一个未登记的错误。',
      next: '请重试;若反复出现,请复制「技术详情」联系运营。',
    };
  if (lang && lang.toLowerCase().startsWith('en') && copy.en) {
    return { title: copy.en.title, why: copy.en.why, next: copy.en.next };
  }
  return copy;
}
