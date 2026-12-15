import { ConflictException, Injectable } from '@nestjs/common';
import { PrismaService } from '../shared/prisma.service.js';
import { ContentEvidenceService, digest } from './content-evidence.service.js';

export type WhatsappSentenceClassification =
  | 'plain'
  | 'quoted_client'
  | 'clarification'
  | 'special_discount'
  | 'commercial_commitment'
  | 'product_fact'
  | 'attachment_reference';

export interface WhatsappSentenceIssue {
  sentenceIndex: number;
  sentence: string;
  kind: Exclude<WhatsappSentenceClassification, 'plain' | 'quoted_client' | 'clarification'>;
  code: string;
  message: string;
}

export interface WhatsappTextAnalysis {
  normalizedText: string;
  sentences: Array<{ index: number; text: string; kind: WhatsappSentenceClassification }>;
  issues: WhatsappSentenceIssue[];
  hasSpecialDiscount: boolean;
  hasCommercialCommitment: boolean;
  hasProductFact: boolean;
  hasCertificationClaim: boolean;
  mentionsAttachment: boolean;
  isPureClarification: boolean;
  requiresEvidenceOrQuote: boolean;
}

export interface WhatsappQuoteBindingInput {
  quoteVersionId: string;
  conversationId: string;
  recipientBindingHash: string;
  attachmentSha256s: string[];
}

export interface WhatsappGuardAuthorizeInput {
  workspaceId: string;
  actorUserId: string;
  commandId: string;
  text: string;
  target: unknown;
  attachmentsMeta: unknown;
  attachmentCount: number;
  attachmentSha256s: string[];
  evidenceDraftId?: string;
  quoteBinding?: WhatsappQuoteBindingInput;
  verifiedQuotedClientText?: string | null;
}

export interface WhatsappGuardAuthorizeResult {
  replyMode: 'standard' | 'clarification' | 'evidence_draft' | 'quote';
  analysis: WhatsappTextAnalysis;
  evidenceBound: boolean;
  quoteVersionId: string | null;
}

// 特殊折扣/客户专属特价：无论是否以问号结尾，均需管理员批准的单客报价版本。
const SPECIAL_DISCOUNT_PATTERNS: RegExp[] = [
  /(?:客户特价|(?:客户|买家)专(?:属|享)|协议特价|保密报价|独家(?:折扣|特价|报价)|特殊折扣|特批价|额外折扣|打[一二三四五六七八九\d]+(?:\.\d+)?折|优惠\s*\d+(?:\.\d+)?%|减免\s*\d+(?:\.\d+)?%)/iu,
  /\b(?:special\s+price|exclusive\s+price|customer[- ]only\s+price|confidential\s+price|buyer[- ]specific\s+(?:price|quote|terms?)|extra\s+discount|special\s+discount|\d+(?:\.\d+)?%\s*(?:off|discount)|discount\s+of\s+\d+(?:\.\d+)?%|rebate\s+of\s+\d+(?:\.\d+)?%)\b/iu,
  /(?:give\s+you|offer\s+you|grant\s+you|apply)\s+(?:a\s+)?(?:\d+(?:\.\d+)?%\s+)?(?:discount|rebate|price\s+cut)/iu,
];

// 产品认证/合规声明：只能由引擎核准的产品事实背书，不能仅靠单客报价绕过。
const CERTIFICATION_PATTERNS: RegExp[] = [
  /(?:ATEX|T[ÜU]V|RoHS|ISO\s*\d+|IATF\s*\d+|IEC\s*\d+|\bCE\b|\bFDA\b|\bUL\b)(?:\s+(?:approved|certified|compliant|mark|certificate|certification)|(?:认证|证书|合格|标准))/iu,
  /(?:通过|取得|获得|具备|拥有).{0,16}(?:认证|证书|检测报告)/u,
  /\bcertified\s+to\b/iu,
];

