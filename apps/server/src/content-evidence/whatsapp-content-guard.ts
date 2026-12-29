import { isUtf8 } from 'node:buffer';
import { normalizeChatAttachmentMimeType } from '../channels/chat/chat-attachment-policy.js';
import { ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import {
  canReadPurchaseProjectQuotes,
  canWritePurchaseProject,
  PROJECT_OWNER_SELECT,
} from '../purchases/purchase-sources.js';
import { lockActiveOwner } from '../followup/ownership.js';
import { PrismaService } from '../shared/prisma.service.js';
import { personalAuthorityCurrent } from '../tenant/personal-authority.js';
import { containsInternalInfo, ContentEvidenceService, digest } from './content-evidence.service.js';

type CustomerAttachment = { filename: string; mimeType: string; bytes: Buffer };

export function containsInternalAttachmentInfo(file: CustomerAttachment) {
  if (containsInternalInfo(file.filename.replace(/[._-]+/gu, ' '))) return true;
  const mimeType = normalizeChatAttachmentMimeType(file.mimeType);
  if (mimeType !== 'text/plain' && mimeType !== 'text/csv') return false;
  // The chat file inspector accepts both UTF-8 and legacy Chinese text.
  const text = isUtf8(file.bytes) ? file.bytes.toString('utf8') : new TextDecoder('gb18030').decode(file.bytes);
  return containsInternalInfo(text);
}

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
  uploadedAttachments: readonly CustomerAttachment[];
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
// 注意：支持 `%` 前后空格可选、无冒号空格写法，以及介词/系词后空白可选（兼容 `Discount 20%`、`Discount 12.5%`、`Discount of20%`、`Discount up to20%`、`Discount is20%`、`20%off`、`Discount: 12.5%`）。
const SPECIAL_DISCOUNT_PATTERNS: RegExp[] = [
  /(?:客户特价|(?:客户|买家)专(?:属|享)|协议特价|保密报价|独家(?:折扣|特价|报价)|特殊折扣|特批价|额外折扣|打[一二三四五六七八九\d]+(?:\.\d+)?折|(?:优惠|减免|折扣)\s*[:：为是]?\s*\d+(?:\.\d+)?\s*%)/iu,
  /\b(?:special\s+price|exclusive\s+price|customer[- ]only\s+price|confidential\s+price|buyer[- ]specific\s+(?:price|quote|terms?)|extra\s+discount|special\s+discount)\b/iu,
  /(?:\b\d+(?:\.\d+)?\s*(?:%\s*(?:off|discount|rebate)\b|\s*(?:percent|pct)\s*(?:off|discount|rebate)\b)|\b(?:discount|rebate|price\s+cut)\s*(?:(?:of|at|is|up\s+to|[:=–-])\s*)?\d+(?:\.\d+)?\s*(?:%|\s*(?:percent|pct)\b))/iu,
  /\b(?:give|offer|grant|apply|accept|approve)\s+(?:you\s+)?(?:a|an|our|the)?\s*(?:\d+(?:\.\d+)?\s*(?:%|\s*(?:percent|pct)\b)\s*)?(?:discount|rebate|price\s+cut|special\s+price)\b/iu,
];

// 产品认证/合规声明：只能由引擎核准的产品事实背书，不能仅靠单客报价绕过（兼容连字符/斜杠/空格写法如 CE-certified）。
const CERTIFICATION_PATTERNS: RegExp[] = [
  /(?:ATEX|T[ÜU]V|RoHS|FCC|REACH|SGS|CSA|ETL|CCC|NSF|GMP|HACCP|ISO[\s\-]?\d+|IATF[\s\-]?\d+|IEC[\s\-]?\d+|EN[\s\-]?\d+|ASTM[\s\-]?\w+|\bCE\b|\bFDA\b|\bUL\b)(?:[\s\-/]+(?:approved|certified|compliant|compliance|mark|marked|listed|registered|certificate|certification|standard)\b|(?:认证|证书|合格|合规|标准))/iu,
  /(?:通过|取得|获得|具备|拥有).{0,16}(?:认证|证书|检测报告)/u,
  /\b(?:certified\s+(?:to|by|under|for|as)|complies\s+with|in\s+compliance\s+with)\b/iu,
];

// 明确商业价格、交期、付款条件、贸易条款、有效期或履约承诺（即便写成反问句或一般现在时也不能当澄清放行）。
const COMMERCIAL_COMMITMENT_PATTERNS: RegExp[] = [
  /(?:[$€£¥]|\b(?:USD|EUR|CNY|RMB|GBP|JPY|AUD|CAD|CHF|HKD|SGD|MXN)\b)\s*\d|\d+(?:\.\d+)?\s*(?:USD|EUR|CNY|RMB|GBP|JPY|AUD|CAD|CHF|美元|欧元|人民币|英镑|日元|元\s*\/)/iu,
  /(?:现货.{0,4}发|(?:当天|立即|次日|明天|明日|周[一二三四五六日天]|星期[一二三四五六日天]|下周|本周)(?:发货|发出|送达|交货|出货)|保证.{0,15}(?:交货|交付|发货|到货|价格|质保)|承诺.{0,15}(?:交货|交付|发货|到货|价格|质保)|(?:交期|发货期|货期|交货期|质保期?|保修期?|有效期)\s*[:：为是]?\s*\d+\s*(?:个?工作日|天|日|周|个?月|年|小时)|(?:付款(?:方式|条件)|账期|结算方式)\s*[:：为是])/u,
  /\b(?:guaranteed\s+delivery|we\s+(?:can|will|shall|do|usually|normally)?\s*(?:deliver|ship|dispatch|guarantee|offer|quote)\b|our\s+(?:price|unit\s+price|quote|moq|lead\s+time|payment\s+terms?|warranty|validity)\s+(?:is|are)\b|quoted\s+at\b|(?:deliver|delivery|ship|shipping|dispatch|arrives?)\s+(?:today|tomorrow|immediately|(?:on|by)\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|\d{1,4})\b|(?:in|within)\s+\d+\s*(?:hours?|days?|weeks?|months?)\b)|lead\s+time\s*(?:is|of|[:=])?\s*\d+\s*(?:hours?|days?|weeks?|months?)\b|Lieferzeit.{0,12}\d+\s*(?:Tage[n]?|Wochen?)\b)/iu,
  /(?:\bpayment(?:\s+terms?)?\s*[:=]|\b(?:cash\s+in\s+advance|net\s+\d+(?:\s*days?)?|t\/t(?:\s+(?:\d+%|in\s+advance|net))?|l\/c\s+(?:at\s+sight|\d+)|o\/a\s*\d+|d\/p|d\/a)\b|\b\d+(?:\.\d+)?\s*(?:%|\s*percent\b)\s*(?:deposit|advance|down\s+payment|balance)\b|\b(?:FOB|CIF|DDP|EXW|FCA|DAP|CFR|CIP)\s+[A-Za-z0-9]|\bvalid\s+(?:until|till|through|for\s+\d+)\b|\bwarranty\s*(?:of|for|[:=]|is)?\s*\d+\s*(?:months?|years?)\b)/iu,
  /(?:报价|单价|总价|出厂价|离岸价|到岸价|FOB|CIF|DDP|EXW|CFR|FCA|DAP)\s*[:：为是]?\s*(?:[$€£¥]|USD|EUR|CNY|RMB|GBP)?\s*\d/iu,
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
  /\b(?:please\s+find\s+attached|(?:we|i)(?:\s+have|['’]ve)?\s+attached|see\s+attached|attached\s+(?:is|are|please|file|pdf|quote|quotation|catalog|sheet))\b/iu,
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

// 报价正文附加句中的受控商业条款关键词（完整覆盖交期、运费/发货、付款、账期、贸易条款、有效期、质保、MOQ、价格与折扣）
const QUOTE_CONTROLLED_EXTRA_TERM_RE =
  /(?:\b(?:payment(?:\s+terms?)?|cash\s+in\s+advance|net\s*\d+|deposit|balance|t\/t|l\/c|o\/a|fob|cif|ddp|exw|fca|dap|cfr|cip|incoterms?|valid(?:ity)?|expir(?:es?|ing|y)|warranty|guarantee|moq|lead\s*time|delivery|ship(?:ping|ment)?|dispatch|freight|discount|rebate|price|unit\s+price|total\s+price)\b|\b\d+(?:\.\d+)?\s*%\s*off\b|(?:付款|账期|预付|定金|尾款|结算方式|贸易条款|有效期|质保|保修|起订量|交期|货期|发货|交货|运费|包邮|含运费|折扣|特价|报价|单价|总价))/iu;

// 非物流地址类受控词：剥离纯收货地址/目的港名词短语后，若句中其余部分仍含任何受控商业词、运费承担方式或时效表达（含 5days / ETA 等无空格写法），一律拒绝；不误拦地理范围表达如 within London
const QUOTE_NON_LOGISTICS_CONTROLLED_RE =
  /(?:\b(?:payment(?:\s+terms?)?|cash\s+in\s+advance|net\s*\d+|deposit|balance|t\/t|l\/c|o\/a|fob|cif|ddp|exw|fca|dap|cfr|cip|incoterms?|valid(?:ity)?|expir(?:es?|ing|y)|warranty|guarantee|moq|lead\s*time|eta|arrival|freight|free|included|prepaid|collect|expense|cost|charge|fee|business\s+days?|days?|weeks?|months?|hours?|years?|discount|rebate|price|unit\s+price|total\s+price)\b|\b\d+(?:\.\d+)?\s*%|\b\d+(?:\.\d+)?\s*(?:hours?|days?|weeks?|months?|years?)\b|\bwithin\s+(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b|(?:付款|账期|预付|定金|尾款|贸易条款|有效期|质保|保修|起订量|交期|货期|运费|包邮|含运费|到付|预付运费|免费|费用|工作日|天内|周内|折扣|特价|报价|单价|总价))/iu;

const LOGISTICS_INFO_NOUN_PHRASE_RE =
  /(?:\b(?:delivery|shipping)\s+(?:address|port|city|location|destination|details?|info|contact|consignee)\b|(?:收货地址|送货地址|目的港|收货人|收件信息))/giu;

const QUOTE_DISPATCH_ALREADY_ATTEMPTED_STATES = new Set([
  'device_submitted',
  'external_recorded',
  'partial',
  'unknown',
]);

const QUOTE_DISPATCH_ALLOWED_PRE_EXECUTION_STATES = new Set([
  'prepared',
  'accepted',
]);

/**
 * 判断单客报价既有逐件投递记录中是否已出现交接、未知、进行中或不可证明安全的条目（fail-closed）。
 * 仅读取既有 purchase_quote_dispatch.delivery_items_json，不增加长期留存。
 */
export function hasAttemptedQuoteDeliveryItems(deliveryItemsJson: unknown): boolean {
  if (deliveryItemsJson === null || deliveryItemsJson === undefined) return false;
  if (!Array.isArray(deliveryItemsJson)) return true;
  return deliveryItemsJson.some((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return true;
    const item = entry as Record<string, unknown>;
    const status = typeof item.status === 'string' ? item.status.trim() : '';
    const platformMessageId =
      typeof item.platformMessageId === 'string'
        ? item.platformMessageId.trim()
        : typeof item.platform_message_id === 'string'
          ? item.platform_message_id.trim()
          : '';
    if (platformMessageId.length > 0) return true;
    if (status === 'failed' || status === 'not_attempted') return false;
    return true;
  });
}

/**
 * 发前校验主库 purchase_quote_dispatch 状态与既有可证记录：
 * 已交接（device_submitted / external_recorded）、部分发出（partial）、结果未知（unknown），
 * 或已存在设备交接时间/客户确认/结果登记/逐件交接记录时，一律禁止自动再发。
 */
export function evaluateQuoteDispatchPreExecution(
  dispatch: {
    state: string;
    channelCommandId?: string | null;
    deviceSubmittedAt?: Date | string | null;
    customerConfirmedAt?: Date | string | null;
    purchaseEventId?: string | null;
    deliveryItemsJson?: unknown;
  },
  commandId?: string,
): { eligible: true } | { eligible: false; code: string; message: string } {
  if (commandId && dispatch.channelCommandId && dispatch.channelCommandId !== commandId) {
    return {
      eligible: false,
      code: 'WHATSAPP_QUOTE_DISPATCH_COMMAND_CONFLICT',
      message: '报价发送记录已绑定另一条渠道命令，禁止自动外发。',
    };
  }
  if (
    QUOTE_DISPATCH_ALREADY_ATTEMPTED_STATES.has(dispatch.state) ||
    (dispatch.deviceSubmittedAt !== null && dispatch.deviceSubmittedAt !== undefined) ||
    (dispatch.customerConfirmedAt !== null && dispatch.customerConfirmedAt !== undefined) ||
    (dispatch.purchaseEventId !== null && dispatch.purchaseEventId !== undefined) ||
    hasAttemptedQuoteDeliveryItems(dispatch.deliveryItemsJson)
  ) {
    return {
      eligible: false,
      code: 'WHATSAPP_QUOTE_DISPATCH_ALREADY_ATTEMPTED',
      message: '该单客报价已交接设备、部分发出或发送结果未知，已阻止自动重发。请先人工核对手机 WhatsApp 聊天记录后再决定后续处理。',
    };
  }
  if (!QUOTE_DISPATCH_ALLOWED_PRE_EXECUTION_STATES.has(dispatch.state)) {
    return {
      eligible: false,
      code: 'WHATSAPP_QUOTE_DISPATCH_NOT_ELIGIBLE',
      message: '该单客报价发送记录已处于终态或待人工处理，不能自动继续外发。请核对原状态后如需发送请重新发起。',
    };
  }
  return { eligible: true };
}

/**
 * 严格规范化出站正文换行与首尾空白（不做 NFKC 字符等价归一化，防止兼容字符被静默篡改）。
 */
export function normalizeDeliveryLineEndings(text: string): string {
  return text.replace(/\r\n?/gu, '\n').trim();
}

function splitSentences(normalized: string): string[] {
  const result: string[] = [];
  for (const rawLine of normalized.split(/\r?\n+/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('>')) {
      result.push(line);
      continue;
    }
    // 保留数字内部小数点（如 12.5%、USD 100.00），避免把小数错误拆分成两句。
    const parts = line.match(/(?:\d+\.\d+|[^.?!。？！])+(?:[.?!。？！]+|$)/gu) ?? [line];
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

function canonicalLines(text: string): string[] {
  return text
    .normalize('NFKC')
    .split(/\r?\n+/u)
    .map((line) => line.replace(/\s+/gu, ' ').trim())
    .filter(Boolean);
}

function matchesVerifiedClientQuote(sentence: string, verifiedQuotedClientText: string | null | undefined): boolean {
  if (!verifiedQuotedClientText?.trim()) return false;
  const candidate = normalizeForQuoteMatch(sentence);
  if (candidate.length < 2) return false;
  const clientNormalized = normalizeForQuoteMatch(verifiedQuotedClientText);
  if (!clientNormalized) return false;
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

/**
 * 逐句全维度检测（P1-01）：单句命中特价/折扣后绝不提前 return，
 * 同一句内若同时包含认证、交期、规格、附件声明，全部独立累计标记。
 */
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

    let primaryKind: WhatsappSentenceClassification = 'plain';

    if (ATTACHMENT_MENTION_PATTERNS.some((p) => p.test(sentence))) {
      mentionsAttachment = true;
      if ((options.attachmentCount ?? 0) === 0) {
        primaryKind = 'attachment_reference';
        issues.push({
          sentenceIndex: index,
          sentence,
          kind: 'attachment_reference',
          code: 'CHAT_ATTACHMENT_MENTION_MISSING',
          message: '正文提到附件，但当前未选择任何附件，请先添加文件或修改正文。',
        });
      }
    }

    const hitSpecial = SPECIAL_DISCOUNT_PATTERNS.some((p) => p.test(sentence));
    const hitCert = CERTIFICATION_PATTERNS.some((p) => p.test(sentence));
    const hitCommercial = COMMERCIAL_COMMITMENT_PATTERNS.some((p) => p.test(sentence));
    const hitTechnical = TECHNICAL_UNIT_PATTERNS.some((p) => p.test(sentence));

    if (hitSpecial) {
      hasSpecialDiscount = true;
      hasCommercialCommitment = true;
      primaryKind = 'special_discount';
      issues.push({
        sentenceIndex: index,
        sentence,
        kind: 'special_discount',
        code: 'WHATSAPP_SPECIAL_DISCOUNT_APPROVAL_REQUIRED',
        message: '包含特价或特殊折扣表述，须关联管理员已批准的单客报价版本。',
      });
    }

    if (hitCert) {
      hasCertificationClaim = true;
      hasProductFact = true;
      if (primaryKind === 'plain') primaryKind = 'product_fact';
      issues.push({
        sentenceIndex: index,
        sentence,
        kind: 'product_fact',
        code: 'CONTENT_EVIDENCE_REQUIRED',
        message: '包含认证或合规声明，须使用已核准的产品事实稿。',
      });
    }

    if (hitCommercial && !hitSpecial) {
      hasCommercialCommitment = true;
      if (primaryKind === 'plain') primaryKind = 'commercial_commitment';
      issues.push({
        sentenceIndex: index,
        sentence,
        kind: 'commercial_commitment',
        code: 'WHATSAPP_QUOTE_OR_EVIDENCE_REQUIRED',
        message: '包含价格、交期或履约承诺，须关联有效单客报价版本或核准稿件。',
      });
    }

    if (hitTechnical) {
      if (!hitSpecial && !hitCert && !hitCommercial && isPureBuyerClarificationSentence(sentence)) {
        clarificationCount += 1;
        if (primaryKind === 'plain') primaryKind = 'clarification';
      } else if (!hitCert) {
        hasProductFact = true;
        if (primaryKind === 'plain') primaryKind = 'product_fact';
        issues.push({
          sentenceIndex: index,
          sentence,
          kind: 'product_fact',
          code: 'CONTENT_EVIDENCE_REQUIRED',
          message: '包含产品规格或数量断言，请改写为客户需求确认问句，或关联已核准产品事实/单客报价。',
        });
      }
    } else if (!hitSpecial && !hitCert && !hitCommercial && isPureBuyerClarificationSentence(sentence)) {
      clarificationCount += 1;
      if (primaryKind === 'plain') primaryKind = 'clarification';
    }

    sentences.push({ index, text: sentence, kind: primaryKind });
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

/**
 * P0-03 严格核验实际发送正文是否忠实于已获批的单客报价条款：
 * 1) 必须包含服务端生成的全部不可变商业条款行（逐行规范化匹配，不得篡改单价/总价/数量/币种/交期/贸易条款/付款/有效期）；
 * 2) 剥离已获批条款行、礼貌寒暄、经核实的客户引用行之后，剩余附加文本的任意新商业承诺/特价/认证/产品规格均不得绕过核验。
 */
export function verifyQuoteBodyIntegrity(input: {
  actualText: string;
  canonicalQuoteSummary: string;
  verifiedQuotedClientText?: string | null;
  attachmentCount: number;
}): {
  matchesQuote: boolean;
  extraText: string;
  extraAnalysis: WhatsappTextAnalysis;
} {
  const quoteLines = canonicalLines(input.canonicalQuoteSummary);
  const actualLines = canonicalLines(input.actualText);
  if (quoteLines.length === 0) {
    return {
      matchesQuote: false,
      extraText: input.actualText,
      extraAnalysis: analyzeWhatsappText(input.actualText, {
        verifiedQuotedClientText: input.verifiedQuotedClientText,
        attachmentCount: input.attachmentCount,
      }),
    };
  }

  // 每一条获批的规范条款行都必须完整、逐字出现在实际发送正文中（防改价、改交期、删有效期）
  const remainingLines = [...actualLines];
  for (const requiredLine of quoteLines) {
    const idx = remainingLines.findIndex((line) => line === requiredLine);
    if (idx === -1) {
      return {
        matchesQuote: false,
        extraText: input.actualText,
        extraAnalysis: analyzeWhatsappText(input.actualText, {
          verifiedQuotedClientText: input.verifiedQuotedClientText,
          attachmentCount: input.attachmentCount,
        }),
      };
    }
    remainingLines.splice(idx, 1);
  }

  // P0-03：对除获批条款行之外的所有附加行逐行做完整分析，严禁因以寒暄开头而跳过整行检查；
  // 任何附加的商业承诺、特价折扣、受控商业条款（付款/账期/贸易条款/交期/有效期/质保/MOQ/价格）一律拒绝；
  // 附加行中的产品技术参数或认证声明会保留在 extraAnalysis 中，迫使调用方绑定有效产品证据稿。
  const extraText = remainingLines.join('\n');
  const extraAnalysis = extraText
    ? analyzeWhatsappText(extraText, {
        verifiedQuotedClientText: input.verifiedQuotedClientText,
        attachmentCount: input.attachmentCount,
      })
    : analyzeWhatsappText('', { attachmentCount: input.attachmentCount });

  if (extraAnalysis.hasCommercialCommitment || extraAnalysis.hasSpecialDiscount) {
    return { matchesQuote: false, extraText, extraAnalysis };
  }
  // P0-03：按单个句子逐句核验所有附加行；
  // 物流地址询问豁免采用“剥离纯收货信息名词短语后再检查余句”的方式：
  // 只有剥离 `delivery address` / `shipping contact` 等名词短语后，余句不再包含任何受控商业词、额外物流/交期/运费承担表述，
  // 且整句本身是纯买方澄清问句时，才允许放行。
  for (const line of remainingLines) {
    for (const sentence of splitSentences(line)) {
      if (matchesVerifiedClientQuote(sentence, input.verifiedQuotedClientText)) continue;
      if (QUOTE_CONTROLLED_EXTRA_TERM_RE.test(sentence)) {
        const sentenceAnalysis = analyzeWhatsappText(sentence, {
          verifiedQuotedClientText: input.verifiedQuotedClientText,
          attachmentCount: input.attachmentCount,
        });
        const strippedSentence = sentence.replace(LOGISTICS_INFO_NOUN_PHRASE_RE, ' ');
        const hadLogisticsInfoNoun = strippedSentence !== sentence;
        const isAllowedLogisticsClarification =
          hadLogisticsInfoNoun &&
          sentenceAnalysis.sentences.length === 1 &&
          sentenceAnalysis.isPureClarification &&
          !sentenceAnalysis.requiresEvidenceOrQuote &&
          !QUOTE_CONTROLLED_EXTRA_TERM_RE.test(strippedSentence) &&
          !QUOTE_NON_LOGISTICS_CONTROLLED_RE.test(strippedSentence);
        if (isAllowedLogisticsClarification) {
          continue;
        }
        return { matchesQuote: false, extraText, extraAnalysis };
      }
    }
  }
  return { matchesQuote: true, extraText, extraAnalysis };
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

function assertCustomerContent(text: string, files: readonly CustomerAttachment[] = []) {
  if (containsInternalInfo(text)) {
    rejectGuard('WHATSAPP_INTERNAL_INFO_FORBIDDEN', '请移除正文中的内部成本、底价或仅供内部的信息后再发送。', {
      recoveryActions: ['rewrite'],
    });
  }
  if (files.some(containsInternalAttachmentInfo)) {
    rejectGuard('WHATSAPP_INTERNAL_INFO_FORBIDDEN', '附件名或内容含内部成本、底价或仅供内部的信息，请更换附件后再发送。');
  }
}

@Injectable()
export class WhatsappContentGuardService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly contentEvidence: ContentEvidenceService,
  ) {}

  // Reuse the surrounding main transaction. Hold the project and appointment through
  // the prepared intent, channel INSERT or submission marker, never a provider call.
  async quoteSubmissionCurrent(workspaceId: string, actorUserId: string, quoteVersionId: string): Promise<boolean> {
    return this.prisma.withWorkspace(workspaceId, async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('workspace-membership'), hashtext(${workspaceId.toLowerCase()}))`;
      const [actor] = await tx.$queryRaw<Array<{ projectId: string; id: string; admin: boolean }>>`
        SELECT p.id AS "projectId", m.id, m.role='admin' AS admin
          FROM public.purchase_quote_version q
          JOIN public.purchase_project p ON p.workspace_id=q.workspace_id AND p.id=q.project_id
          JOIN public.membership m ON m.workspace_id=q.workspace_id AND m.user_id=${actorUserId}::uuid
          JOIN public.users u ON u.id=m.user_id
         WHERE q.workspace_id=${workspaceId}::uuid AND q.id=${quoteVersionId}::uuid
           AND m.status='active' AND u.status='active'
         FOR SHARE OF p, m, u`;
      if (!actor) return false;
      const project = await tx.purchaseProject.findFirst({
        where: { workspaceId, id: actor.projectId }, select: PROJECT_OWNER_SELECT,
      });
      if (!project || !canWritePurchaseProject(actor, project)) return false;
      return project.ownerMembershipId === null || lockActiveOwner(tx, workspaceId, project.ownerMembershipId, 'current');
    });
  }

  private async requireQuoteSubmission(workspaceId: string, userId: string, quoteVersionId: string) {
    if (!await this.quoteSubmissionCurrent(workspaceId, userId, quoteVersionId)) {
      rejectGuard('WHATSAPP_QUOTE_PERMISSION_DENIED', '当前无法发送此项目的报价，请核对项目负责人和发送权限。', {
        quoteVersionId,
      });
    }
  }

  // Uploads may outlive the original login. Only the short channel INSERT
  // runs under this lock. Existing commands use their own persisted issuance time.
  async withLiveCommandSession(
    actor: { workspaceId: string; userId: string; jti: string },
    insert: () => Promise<void>,
    quoteVersionId?: string,
  ): Promise<void> {
    await this.prisma.withWorkspace(actor.workspaceId, async tx => {
      if (quoteVersionId) await this.requireQuoteSubmission(actor.workspaceId, actor.userId, quoteVersionId);
      const [session] = await tx.$queryRaw<{ ok: boolean }[]>`
        SELECT true AS ok FROM public.session
         WHERE jti = ${actor.jti} AND realm = 'tenant' AND subject_type = 'user'
           AND subject_id = ${actor.userId} AND (workspace_id = ${actor.workspaceId}::uuid OR workspace_id IS NULL)
           AND revoked_at IS NULL AND expires_at AT TIME ZONE 'UTC' > clock_timestamp()
         FOR SHARE`;
      if (!session?.ok) {
        rejectGuard('WHATSAPP_ACTOR_MEMBERSHIP_INACTIVE', '登录已失效，请重新登录后核对发送内容。');
      }
      await insert();
    }, { requireTopLevel: true });
  }

  // Inside WorkspaceSubmissionGate, withWorkspace reuses the main transaction.
  // Keep the employment lock through the channel marker, never through a provider call.
  async commandActorCurrent(workspaceId: string, actorUserId: string, issuedAt: Date): Promise<boolean> {
    return this.prisma.withWorkspace(workspaceId, (tx) =>
      personalAuthorityCurrent(tx, workspaceId, actorUserId, issuedAt));
  }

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
   * 校验回执查询者为本空间有效成员（早于命令查询执行，防止已移除成员探测命令编号是否存在）。
   */
  async assertActiveMemberForStatusRead(actor: { workspaceId: string; userId: string }): Promise<void> {
    await this.prisma.withWorkspace(actor.workspaceId, async (tx) => {
      const me = await tx.membership.findFirst({
        where: {
          workspaceId: actor.workspaceId,
          userId: actor.userId,
          status: 'active',
          user: { status: 'active' },
        },
        select: { id: true },
      });
      if (!me) {
        throw new ForbiddenException({
          error: { code: 'CHAT_COMMAND_PERMISSION_REQUIRED', message: '当前成员无权查看该发送回执' },
        });
      }
    });
  }

  /**
   * 统一发送回执读取权限：
   * - 普通非报价回执：本人或工作空间管理员可读；
   * - 报价回执：按当前项目报价读取权限（管理员、现负责人、无主项目可读；离职负责人项目领取前隐藏；转派后按现负责人）。
   */
  async assertCanReadCommandStatus(
    actor: { workspaceId: string; userId: string },
    command: {
      actorId: string;
      replyMode: string;
      quoteVersionId: string | null;
      quoteDispatchId: string | null;
    },
  ): Promise<void> {
    const isQuote =
      command.replyMode === 'quote' ||
      command.quoteVersionId !== null ||
      command.quoteDispatchId !== null;
    await this.prisma.withWorkspace(actor.workspaceId, async (tx) => {
      const me = await tx.membership.findFirst({
        where: {
          workspaceId: actor.workspaceId,
          userId: actor.userId,
          status: 'active',
          user: { status: 'active' },
          ...(isQuote ? { workspace: { status: 'ACTIVE' } } : {}),
        },
        select: { id: true, role: true },
      });
      if (!me) {
        throw new ForbiddenException({
          error: { code: 'CHAT_COMMAND_PERMISSION_REQUIRED', message: '当前成员无权查看该发送回执' },
        });
      }
      const member = { id: me.id, admin: me.role === 'admin' };
      if (member.admin) return;
      if (!isQuote) {
        if (command.actorId !== actor.userId) {
          throw new ForbiddenException({
            error: { code: 'CHAT_COMMAND_PERMISSION_REQUIRED', message: '当前成员无权查看该发送回执' },
          });
        }
        return;
      }
      let quoteVersionId = command.quoteVersionId;
      if (!quoteVersionId && command.quoteDispatchId) {
        const dispatch = await tx.purchaseQuoteDispatch.findFirst({
          where: { workspaceId: actor.workspaceId, id: command.quoteDispatchId },
          select: { quoteVersionId: true },
        });
        quoteVersionId = dispatch?.quoteVersionId ?? null;
      }
      if (!quoteVersionId) {
        throw new ForbiddenException({
          error: { code: 'CHAT_COMMAND_PERMISSION_REQUIRED', message: '当前成员无权查看该发送回执' },
        });
      }
      const quote = await tx.purchaseQuoteVersion.findFirst({
        where: { workspaceId: actor.workspaceId, id: quoteVersionId },
        select: { project: { select: PROJECT_OWNER_SELECT } },
      });
      if (!quote || !canReadPurchaseProjectQuotes(member, quote.project)) {
        throw new ForbiddenException({
          error: { code: 'CHAT_COMMAND_PERMISSION_REQUIRED', message: '当前成员无权查看该发送回执' },
        });
      }
    });
  }

  /**
   * 提交前评估并绑定 WhatsApp 回复授权（支持普通聊天、需求澄清、产品事实核准稿、单客报价及组合证据）。
   */
  async authorizeBeforeSubmit(input: WhatsappGuardAuthorizeInput): Promise<WhatsappGuardAuthorizeResult> {
    const member = await this.assertActiveWorkspaceMember(input.workspaceId, input.actorUserId);
    assertCustomerContent(input.text, input.uploadedAttachments);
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

    // 1. 若绑定了单客报价版本，执行完整单客报价授权、正文条款一致性和完整附件集校验
    if (input.quoteBinding) {
      const { extraAnalysis } = await this.verifyQuoteVersionBinding(
        input.workspaceId,
        member,
        input.quoteBinding,
        input.text,
        analysis,
        input.verifiedQuotedClientText,
      );

      // 单客报价不能代替产品认证或额外产品规格声明：若出现认证声明或附加文本含未核准产品事实，必须同时绑定核准稿。
      const needsProductEvidence =
        analysis.hasCertificationClaim || extraAnalysis.hasProductFact || Boolean(input.evidenceDraftId);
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
        if (!bound) {
          rejectGuard(
            'CONTENT_EVIDENCE_REQUIRED',
            '所选核准产品资料稿与当前正文或附件不匹配，请重新选择或核对后发送。',
            {
              issues: analysis.issues.filter((i) => i.kind === 'product_fact'),
              recoveryActions: ['select_evidence_draft', 'rewrite'],
              quoteVersionId: input.quoteBinding.quoteVersionId,
            },
          );
        }
        evidenceBound = true;
      } else if (needsProductEvidence) {
        rejectGuard(
          'CONTENT_EVIDENCE_REQUIRED',
          '单客报价不能代替产品认证或额外技术规格核准。请同时关联核准产品资料稿，或移除未核准的认证/规格声明。',
          {
            issues: analysis.issues.filter((i) => i.kind === 'product_fact'),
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

    // 3. 若显式绑定了产品证据稿，或新 Guard 判定需要依据 -> 必须拿到有效 bound，绝不允许旧 bind() 返回空而放行（P0-02）
    if (input.evidenceDraftId || analysis.requiresEvidenceOrQuote) {
      let bound: boolean | undefined;
      try {
        bound = await this.contentEvidence.bind(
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
      } catch (error) {
        if (!(error instanceof ConflictException)) throw error;
        bound = false;
      }

      if (bound) {
        return {
          replyMode: 'evidence_draft',
          analysis,
          evidenceBound: true,
          quoteVersionId: null,
        };
      }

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
   * 复核发件人活跃成员资格、原正文一致性、报价版本/条款/附件/dispatch 快照一致性以及产品事实 /current。
   */
  async verifyBeforeExecution(input: {
    workspaceId: string;
    actorUserId: string;
    commandId: string;
    text: string;
    expectedBodyText?: string | null;
    target: unknown;
    attachmentsMeta: unknown;
    attachments: readonly CustomerAttachment[];
    attachmentSha256s: string[];
    quoteVersionId?: string | null;
    quoteDispatchId?: string | null;
    conversationId: string;
    recipientBindingHash?: string | null;
    requireEvidenceBinding?: boolean;
  }): Promise<void> {
    const member = await this.assertActiveWorkspaceMember(input.workspaceId, input.actorUserId);

    if (
      typeof input.expectedBodyText === 'string' &&
      normalizeDeliveryLineEndings(input.expectedBodyText) !== normalizeDeliveryLineEndings(input.text)
    ) {
      rejectGuard(
        'CHAT_DELIVERY_CONTENT_MISMATCH',
        '待发送正文与原提交确认内容不一致，已停止外发。请核对原草稿后重新确认。',
        { recoveryActions: ['rewrite'] },
      );
    }

    assertCustomerContent(input.text, input.attachments);
    let requireEvidence = Boolean(input.requireEvidenceBinding);

    if (!input.quoteVersionId && input.quoteDispatchId) {
      rejectGuard(
        'WHATSAPP_QUOTE_DISPATCH_SNAPSHOT_MISMATCH',
        '报价发送快照缺少关联的单客报价版本，已阻止外发。',
      );
    }

    if (input.quoteVersionId) {
      if (!input.recipientBindingHash) {
        rejectGuard(
          'WHATSAPP_QUOTE_RECIPIENT_MISMATCH',
          '缺少当前收件人绑定指纹，已阻止发出单客报价。',
        );
      }
      // P0-03：已绑定报价版本的执行期命令必须持有有效发送快照 ID，缺失即阻断外发。
      if (!input.quoteDispatchId) {
        rejectGuard(
          'WHATSAPP_QUOTE_DISPATCH_SNAPSHOT_MISSING',
          '缺少报价授权发送快照，已阻止外发。请重新发起报价发送。',
          { quoteVersionId: input.quoteVersionId },
        );
      }

      // 核对主库授权快照（实际正文哈希、附件清单哈希、是否组合绑定产品证据稿，以及既有交接/部分/未知防重发状态）
      const dispatchSnapshot = await this.prisma.withWorkspace(input.workspaceId, async (tx) => {
        const dispatch = await tx.purchaseQuoteDispatch.findFirst({
          where: { workspaceId: input.workspaceId, id: input.quoteDispatchId! },
          select: {
            quoteVersionId: true,
            conversationId: true,
            recipientBindingHash: true,
            actualBodyHash: true,
            attachmentManifestHash: true,
            evidenceDraftId: true,
            channelCommandId: true,
            state: true,
            deliveryItemsJson: true,
            deviceSubmittedAt: true,
            customerConfirmedAt: true,
            purchaseEventId: true,
          },
        });
        const expectedBodyHash = digest(normalizeDeliveryLineEndings(input.text));
        if (
          !dispatch ||
          dispatch.quoteVersionId !== input.quoteVersionId ||
          dispatch.conversationId !== input.conversationId ||
          dispatch.recipientBindingHash !== input.recipientBindingHash ||
          dispatch.actualBodyHash !== expectedBodyHash ||
          dispatch.attachmentManifestHash !== digest(input.attachmentSha256s)
        ) {
          rejectGuard(
            'WHATSAPP_QUOTE_DISPATCH_SNAPSHOT_MISMATCH',
            '实际发送内容或附件与报价授权快照不一致，已阻止外发。',
            { quoteVersionId: input.quoteVersionId ?? undefined },
          );
        }
        const eligibility = evaluateQuoteDispatchPreExecution(dispatch, input.commandId);
        if (!eligibility.eligible) {
          rejectGuard(eligibility.code, eligibility.message, {
            quoteVersionId: input.quoteVersionId ?? undefined,
            quoteStatus: dispatch.state,
            recoveryActions: ['verify_device_chat_history'],
          });
        }
        return dispatch;
      });
      if (dispatchSnapshot.evidenceDraftId) {
        requireEvidence = true;
      }

      const analysis = analyzeWhatsappText(input.text, {
        attachmentCount: input.attachmentSha256s.length,
      });
      const { extraAnalysis } = await this.verifyQuoteVersionBinding(
        input.workspaceId,
        member,
        {
          quoteVersionId: input.quoteVersionId,
          conversationId: input.conversationId,
          recipientBindingHash: input.recipientBindingHash,
          attachmentSha256s: input.attachmentSha256s,
        },
        input.text,
        analysis,
      );
      if (
        analysis.hasCertificationClaim ||
        extraAnalysis.hasProductFact ||
        extraAnalysis.hasCertificationClaim
      ) {
        requireEvidence = true;
      }
    }

    // 若已绑定产品证据稿（含单客报价+产品事实组合发送），调用既有引擎 /current 实时复核
    await this.contentEvidence.verify(input.workspaceId, {
      purpose: 'whatsapp',
      id: input.commandId,
      text: input.text,
      target: input.target,
      attachments: input.attachmentsMeta,
      required: requireEvidence,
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
          quoteVersionId: true,
          actorMembershipId: true,
          requestDigest: true,
          channelCommandId: true,
          state: true,
          deliveryItemsJson: true,
          deviceSubmittedAt: true,
          customerConfirmedAt: true,
          purchaseEventId: true,
        },
      });
      if (existing) {
        if (
          existing.quoteVersionId.toLowerCase() !== input.quoteVersionId.toLowerCase() ||
          existing.actorMembershipId !== member.membershipId ||
          existing.requestDigest !== input.requestDigest
        ) {
          rejectGuard(
            'WHATSAPP_QUOTE_DISPATCH_IDEMPOTENCY_CONFLICT',
            '该发送请求编号已用于其他报价或内容，请重新发起发送。',
          );
        }
        if (!existing.channelCommandId) {
          const eligibility = evaluateQuoteDispatchPreExecution(existing);
          if (!eligibility.eligible) {
            rejectGuard(eligibility.code, eligibility.message, {
              quoteVersionId: input.quoteVersionId,
              quoteStatus: existing.state,
              recoveryActions: ['verify_device_chat_history'],
            });
          }
          if (existing.state !== 'prepared') {
            rejectGuard(
              'WHATSAPP_QUOTE_DISPATCH_NOT_ELIGIBLE',
              '该单客报价发送记录状态异常且未绑定原渠道命令，已阻止自动新建发送。请核对手机聊天记录后再处理。',
              {
                quoteVersionId: input.quoteVersionId,
                quoteStatus: existing.state,
                recoveryActions: ['verify_device_chat_history'],
              },
            );
          }
          await this.requireQuoteSubmission(input.workspaceId, input.actorUserId, input.quoteVersionId);
        }
        return {
          dispatchId: existing.id,
          existingChannelCommandId: existing.channelCommandId,
          state: existing.state,
        };
      }
      await this.requireQuoteSubmission(input.workspaceId, input.actorUserId, input.quoteVersionId);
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
   * 渠道命令入库后单调回填 channelCommandId 与 accepted 状态（P1-03：行级锁 + 数据库条件谓词，防并发竞态覆盖）。
   */
  async attachCommandToQuoteDispatch(input: {
    workspaceId: string;
    dispatchId: string;
    channelCommandId: string;
  }): Promise<void> {
    await this.prisma.withWorkspace(input.workspaceId, async (tx) => {
      const [current] = await tx.$queryRaw<
        Array<{ id: string; channel_command_id: string | null; state: string }>
      >`
        SELECT id, channel_command_id, state
          FROM purchase_quote_dispatch
         WHERE workspace_id = ${input.workspaceId}::uuid
           AND id = ${input.dispatchId}::uuid
         FOR UPDATE
      `;
      if (!current) return;
      if (current.channel_command_id && current.channel_command_id !== input.channelCommandId) {
        rejectGuard(
          'WHATSAPP_QUOTE_DISPATCH_COMMAND_CONFLICT',
          '报价发送记录已绑定另一条渠道命令，禁止覆盖。',
        );
      }
      if (current.state === 'prepared') {
        await tx.purchaseQuoteDispatch.updateMany({
          where: {
            workspaceId: input.workspaceId,
            id: input.dispatchId,
            state: 'prepared',
            OR: [{ channelCommandId: null }, { channelCommandId: input.channelCommandId }],
          },
          data: {
            channelCommandId: input.channelCommandId,
            state: 'accepted',
            lastObservedAt: new Date(),
          },
        });
      } else if (!current.channel_command_id) {
        await tx.purchaseQuoteDispatch.updateMany({
          where: {
            workspaceId: input.workspaceId,
            id: input.dispatchId,
            channelCommandId: null,
          },
          data: {
            channelCommandId: input.channelCommandId,
            lastObservedAt: new Date(),
          },
        });
      }
    });
  }

  /**
   * 供独立渠道 Worker / 回声 / 幂等重放同步设备逐件投递状态到主库报价发送记录：
   * P1-03：事务内行级锁（FOR UPDATE）+ 数据库更新谓词双重保障单调状态机，彻底消除并发覆盖终态。
   */
  async syncQuoteDispatchFromWorker(input: {
    workspaceId: string;
    channelCommandId: string;
    dispatchId?: string | null;
    state: 'accepted' | 'device_submitted' | 'partial' | 'unknown' | 'action_required' | 'failed';
    deliveryItems?: unknown;
    lastFailureCode?: string | null;
    deviceSubmittedAt?: Date | null;
  }): Promise<void> {
    await this.prisma.withWorkspace(input.workspaceId, async (tx) => {
      let existing: {
        id: string;
        state: string;
        channel_command_id: string | null;
        device_submitted_at: Date | null;
        customer_confirmed_at: Date | null;
        purchase_event_id: string | null;
        delivery_items_json: unknown;
      } | undefined;

      const byCommand = await tx.$queryRaw<
        Array<{
          id: string;
          state: string;
          channel_command_id: string | null;
          device_submitted_at: Date | null;
          customer_confirmed_at: Date | null;
          purchase_event_id: string | null;
          delivery_items_json: unknown;
        }>
      >`
        SELECT id, state, channel_command_id, device_submitted_at, customer_confirmed_at, purchase_event_id, delivery_items_json
          FROM purchase_quote_dispatch
         WHERE workspace_id = ${input.workspaceId}::uuid
           AND channel_command_id = ${input.channelCommandId}::uuid
         FOR UPDATE
      `;
      existing = byCommand[0];

      if (!existing && input.dispatchId) {
        const byId = await tx.$queryRaw<
          Array<{
            id: string;
            state: string;
            channel_command_id: string | null;
            device_submitted_at: Date | null;
            customer_confirmed_at: Date | null;
            purchase_event_id: string | null;
            delivery_items_json: unknown;
          }>
        >`
          SELECT id, state, channel_command_id, device_submitted_at, customer_confirmed_at, purchase_event_id, delivery_items_json
            FROM purchase_quote_dispatch
           WHERE workspace_id = ${input.workspaceId}::uuid
             AND id = ${input.dispatchId}::uuid
           FOR UPDATE
        `;
        existing = byId[0];
        if (existing && existing.channel_command_id && existing.channel_command_id !== input.channelCommandId) {
          return;
        }
      }
      if (!existing) return;

      const backfillCommandIdIfMissing = async () => {
        if (!existing!.channel_command_id) {
          await tx.purchaseQuoteDispatch.updateMany({
            where: { workspaceId: input.workspaceId, id: existing!.id, channelCommandId: null },
            data: { channelCommandId: input.channelCommandId, lastObservedAt: new Date() },
          });
        }
      };

      // 保护终态：已 device_submitted 或 external_recorded 的记录不被迟到的非终态覆盖
      if (
        (existing.state === 'device_submitted' || existing.state === 'external_recorded') &&
        input.state !== 'device_submitted'
      ) {
        await backfillCommandIdIfMissing();
        return;
      }
      // P1-03：已核实存在逐件部分成功的 partial 不允许被迟到的 unknown/failed/action_required/accepted 倒退覆盖
      if (
        existing.state === 'partial' &&
        input.state !== 'device_submitted' &&
        input.state !== 'partial'
      ) {
        await backfillCommandIdIfMissing();
        return;
      }
      // 恢复防重发保护：结果已进入 unknown 的记录不能被回滚重放拦截后的 failed/action_required/accepted 倒退覆盖，
      // 仅允许被更高确定性的回执（device_submitted / partial）单调推进或保持 unknown。
      if (
        existing.state === 'unknown' &&
        input.state !== 'device_submitted' &&
        input.state !== 'partial' &&
        input.state !== 'unknown'
      ) {
        await backfillCommandIdIfMissing();
        return;
      }
      // 防御性保护：若既有字段已记录交接/确认/结果登记/逐件交接项，绝不被 failed/action_required/accepted 覆盖。
      if (
        (existing.device_submitted_at ||
          existing.customer_confirmed_at ||
          existing.purchase_event_id ||
          hasAttemptedQuoteDeliveryItems(existing.delivery_items_json)) &&
        (input.state === 'failed' || input.state === 'action_required' || input.state === 'accepted')
      ) {
        await backfillCommandIdIfMissing();
        return;
      }
      // 保护已进入 action_required 的记录不被回滚后的阶段 1 failed 覆盖
      if (existing.state === 'action_required' && input.state === 'failed') {
        await backfillCommandIdIfMissing();
        return;
      }
      // 保护已进入更晚阶段的记录不被迟到的 accepted 倒退
      if (input.state === 'accepted' && existing.state !== 'prepared' && existing.state !== 'accepted') {
        await backfillCommandIdIfMissing();
        return;
      }

      const statePredicate =
        input.state === 'device_submitted'
          ? { notIn: ['external_recorded'] }
          : input.state === 'partial'
            ? { notIn: ['device_submitted', 'external_recorded'] }
            : input.state === 'unknown'
              ? { notIn: ['partial', 'device_submitted', 'external_recorded'] }
              : input.state === 'accepted'
                ? { in: ['prepared', 'accepted'] }
                : input.state === 'failed'
                  ? { notIn: ['action_required', 'unknown', 'partial', 'device_submitted', 'external_recorded'] }
                  : { notIn: ['unknown', 'partial', 'device_submitted', 'external_recorded'] };

      const hasDeliveryItems =
        Array.isArray(input.deliveryItems) ? input.deliveryItems.length > 0 : input.deliveryItems !== undefined;

      await tx.purchaseQuoteDispatch.updateMany({
        where: {
          workspaceId: input.workspaceId,
          id: existing.id,
          state: statePredicate,
          OR: [{ channelCommandId: null }, { channelCommandId: input.channelCommandId }],
        },
        data: {
          ...(!existing.channel_command_id ? { channelCommandId: input.channelCommandId } : {}),
          state: input.state,
          ...(hasDeliveryItems ? { deliveryItemsJson: input.deliveryItems as object } : {}),
          lastFailureCode: input.state === 'device_submitted' ? null : (input.lastFailureCode ?? null),
          lastObservedAt: new Date(),
          ...(input.deviceSubmittedAt && !existing.device_submitted_at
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
    actualText: string,
    analysis: WhatsappTextAnalysis,
    verifiedQuotedClientText?: string | null,
  ): Promise<{ extraAnalysis: WhatsappTextAnalysis }> {
    return this.prisma.withWorkspace(workspaceId, async (tx) => {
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
              ...PROJECT_OWNER_SELECT,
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

      if (!canWritePurchaseProject({ id: member.membershipId, admin: member.admin }, quote.project)) {
        rejectGuard(
          'WHATSAPP_QUOTE_PERMISSION_DENIED',
          '当前成员无该采购项目的报价发送权限（需项目负责人或工作空间管理员）。',
          { quoteVersionId: quote.id },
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

      // 核对项目与当前会话仍存在有效关联，防止解绑/改归属后错客发报价（P0-05）
      const activeChatLink = await tx.purchaseLink.findFirst({
        where: {
          workspaceId,
          projectId: quote.projectId,
          active: true,
          source: { origin: 'chat', threadId: binding.conversationId },
        },
        select: { sourceId: true },
      });
      if (!activeChatLink) {
        rejectGuard(
          'WHATSAPP_QUOTE_CONVERSATION_UNLINKED',
          '当前会话与该报价所属采购项目已无有效关联，已阻止错客发送，请核对归属后再处理。',
          { quoteVersionId: quote.id, quoteStatus: quote.status, recoveryActions: ['create_quote'] },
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

      // P0-03：强制校验实际发送正文必须忠实包含获批报价条款，且不得私自附加新商业承诺/折扣
      const bodyCheck = verifyQuoteBodyIntegrity({
        actualText,
        canonicalQuoteSummary: quote.renderedSummary,
        verifiedQuotedClientText,
        attachmentCount: binding.attachmentSha256s.length,
      });
      if (!bodyCheck.matchesQuote) {
        rejectGuard(
          'WHATSAPP_QUOTE_TERMS_MISMATCH',
          '发送正文中的商业条款与已核准的报价版本不一致（不可修改单价、数量、交期、贸易条款或私自追加折扣）。请使用原核准报价正文，或新建修订版本。',
          {
            quoteVersionId: quote.id,
            quoteStatus: quote.status,
            recoveryActions: ['use_quote_text', 'create_quote_revision'],
          },
        );
      }

      // P0-03：无论获批报价包含 0 件还是 1–3 件附件，实际发送附件集合必须与获批清单严格一致
      const expected = quote.attachments.map((a) => a.sha256);
      const actual = binding.attachmentSha256s;
      if (
        expected.length !== actual.length ||
        expected.some((hash, idx) => hash !== actual[idx])
      ) {
        rejectGuard(
          'WHATSAPP_QUOTE_ATTACHMENT_MISMATCH',
          expected.length === 0
            ? '该获批报价版本未包含附件，禁止额外附带未经该版本确认的文件。如需发附件请新建修订版本。'
            : '实际准备发送的附件与该单客报价版本绑定的附件不一致，请核对附件清单后重试。',
          { quoteVersionId: quote.id, quoteStatus: quote.status, recoveryActions: ['sync_quote_attachments'] },
        );
      }

      return { extraAnalysis: bodyCheck.extraAnalysis };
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