// 明确商业价格或交期/履约承诺（即便写成反问句也不能当澄清放行）。
const COMMERCIAL_COMMITMENT_PATTERNS: RegExp[] = [
  /(?:[$€£¥]|\b(?:USD|EUR|CNY|GBP|JPY|MXN)\b)\s*\d|\d+(?:\.\d+)?\s*(?:USD|EUR|CNY|GBP|美元|欧元|人民币|元\s*\/)/iu,
  /(?:现货.{0,4}发|(?:当天|立即|次日)(?:发货|发出|送达)|保证.{0,15}(?:交货|交付|发货|到货|价格)|承诺.{0,15}(?:交货|交付|发货|到货|价格)|(?:交期|发货期|货期|交货期)\s*[:：为是]?\s*\d+\s*(?:个?工作日|天|日|周|小时))/u,
  /\b(?:guaranteed\s+delivery|we\s+(?:can|will)\s+(?:deliver|ship|guarantee|offer|quote)|our\s+(?:price|unit\s+price|quote|moq|lead\s+time)\s+is|quoted\s+at|deliver(?:y)?\s+in\s+\d+\s*(?:hours?|days?|weeks?)|ship(?:ping)?\s+(?:in|within)\s+\d+\s*(?:hours?|days?|weeks?)|lead\s+time\s*(?:is|of|:)?\s*\d+\s*(?:hours?|days?|weeks?)|Lieferzeit.{0,12}\d+\s*(?:Tage[n]?|Wochen?))\b/iu,
  /(?:报价|单价|总价|出厂价|离岸价|到岸价|FOB|CIF|DDP|EXW|CFR)\s*[:：为是]?\s*(?:[$€£¥]|USD|EUR|CNY)?\s*\d/iu,
  /\d+\s*(?:个?工作日|天|日|周|小时).{0,6}(?:内)?(?:交货|发货|发出|出货|交付|到货)/u,
];

// 通用技术/数量参数表达式（可能出现在产品事实宣称，也可能出现在买方需求澄清问句中）。
const TECHNICAL_UNIT_PATTERNS: RegExp[] = [
  /\d+(?:\.\d+)?\s*(?:W|kWh|kW|MW|MPa|kPa|mbar|bar|Pa|kg|g|psi|V|kV|A|mA|Hz|kHz|pcs|pc|sets?|units?|rpm|mm|cm|m|m3\/h|l\/min|°[CF])(?:\b|[。；，、？?！!）)]|$)/iu,
  /(?:起订量|MOQ).{0,10}\d/iu,
];

// 附件提及：正文说“见附件”时必须确实附带文件。
const ATTACHMENT_MENTION_PATTERNS: RegExp[] = [
  /(?:请(?:查收|查看|见)附件|见附件|已附上|附件(?:中|里|已附)|随信附上)/u,
  /\b(?:please\s+find\s+attached|we\s+have\s+attached|see\s+attached|attached\s+(?:is|are|please|file|pdf|quote|quotation|catalog|sheet))\b/iu,
];

// 买方需求澄清问句特征（只询问客户想要什么数量/参数/港口，不含我方承诺）。
const BUYER_CLARIFICATION_LEAD_PATTERNS: RegExp[] = [
  /^(?:hi|hello|dear|thanks|thank you|ok|sure|got it|please|could you|can you|would you|do you|did you|are you|is the|is your|what|which|how many|confirm|please confirm|just to confirm|to confirm)\b/iu,
  /^is\s+[^?]{1,48}\b(?:required|needed|preferred|confirmed|correct|right|expected)\b/iu,
  /(?:do\s+you\s+(?:need|want|prefer|require)|did\s+you\s+(?:mention|mean|need|want)|are\s+you\s+looking\s+for|would\s+you\s+(?:need|prefer|like)|which\s+(?:model|voltage|frequency|size|spec|quantity|port)|what\s+(?:voltage|frequency|quantity|capacity|port|model|spec)|is\s+(?:it|the|your)\s+[^?]{1,40}\s+or\s+)/iu,
  /(?:请问|麻烦确认|请确认|确认一下|您(?:需要|想要|要|之前提到|说的|这边)|你(?:需要|想要|要|之前提到|说的)|是要|还是|对吗|是吗|吗[？?]?$)/u,
];

const OUR_SIDE_ASSERTION_PATTERNS: RegExp[] = [
  /\b(?:our\s+(?:model|pump|product|machine|unit|factory|company)\s+(?:is|has|supports?|runs?|delivers?|can)|we\s+(?:supply|manufacture|provide|guarantee|promise|offer|support|have\s+in\s+stock)|in\s+stock|ready\s+to\s+ship)\b/iu,
  /(?:我(?:们|司|厂)(?:的|可以|能|支持|保证|承诺|提供|有现货)|该型号(?:支持|采用|具备|功率|电压|频率|可达|通过)|现货|质保\s*\d+)/u,
];

function splitSentences(normalized: string): string[] {
  const result: string[] = [];
  for (const rawLine of normalized.split(/\r?\n+/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('>')) {
      result.push(line);
      continue;
    }
    const parts = line.match(/[^.?!。？！]+(?:[.?!。？！]+|$)/gu) ?? [line];
    for (const part of parts) {
      const trimmed = part.trim();
      if (trimmed) result.push(trimmed);
    }
  }
  return result;
}

function normalizeForQuoteMatch(value: string): string {
  return value.normalize('NFKC').replace(/^>+\s*/u, '').replace(/\s+/gu, ' ').trim().toLowerCase();
}

function matchesVerifiedClientQuote(sentence: string, verifiedQuotedClientText: string | null | undefined): boolean {
  if (!verifiedQuotedClientText?.trim()) return false;
  const candidate = normalizeForQuoteMatch(sentence);
  if (candidate.length < 2) return false;
  const clientNormalized = normalizeForQuoteMatch(verifiedQuotedClientText);
  if (!clientNormalized) return false;
  // 只有显式引用格式（> 开头或引号包裹）且内容确实出自服务端核实的客户原话，才免除我方声明检查。
  const isExplicitQuoteSyntax =
    sentence.startsWith('>') ||
    /^["'“「『].*["'”」』]$/u.test(sentence.trim()) ||
    /^(?:客户原话|引用|quoted|you wrote|you said)\s*[:：]/iu.test(sentence.trim());
  if (!isExplicitQuoteSyntax) return false;
  const inner = normalizeForQuoteMatch(
    sentence
      .replace(/^(?:客户原话|引用|quoted|you wrote|you said)\s*[:：]\s*/iu, '')
      .replace(/^["'“「『]|["'”」』]$/gu, ''),
  );
  return inner.length >= 2 && clientNormalized.includes(inner);
}

function isPureBuyerClarificationSentence(sentence: string): boolean {
  const trimmed = sentence.trim();
  const isQuestion =
    /[?？]$/.test(trimmed) ||
    /(?:请确认|麻烦确认|确认一下|请问|还是|对吗|是吗)/u.test(trimmed);
  if (!isQuestion) return false;
  if (SPECIAL_DISCOUNT_PATTERNS.some((p) => p.test(trimmed))) return false;
  if (CERTIFICATION_PATTERNS.some((p) => p.test(trimmed))) return false;
  if (COMMERCIAL_COMMITMENT_PATTERNS.some((p) => p.test(trimmed))) return false;
  if (OUR_SIDE_ASSERTION_PATTERNS.some((p) => p.test(trimmed))) return false;
  return BUYER_CLARIFICATION_LEAD_PATTERNS.some((p) => p.test(trimmed));
}

export function analyzeWhatsappText(
  text: string,
  options: { verifiedQuotedClientText?: string | null; attachmentCount?: number } = {},
): WhatsappTextAnalysis {
  const normalizedText = text.normalize('NFKC').trim();
  const rawSentences = splitSentences(normalizedText);
  const sentences: WhatsappTextAnalysis['sentences'] = [];
  const issues: WhatsappSentenceIssue[] = [];

  let hasSpecialDiscount = false;
  let hasCommercialCommitment = false;
  let hasProductFact = false;
  let hasCertificationClaim = false;
  let mentionsAttachment = false;
  let clarificationCount = 0;

  rawSentences.forEach((sentence, index) => {
    if (matchesVerifiedClientQuote(sentence, options.verifiedQuotedClientText)) {
      sentences.push({ index, text: sentence, kind: 'quoted_client' });
      return;
    }

    if (ATTACHMENT_MENTION_PATTERNS.some((p) => p.test(sentence))) {
      mentionsAttachment = true;
      if ((options.attachmentCount ?? 0) === 0) {
        sentences.push({ index, text: sentence, kind: 'attachment_reference' });
        issues.push({
          sentenceIndex: index,
          sentence,
          kind: 'attachment_reference',
          code: 'CHAT_ATTACHMENT_MENTION_MISSING',
          message: '正文提到附件，但当前未选择任何附件，请先添加文件或修改正文。',
        });
        return;
      }
    }

    if (SPECIAL_DISCOUNT_PATTERNS.some((p) => p.test(sentence))) {
      hasSpecialDiscount = true;
      hasCommercialCommitment = true;
      sentences.push({ index, text: sentence, kind: 'special_discount' });
      issues.push({
        sentenceIndex: index,
        sentence,
        kind: 'special_discount',
        code: 'WHATSAPP_SPECIAL_DISCOUNT_APPROVAL_REQUIRED',
        message: '包含特价或特殊折扣表述，须关联管理员已批准的单客报价版本。',
      });
      return;
    }

    if (CERTIFICATION_PATTERNS.some((p) => p.test(sentence))) {
      hasCertificationClaim = true;
      hasProductFact = true;
      sentences.push({ index, text: sentence, kind: 'product_fact' });
      issues.push({
        sentenceIndex: index,
        sentence,
        kind: 'product_fact',
        code: 'CONTENT_EVIDENCE_REQUIRED',
        message: '包含认证或合规声明，须使用已核准的产品事实稿。',
      });
      return;
    }

    if (COMMERCIAL_COMMITMENT_PATTERNS.some((p) => p.test(sentence))) {
      hasCommercialCommitment = true;
      sentences.push({ index, text: sentence, kind: 'commercial_commitment' });
      issues.push({
        sentenceIndex: index,
        sentence,
        kind: 'commercial_commitment',
        code: 'WHATSAPP_QUOTE_OR_EVIDENCE_REQUIRED',
        message: '包含价格、交期或履约承诺，须关联有效单客报价版本或核准稿件。',
      });
      return;
    }

    if (TECHNICAL_UNIT_PATTERNS.some((p) => p.test(sentence))) {
      if (isPureBuyerClarificationSentence(sentence)) {
        clarificationCount += 1;
        sentences.push({ index, text: sentence, kind: 'clarification' });
        return;
      }
      hasProductFact = true;
      sentences.push({ index, text: sentence, kind: 'product_fact' });
      issues.push({
        sentenceIndex: index,
        sentence,
        kind: 'product_fact',
        code: 'CONTENT_EVIDENCE_REQUIRED',
        message: '包含产品规格或数量断言，请改写为客户需求确认问句，或关联已核准产品事实/单客报价。',
      });
      return;
    }

    if (isPureBuyerClarificationSentence(sentence)) {
      clarificationCount += 1;
      sentences.push({ index, text: sentence, kind: 'clarification' });
      return;
    }

    sentences.push({ index, text: sentence, kind: 'plain' });
  });

  const requiresEvidenceOrQuote =
    hasSpecialDiscount || hasCommercialCommitment || hasProductFact || hasCertificationClaim;
  const isPureClarification = !requiresEvidenceOrQuote && clarificationCount > 0;

  return {
    normalizedText,
    sentences,
    issues,
    hasSpecialDiscount,
    hasCommercialCommitment,
    hasProductFact,
    hasCertificationClaim,
    mentionsAttachment,
    isPureClarification,
    requiresEvidenceOrQuote,
  };
}

function rejectGuard(
  code: string,
  message: string,
  options: {
    issues?: WhatsappSentenceIssue[];
    recoveryActions?: string[];
    quoteVersionId?: string;
    quoteStatus?: string;
  } = {},
): never {
  throw new ConflictException({
    error: {
      code,
      message,
      issues: options.issues ?? [],
      recoveryActions: options.recoveryActions ?? [],
      ...(options.quoteVersionId ? { quoteVersionId: options.quoteVersionId } : {}),
      ...(options.quoteStatus ? { quoteStatus: options.quoteStatus } : {}),
    },
  });
}

@Injectable()
export class WhatsappContentGuardService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly contentEvidence: ContentEvidenceService,
  ) {}

  async assertActiveWorkspaceMember(workspaceId: string, actorUserId: string) {
    return this.prisma.withWorkspace(workspaceId, async (tx) => {
      const member = await tx.membership.findFirst({
        where: {
          workspaceId,
          userId: actorUserId,
          status: 'active',
          user: { status: 'active' },
          workspace: { status: 'ACTIVE' },
        },
        select: { id: true, role: true },
      });
      if (!member) {
        rejectGuard(
          'WHATSAPP_ACTOR_MEMBERSHIP_INACTIVE',
          '当前账号已不再是有效工作空间成员，无法继续对外发送。',
          { recoveryActions: ['refresh_session'] },
        );
      }
      return { membershipId: member.id, admin: member.role === 'admin' };
    });
  }

  /**
   * 提交前评估并绑定 WhatsApp 回复授权（支持普通聊天、需求澄清、产品事实核准稿、单客报价及组合证据）。
   */
  async authorizeBeforeSubmit(input: WhatsappGuardAuthorizeInput): Promise<WhatsappGuardAuthorizeResult> {
    const member = await this.assertActiveWorkspaceMember(input.workspaceId, input.actorUserId);
    const analysis = analyzeWhatsappText(input.text, {
      verifiedQuotedClientText: input.verifiedQuotedClientText,
      attachmentCount: input.attachmentCount,
    });

    if (analysis.mentionsAttachment && input.attachmentCount === 0) {
      rejectGuard(
        'CHAT_ATTACHMENT_MENTION_MISSING',
        '正文提到附件，但当前未选择任何文件。请添加对应附件或修改正文后重试。',
        {
          issues: analysis.issues.filter((i) => i.code === 'CHAT_ATTACHMENT_MENTION_MISSING'),
          recoveryActions: ['add_attachment', 'rewrite'],
        },
      );
    }

    // 1. 若绑定了单客报价版本，优先完成严格单客报价授权校验
    if (input.quoteBinding) {
      await this.verifyQuoteVersionBinding(
        input.workspaceId,
        member,
        input.quoteBinding,
        analysis,
      );

      // 单客报价不能代替产品认证声明：若正文中出现认证/合规声明，要求同时绑定核准产品事实稿。
      let evidenceBound = false;
      if (input.evidenceDraftId) {
        const bound = await this.contentEvidence.bind(
          { workspaceId: input.workspaceId, userId: input.actorUserId },
          {
            purpose: 'whatsapp',
            id: input.commandId,
            text: input.text,
            target: input.target,
            attachments: input.attachmentsMeta,
          },
          input.evidenceDraftId,
        );
        evidenceBound = Boolean(bound);
      } else if (analysis.hasCertificationClaim) {
        rejectGuard(
          'CONTENT_EVIDENCE_REQUIRED',
          '单客报价不能代替产品认证或合规事实核准。请关联对应的核准产品资料稿，或移除未核准的认证声明。',
          {
            issues: analysis.issues.filter((i) => i.code === 'CONTENT_EVIDENCE_REQUIRED'),
            recoveryActions: ['select_evidence_draft', 'rewrite'],
            quoteVersionId: input.quoteBinding.quoteVersionId,
          },
        );
      }

      return {
        replyMode: 'quote',
        analysis,
        evidenceBound,
        quoteVersionId: input.quoteBinding.quoteVersionId,
      };
    }

    // 2. 未绑定报价版本但命中特价/特殊折扣 -> 强拦截
    if (analysis.hasSpecialDiscount) {
      rejectGuard(
        'WHATSAPP_SPECIAL_DISCOUNT_APPROVAL_REQUIRED',
        '正文包含特价或特殊折扣，请先在采购项目中创建单客报价版本并由管理员批准后再发送。',
        {
          issues: analysis.issues.filter((i) => i.kind === 'special_discount'),
          recoveryActions: ['create_quote', 'request_admin_approval', 'rewrite'],
        },
      );
    }

    // 3. 若显式绑定了产品证据稿，或正文包含商业/产品事实声明，走现有 ContentEvidence 绑定
    if (input.evidenceDraftId || analysis.requiresEvidenceOrQuote) {
      try {
        const bound = await this.contentEvidence.bind(
          { workspaceId: input.workspaceId, userId: input.actorUserId },
          {
            purpose: 'whatsapp',
            id: input.commandId,
            text: input.text,
            target: input.target,
            attachments: input.attachmentsMeta,
          },
          input.evidenceDraftId,
        );
        if (bound) {
          return {
            replyMode: 'evidence_draft',
            analysis,
            evidenceBound: true,
            quoteVersionId: null,
          };
        }
      } catch (error) {
        if (error instanceof ConflictException) {
          const recoveryActions = analysis.hasCommercialCommitment
            ? ['attach_quote', 'select_evidence_draft', 'rewrite']
            : ['select_evidence_draft', 'rewrite'];
          const summaryMsg = analysis.hasCommercialCommitment
            ? '正文包含价格、交期或商业承诺，尚未关联有效单客报价或核准稿件。草稿已保留。'
            : '正文包含需核实的产品规格或认证声明，请选用已核准的产品资料稿或改写为需求确认问句。草稿已保留。';
          rejectGuard('CONTENT_EVIDENCE_REQUIRED', summaryMsg, {
            issues: analysis.issues,
            recoveryActions,
          });
        }
        throw error;
      }
    }

    // 4. 普通聊天或纯需求澄清（无需产品证据稿）
    return {
      replyMode: analysis.isPureClarification ? 'clarification' : 'standard',
      analysis,
      evidenceBound: false,
      quoteVersionId: null,
    };
  }

  /**
   * Worker 执行期二次复核（Chatwoot 交接前 & 实际设备投递前）：
   * 无论是否有 ContentEvidenceDraft，都必须复核发件人当前成员资格、以及（若为报价）报价版本有效性。
   */
  async verifyBeforeExecution(input: {
    workspaceId: string;
    actorUserId: string;
    commandId: string;
    text: string;
    target: unknown;
    attachmentsMeta: unknown;
    attachmentSha256s: string[];
    quoteVersionId?: string | null;
    conversationId: string;
    recipientBindingHash?: string | null;
    requireEvidenceBinding?: boolean;
  }): Promise<void> {
    const member = await this.assertActiveWorkspaceMember(input.workspaceId, input.actorUserId);

    if (input.quoteVersionId) {
      if (!input.recipientBindingHash) {
        rejectGuard(
          'WHATSAPP_QUOTE_RECIPIENT_MISMATCH',
          '缺少当前收件人绑定指纹，已阻止发出单客报价。',
        );
      }
      const analysis = analyzeWhatsappText(input.text, {
        attachmentCount: input.attachmentSha256s.length,
      });
      await this.verifyQuoteVersionBinding(
        input.workspaceId,
        member,
        {
          quoteVersionId: input.quoteVersionId,
          conversationId: input.conversationId,
          recipientBindingHash: input.recipientBindingHash,
          attachmentSha256s: input.attachmentSha256s,
        },
        analysis,
      );
    }

    // 若已绑定产品证据稿，调用既有引擎 /current 实时复核
    await this.contentEvidence.verify(input.workspaceId, {
      purpose: 'whatsapp',
      id: input.commandId,
      text: input.text,
      target: input.target,
      attachments: input.attachmentsMeta,
      required: Boolean(input.requireEvidenceBinding),
    });
  }

  /**
   * 在创建渠道命令前，于主库按幂等键登记或复用单客报价发送意图（prepared 状态）。
   */
  async prepareQuoteDispatch(input: {
    workspaceId: string;
    actorUserId: string;
    quoteVersionId: string;
    conversationId: string;
    channelAccountId: string;
    connectionGeneration: number;
    recipientBindingHash: string;
    actualBodyHash: string;
    attachmentManifestHash: string;
    evidenceDraftId?: string | null;
    idempotencyKey: string;
    requestDigest: string;
  }): Promise<{ dispatchId: string; existingChannelCommandId: string | null; state: string }> {
    const member = await this.assertActiveWorkspaceMember(input.workspaceId, input.actorUserId);
    return this.prisma.withWorkspace(input.workspaceId, async (tx) => {
      const existing = await tx.purchaseQuoteDispatch.findUnique({
        where: {
          workspaceId_idempotencyKey: {
            workspaceId: input.workspaceId,
            idempotencyKey: input.idempotencyKey,
          },
        },
        select: {
          id: true,
          requestDigest: true,
          channelCommandId: true,
          state: true,
        },
      });
      if (existing) {
        if (existing.requestDigest !== input.requestDigest) {
          rejectGuard(
            'WHATSAPP_QUOTE_DISPATCH_IDEMPOTENCY_CONFLICT',
            '该发送请求编号已用于其他报价或内容，请重新发起发送。',
          );
        }
        return {
          dispatchId: existing.id,
          existingChannelCommandId: existing.channelCommandId,
          state: existing.state,
        };
      }
      const created = await tx.purchaseQuoteDispatch.create({
        data: {
          workspaceId: input.workspaceId,
          quoteVersionId: input.quoteVersionId,
          actorMembershipId: member.membershipId,
          conversationId: input.conversationId,
          channelAccountId: input.channelAccountId,
          connectionGeneration: BigInt(input.connectionGeneration),
          recipientBindingHash: input.recipientBindingHash,
          actualBodyHash: input.actualBodyHash,
          attachmentManifestHash: input.attachmentManifestHash,
          evidenceDraftId: input.evidenceDraftId ?? null,
          idempotencyKey: input.idempotencyKey,
          requestDigest: input.requestDigest,
          state: 'prepared',
        },
        select: { id: true, channelCommandId: true, state: true },
      });
      return {
        dispatchId: created.id,
        existingChannelCommandId: created.channelCommandId,
        state: created.state,
      };
    });
  }

  /**
   * 渠道命令入库后回填 channelCommandId 与 accepted 状态。
   */
  async attachCommandToQuoteDispatch(input: {
    workspaceId: string;
    dispatchId: string;
    channelCommandId: string;
  }): Promise<void> {
    await this.prisma.withWorkspace(input.workspaceId, async (tx) => {
      await tx.purchaseQuoteDispatch.updateMany({
        where: { workspaceId: input.workspaceId, id: input.dispatchId },
        data: {
          channelCommandId: input.channelCommandId,
          state: 'accepted',
          lastObservedAt: new Date(),
        },
      });
    });
  }

  /**
   * 供独立渠道 Worker 同步设备逐件投递状态到主库报价发送记录（不触发任何二次发送）。
   */
  async syncQuoteDispatchFromWorker(input: {
    workspaceId: string;
    channelCommandId: string;
    state: 'accepted' | 'device_submitted' | 'partial' | 'unknown' | 'action_required' | 'failed';
    deliveryItems?: unknown;
    lastFailureCode?: string | null;
    deviceSubmittedAt?: Date | null;
  }): Promise<void> {
    await this.prisma.withWorkspace(input.workspaceId, async (tx) => {
      const existing = await tx.purchaseQuoteDispatch.findFirst({
        where: { workspaceId: input.workspaceId, channelCommandId: input.channelCommandId },
        select: { id: true, deviceSubmittedAt: true },
      });
      if (!existing) return;
      await tx.purchaseQuoteDispatch.updateMany({
        where: { workspaceId: input.workspaceId, id: existing.id },
        data: {
          state: input.state,
          ...(input.deliveryItems !== undefined ? { deliveryItemsJson: input.deliveryItems as object } : {}),
          lastFailureCode: input.lastFailureCode ?? null,
          lastObservedAt: new Date(),
          ...(input.deviceSubmittedAt && !existing.deviceSubmittedAt
            ? { deviceSubmittedAt: input.deviceSubmittedAt }
            : {}),
        },
      });
    });
  }

  private async verifyQuoteVersionBinding(
    workspaceId: string,
    member: { membershipId: string; admin: boolean },
    binding: WhatsappQuoteBindingInput,
    analysis: WhatsappTextAnalysis,
  ): Promise<void> {
    await this.prisma.withWorkspace(workspaceId, async (tx) => {
      const space = await tx.workspace.findUnique({
        where: { id: workspaceId },
        select: { status: true, onboardingCompanyId: true, purchaseMode: true },
      });
      if (space?.status !== 'ACTIVE' || space.purchaseMode?.mode !== 'active') {
        rejectGuard('PURCHASE_INACTIVE', '工作空间采购功能未启用或已暂停，无法发出单客报价。', {
          quoteVersionId: binding.quoteVersionId,
        });
      }

      const quote = await tx.purchaseQuoteVersion.findFirst({
        where: { workspaceId, id: binding.quoteVersionId },
        include: {
          project: {
            select: {
              id: true,
              sellerCompanyId: true,
              buyerId: true,
              ownerMembershipId: true,
              owner: { select: { status: true, user: { select: { status: true } } } },
            },
          },
          attachments: { orderBy: { ordinal: 'asc' }, select: { sha256: true, originalFilename: true } },
        },
      });
      if (!quote) {
        rejectGuard('WHATSAPP_QUOTE_NOT_FOUND', '未找到关联的单客报价版本，请重新选择。', {
          recoveryActions: ['select_quote'],
        });
      }

      const activeOwnerId =
        quote.project.owner?.status === 'active' && quote.project.owner.user.status === 'active'
          ? quote.project.ownerMembershipId
          : null;
      if (!member.admin && activeOwnerId !== member.membershipId) {
        rejectGuard(
          'WHATSAPP_QUOTE_PERMISSION_DENIED',
          '当前成员无该采购项目的报价发送权限（需项目负责人或工作空间管理员）。',
          { quoteVersionId: quote.id, quoteStatus: quote.status },
        );
      }

      if (
        quote.project.sellerCompanyId !== quote.sellerCompanyId ||
        quote.project.buyerId !== quote.buyerId
      ) {
        rejectGuard(
          'WHATSAPP_QUOTE_BUYER_MISMATCH',
          '采购项目的买方或卖家已变化，原报价版本不再适用，请创建新版本。',
          { quoteVersionId: quote.id, quoteStatus: quote.status, recoveryActions: ['create_quote_revision'] },
        );
      }

      if (
        quote.conversationId !== binding.conversationId ||
        quote.recipientBindingHash !== binding.recipientBindingHash
      ) {
        rejectGuard(
          'WHATSAPP_QUOTE_RECIPIENT_MISMATCH',
          '当前会话或收件人与报价版本绑定对象不符，系统已阻止错发，请核对客户后再新建报价。',
          { quoteVersionId: quote.id, quoteStatus: quote.status, recoveryActions: ['create_quote'] },
        );
      }

      if (quote.status === 'revoked' || quote.status === 'superseded') {
        rejectGuard(
          'WHATSAPP_QUOTE_REVOKED_OR_SUPERSEDED',
          quote.status === 'revoked'
            ? '该报价版本已撤销，不能继续发送。'
            : '该报价版本已被新版本替代，请改用最新版本。',
          { quoteVersionId: quote.id, quoteStatus: quote.status, recoveryActions: ['select_latest_quote'] },
        );
      }

      if (quote.validUntil.getTime() <= Date.now()) {
        rejectGuard(
          'WHATSAPP_QUOTE_EXPIRED',
          '该报价版本已过有效期，请基于此版本创建新版本后发送。',
          { quoteVersionId: quote.id, quoteStatus: 'expired', recoveryActions: ['create_quote_revision'] },
        );
      }

      const needsAdminApproval = quote.specialDiscount || analysis.hasSpecialDiscount;
      if (needsAdminApproval) {
        if (quote.status !== 'approved' || !quote.approvedByMembershipId || !quote.approvedAt) {
          rejectGuard(
            'WHATSAPP_SPECIAL_DISCOUNT_APPROVAL_REQUIRED',
            '此报价涉及特价或特殊折扣，需工作空间管理员批准后方可发送。',
            { quoteVersionId: quote.id, quoteStatus: quote.status, recoveryActions: ['request_admin_approval'] },
          );
        }
        // 核验批准人在当前空间仍为活跃管理员
        const approver = await tx.membership.findFirst({
          where: {
            workspaceId,
            id: quote.approvedByMembershipId,
            role: 'admin',
            status: 'active',
            user: { status: 'active' },
          },
          select: { id: true },
        });
        if (!approver) {
          rejectGuard(
            'WHATSAPP_QUOTE_APPROVER_INACTIVE',
            '原特价批准人管理员资格已失效，请由现任管理员重新批准后再发送。',
            { quoteVersionId: quote.id, quoteStatus: quote.status, recoveryActions: ['request_admin_approval'] },
          );
        }
      } else if (quote.status !== 'confirmed' && quote.status !== 'approved') {
        rejectGuard(
          'WHATSAPP_QUOTE_NOT_CONFIRMED',
          '该单客报价仍处于草稿或待确认状态，请先确认报价条款后再发送。',
          { quoteVersionId: quote.id, quoteStatus: quote.status, recoveryActions: ['confirm_quote'] },
        );
      }

      const pendingFields = Array.isArray(quote.pendingFields) ? quote.pendingFields : [];
      if (pendingFields.length > 0) {
        rejectGuard(
          'WHATSAPP_QUOTE_PENDING_FIELDS',
          '该报价版本仍有未确认条款，请补齐并创建确认版本后再发出。',
          { quoteVersionId: quote.id, quoteStatus: quote.status, recoveryActions: ['create_quote_revision'] },
        );
      }

      // 若报价版本绑定了专属附件，则本次实际发送的附件必须包含且严格匹配这些文件（顺序与哈希一致）。
      if (quote.attachments.length > 0) {
        const expected = quote.attachments.map((a) => a.sha256);
        const actual = binding.attachmentSha256s;
        if (
          expected.length !== actual.length ||
          expected.some((hash, idx) => hash !== actual[idx])
        ) {
          rejectGuard(
            'WHATSAPP_QUOTE_ATTACHMENT_MISMATCH',
            '实际准备发送的附件与该单客报价版本绑定的附件不一致，请核对附件清单后重试。',
            { quoteVersionId: quote.id, quoteStatus: quote.status, recoveryActions: ['sync_quote_attachments'] },
          );
        }
      }
    });
  }
}

export function computeRecipientBindingHash(input: {
  workspaceId: string;
  conversationId: string;
  peerCanonicalKey: string;
}): string {
  return digest([input.workspaceId, input.conversationId, input.peerCanonicalKey.trim().toLowerCase()]);
}
