import {
  classifyReplyIntent,
  requiresReplyReview,
  NON_BUYING_REFERRAL_LOCAL_RE,
  type OutreachReplyIntent,
  type ParsedEmail,
} from './outreach-email-ingest.js';

export type ReplyCopilotLanguage = 'en' | 'de' | 'es' | 'fr' | 'it' | 'pt' | 'zh';

export type ReplyCopilotAction =
  | 'SEND_DATASHEET_AND_QUOTE'
  | 'FOLLOW_UP_REFERRED_CONTACT'
  | 'HANDLE_OBJECTION'
  | 'BOOK_CALL_OR_SAMPLE'
  | 'SCHEDULE_LATER_FOLLOWUP'
  | 'WAIT_UNTIL_RETURN'
  | 'RESPECT_OPTOUT'
  | 'MANUAL_REVIEW';

export interface ReplyCopilotDraft {
  readonly replyId: string;
  readonly intent: OutreachReplyIntent;
  readonly classification: string;
  readonly language: ReplyCopilotLanguage;
  readonly recommendedAction: ReplyCopilotAction;
  /** 合规门禁：对退订/投诉/硬退/拒联严禁生成外发跟进草稿。 */
  readonly sendBlocked: boolean;
  readonly summary: string;
  readonly checklist: readonly string[];
  readonly suggestedSubject: string | null;
  readonly suggestedBody: string | null;
  readonly referredEmails: readonly string[];
  /** Compatibility field. A referral alone does not authorize a new recipient. */
  readonly referralIntroDraft: null;
}

export interface ReplyCopilotInput {
  readonly recipientReview?: boolean;
  readonly replyId: string;
  readonly kind: 'REPLY' | 'BOUNCE' | 'UNSUBSCRIBE' | 'COMPLAINT';
  readonly classification: 'POSITIVE' | 'NEUTRAL' | 'NEGATIVE' | 'DELETION_REQUEST' | 'OUT_OF_OFFICE' | 'UNKNOWN';
  readonly subject: string | null;
  readonly snippet: string | null;
  readonly recipientEmail: string | null;
  readonly companyName?: string | null;
  readonly countryCode?: string | null;
  readonly sellerCompanyName?: string | null;
}

const REFERRED_TAG_RE = /\[referred:\s*([^\]]+)\]/i;
const EMAIL_TOKEN_RE = /\b([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})\b/giu;

export function detectReplyLanguage(
  text: string,
  countryCode?: string | null,
): ReplyCopilotLanguage {
  if (/[\u4e00-\u9fff]/.test(text)) return 'zh';
  if (/[äöüß]|(?:\b(?:angebot|datenblatt|preisliste|lieferant|danke|bitte|sehr\s+geehrte|grüße)\b)/iu.test(text)) {
    return 'de';
  }
  if (/(?:\b(?:cotizaci[óo]n|ficha\s+t[ée]cnica|gracias|proveedor|estimado|precio)\b)/iu.test(text)) {
    return 'es';
  }
  if (/(?:\b(?:devis|bonjour|merci|fournisseur|fiche\s+technique|cordialement)\b)/iu.test(text)) {
    return 'fr';
  }
  if (/(?:\b(?:preventivo|scheda\s+tecnica|grazie|fornitore|buongiorno|cordiali)\b)/iu.test(text)) {
    return 'it';
  }
  if (/(?:\b(?:or[çc]amento|obrigado|fornecedor|pre[çc]os|atenciosamente)\b)/iu.test(text)) {
    return 'pt';
  }
  const cc = countryCode?.trim().toUpperCase();
  if (cc === 'DE' || cc === 'AT' || cc === 'CH') return 'de';
  if (cc === 'ES' || cc === 'MX' || cc === 'CL' || cc === 'CO') return 'es';
  if (cc === 'FR' || cc === 'BE') return 'fr';
  if (cc === 'IT') return 'it';
  if (cc === 'BR' || cc === 'PT') return 'pt';
  if (cc === 'CN' || cc === 'TW' || cc === 'HK') return 'zh';
  return 'en';
}

function extractReferredFromSnippet(snippet: string | null, recipientEmail: string | null): string[] {
  if (!snippet) return [];
  const excluded = new Set(recipientEmail ? [recipientEmail.trim().toLowerCase()] : []);
  const out = new Set<string>();
  const tagMatch = REFERRED_TAG_RE.exec(snippet);
  const scanTarget = tagMatch?.[1] ?? '';
  for (const m of scanTarget.matchAll(EMAIL_TOKEN_RE)) {
    const addr = m[1]!.toLowerCase();
    if (!excluded.has(addr) && !NON_BUYING_REFERRAL_LOCAL_RE.test(addr.split('@')[0]!)) out.add(addr);
  }
  return [...out].slice(0, 5);
}

function replySubject(originalSubject: string | null, fallback: string): string {
  const clean = originalSubject?.trim();
  if (!clean) return fallback;
  return /^re:/i.test(clean) ? clean : `Re: ${clean}`;
}

function localizedBody(
  action: ReplyCopilotAction,
  lang: ReplyCopilotLanguage,
  ctx: { seller: string; company: string; referredEmail?: string },
): { subject: string; body: string } {
  const { seller, company, referredEmail } = ctx;
  switch (action) {
    case 'SEND_DATASHEET_AND_QUOTE':
      if (lang === 'de') {
        return {
          subject: 'Rückfrage zu Ihrem Produktbedarf',
          body: `Guten Tag,\n\nvielen Dank für Ihre Anfrage. Für welches Modell benötigen Sie technische Unterlagen und welche Zertifikate sind für Ihren Markt erforderlich?\n\nKönnten Sie uns für das Angebot die Menge, den Zielort und den gewünschten Liefertermin nennen?\n\nFreundliche Grüße\n${seller}`,
        };
      }
      if (lang === 'zh') {
        return {
          subject: '核对产品规格和报价需求',
          body: `您好，\n\n感谢来询。请问您需要哪个型号的规格书，目标市场有哪些认证要求？\n\n为便于核对报价和交期，还请告知采购量、交货地和期望到货时间。\n\n顺祝商祺\n${seller}`,
        };
      }
      return {
        subject: 'Product details for your quotation',
        body: `Hello,\n\nThank you for your inquiry. Which model do you need documentation for, and which certifications does your market require?\n\nFor a quotation, could you share the quantity, destination and requested delivery date?\n\nBest regards,\n${seller}`,
      };

    case 'HANDLE_OBJECTION':
      if (lang === 'de') {
        return {
          subject: 'Kurze Rückmeldung — Option als Zweitlieferant',
          body: `Guten Tag,\n\nvielen Dank für Ihre Rückmeldung zu Ihren bisherigen Lieferanten. Falls Sie später ein Vergleichsangebot wünschen, welche Anforderungen wären dafür entscheidend?\n\nFreundliche Grüße\n${seller}`,
        };
      }
      if (lang === 'zh') {
        return {
          subject: '理解贵司已有合作供应商——提供备选二供与小单验证方案',
          body: `您好，\n\n感谢您说明现有的采购安排。如果之后需要对比备选方案，您最关注哪些规格和交付条件？\n\n顺祝商祺\n${seller}`,
        };
      }
      return {
        subject: 'Understood — qualified backup supplier option',
        body: `Hello,\n\nThank you for explaining your current sourcing arrangements. If a comparison would be useful in the future, which specifications and delivery terms would matter most to you?\n\nBest regards,\n${seller}`,
      };

    case 'FOLLOW_UP_REFERRED_CONTACT':
      if (lang === 'de') {
        return {
          subject: 'Vielen Dank für die Weiterleitung',
          body: `Guten Tag,\n\nvielen Dank für den freundlichen Hinweis${referredEmail ? ` und die Kontaktdaten (${referredEmail})` : ''}. Wir nehmen Sie aus weiteren Rückfragen heraus.\n\nFreundliche Grüße\n${seller}`,
        };
      }
      if (lang === 'zh') {
        return {
          subject: '感谢引荐对接人',
          body: `您好，\n\n非常感谢您的热心转交${referredEmail ? `（${referredEmail}）` : ''}。感谢您的帮助，后续不再打扰您。\n\n顺祝商祺\n${seller}`,
        };
      }
      return {
        subject: 'Thank you for the introduction',
        body: `Hello,\n\nThank you for pointing me in the right direction${referredEmail ? ` (${referredEmail})` : ''}. I will take you off this thread.\n\nBest regards,\n${seller}`,
      };

    case 'BOOK_CALL_OR_SAMPLE':
      if (lang === 'de') {
        return {
          subject: 'Terminvorschlag für kurzes Fachgespräch',
          body: `Guten Tag,\n\nvielen Dank für Ihr Interesse. Würde Ihnen ein kurzes Gespräch über die gewünschten Spezifikationen passen? Bitte nennen Sie uns einen passenden Zeitpunkt und Ihre Zeitzone.\n\nFreundliche Grüße\n${seller}`,
        };
      }
      if (lang === 'zh') {
        return {
          subject: '预约 15 分钟沟通或寄样确认',
          body: `您好，\n\n感谢您的回复。您是否方便简短沟通需要的规格和交期？如方便，请告知合适的时间和时区。\n\n顺祝商祺\n${seller}`,
        };
      }
      return {
        subject: 'Quick 15-min call or sample follow-up',
        body: `Hello,\n\nThank you for your interest. Would a short call about your requirements be useful? If so, please suggest a convenient time and time zone.\n\nBest regards,\n${seller}`,
      };

    case 'SCHEDULE_LATER_FOLLOWUP':
      if (lang === 'zh') {
        return {
          subject: '收到，后续按您的时间再联系',
          body: `您好，\n\n感谢您告知采购安排。如果以后需要补充资料或核对规格，欢迎随时联系。\n\n顺祝商祺\n${seller}`,
        };
      }
      return {
        subject: 'Noted — will check back next cycle',
        body: `Hello,\n\nThank you for letting me know the timing. Please feel free to contact me if you need any further information.\n\nBest regards,\n${seller}`,
      };

    case 'WAIT_UNTIL_RETURN':
      return {
        subject: '休假自动回复，无需立即发送',
        body: '',
      };

    default:
      return {
        subject: 'Follow-up on your reply',
        body: `Hello,\n\nThank you for getting back to us. Could you let us know the key specifications or timeline you are evaluating so we can send the most relevant information?\n\nBest regards,\n${seller}`,
      };
  }
}

/**
 * 回复副驾纯函数：基于已剥离引用块的回信分类结果，输出合规门控状态、行动清单与多语种可编辑回复草稿。
 */
export function buildReplyCopilotDraft(input: ReplyCopilotInput): ReplyCopilotDraft {
  const seller = input.sellerCompanyName?.trim() || 'Our Export Team';
  const company = input.companyName?.trim() || 'your team';
  const snippet = input.snippet ?? '';
  const combinedText = `${input.subject ?? ''}\n${snippet}`;
  const language = detectReplyLanguage(combinedText, input.countryCode);
  const referredEmails = extractReferredFromSnippet(snippet, input.recipientEmail);

  // 合规优先：退订/投诉/硬退/明确拒联绝不输出销售回复草稿。
  if (
    input.recipientReview ||
    (input.classification === 'UNKNOWN' && requiresReplyReview(snippet)) ||
    input.kind === 'UNSUBSCRIBE' ||
    input.kind === 'COMPLAINT' ||
    input.kind === 'BOUNCE'
  ) {
    const intent: OutreachReplyIntent =
      input.classification === 'NEGATIVE' ? 'NEGATIVE_DECLINE' : 'NONE';
    return {
      replyId: input.replyId,
      intent,
      classification: input.classification,
      language,
      recommendedAction: 'RESPECT_OPTOUT',
      sendBlocked: true,
      summary:
        input.kind === 'BOUNCE'
          ? '该邮箱退信，已自动停止当前跟进；请核验新联系人邮箱后再联系。'
          : input.recipientReview
            ? '该地址有待核或已确认的拒联记录，暂停营销邮件。请由管理员核对原信和当前状态。'
            : '买家退订或投诉，请核对当前停联状态，勿继续发送推广邮件。',
      checklist: [
        '核对待核、退订和禁联记录，切勿手工绕过重发',
        '检查同公司其他在途任务是否已全部自动取消',
      ],
      suggestedSubject: null,
      suggestedBody: null,
      referredEmails: [],
      referralIntroDraft: null,
    };
  }

  if (input.classification === 'DELETION_REQUEST' || input.classification === 'NEGATIVE') {
    const deletion = input.classification === 'DELETION_REQUEST';
    return {
      replyId: input.replyId, language, classification: input.classification,
      intent: deletion ? 'DELETION_REQUEST' : 'NEGATIVE_DECLINE',
      recommendedAction: 'MANUAL_REVIEW', sendBlocked: false,
      summary: deletion ? '买家要求删除资料，需人工处理。系统未自动擦除资料或退订。'
        : '买家表示暂不需要。本次回复未触发禁联，请结合原信判断是否继续联系。',
      checklist: [deletion ? '请核对原信及请求范围后交负责人处理' : '核对买家需求及现有联系许可'],
      suggestedSubject: null, suggestedBody: null, referredEmails: [], referralIntroDraft: null,
    };
  }

  const fakeEmail: ParsedEmail = {
    headers: {},
    subject: input.subject,
    messageId: null,
    inReplyTo: null,
    references: [],
    from: input.recipientEmail,
    contentType: 'text/plain',
    reportType: null,
    parts: [],
    textBody: snippet.replace(REFERRED_TAG_RE, '').trim(),
  };
  const analyzed = classifyReplyIntent(fakeEmail, [input.recipientEmail]);
  const allowPositive = input.classification === 'POSITIVE';
  const effectiveIntent: OutreachReplyIntent =
    input.classification === 'OUT_OF_OFFICE'
      ? 'OUT_OF_OFFICE'
      : allowPositive && referredEmails.length > 0
        ? 'REFERRAL_NEW_CONTACT'
      : analyzed.intent !== 'NONE' && (analyzed.classification !== 'POSITIVE' || allowPositive)
        ? analyzed.intent
        : allowPositive
          ? 'POSITIVE_INTEREST'
          : 'NONE';

  const mergedReferred =
    effectiveIntent === 'REFERRAL_NEW_CONTACT'
      ? (referredEmails.length ? referredEmails : analyzed.referredEmails)
      : [];

  if (effectiveIntent === 'OUT_OF_OFFICE') {
    return {
      replyId: input.replyId,
      intent: 'OUT_OF_OFFICE',
      classification: 'OUT_OF_OFFICE',
      language,
      recommendedAction: 'WAIT_UNTIL_RETURN',
      sendBlocked: false,
      summary: '检测到对方外出休假自动回复（OOO），未拉黑联系人，建议等返岗后再跟进。',
      checklist: ['从休假邮件中确认返岗日期与代理联系人', '待返岗后再恢复跟进'],
      suggestedSubject: null,
      suggestedBody: null,
      referredEmails: mergedReferred,
      referralIntroDraft: null,
    };
  }

  let action: ReplyCopilotAction = 'MANUAL_REVIEW';
  let summary = '买家已回信且同公司自动跟进已刹停，请结合上下文人工回复。';
  let checklist: string[] = ['确认买家具体诉求与产品型号', '核对附件与报价条款后人工发送'];

  if (effectiveIntent === 'REFERRAL_NEW_CONTACT') {
    action = 'FOLLOW_UP_REFERRED_CONTACT';
    summary =
      mergedReferred.length > 0
        ? `买家转交了新联系人（${mergedReferred.join(', ')}），请先核实联系人、转介依据及联系资格。`
        : '买家表示已转交采购同事，建议礼貌致谢并询问具体对接邮箱。';
    checklist = [
      '向原联系人发一句简短致谢并停止对其后续打扰',
      '仅可从已采纳的买家线索选择已核实的收件人建稿',
    ];
  } else if (effectiveIntent === 'ASK_DATASHEET_QUOTE') {
    action = 'SEND_DATASHEET_AND_QUOTE';
    summary = '高意向询盘：买家索取规格书/认证/报价，先确认型号、采购量与目的地，再核对能提供的资料。';
    checklist = [
      '核实产品资料的版本和适用范围，确认实际添加的附件',
      '明确最小起订量（MOQ）、交期与 FOB/CIF/DDP 贸易条款',
    ];
  } else if (effectiveIntent === 'OBJECTION_PRICE_OR_SUPPLIER') {
    action = 'HANDLE_OBJECTION';
    summary = '价格或既有供应商异议：未拉黑买家，建议切入“备选二供 + 小批量试单验证”避免直接价格战。';
    checklist = [
      '尊重买家现有合作关系，不贬低竞品',
      '突出差异化优势（交期/质保/局部现货/小单试产）争取进入备选池',
    ];
  } else if (effectiveIntent === 'POSITIVE_INTEREST') {
    action = 'BOOK_CALL_OR_SAMPLE';
    summary = '正向兴趣回复：建议直接给出两个明确的 15 分钟沟通时段或寄样确认。';
    checklist = ['按买家当地时区给出两个可选时段', '提前准备公司背书与同区域客户案例'];
  } else if (effectiveIntent === 'TIMING_LATER') {
    action = 'SCHEDULE_LATER_FOLLOWUP';
    summary = '买家表示下阶段再议：已暂停当前自动跟进，礼貌确认后续窗口并记录提醒时间。';
    checklist = ['礼貌回复确认暂不打扰', '在商机管线标注下季度回访日期'];
  }

  const template = localizedBody(action, language, {
    seller,
    company,
    referredEmail: mergedReferred[0],
  });

  return {
    replyId: input.replyId,
    intent: effectiveIntent,
    classification: input.classification,
    language,
    recommendedAction: action,
    sendBlocked: false,
    summary,
    checklist,
    suggestedSubject: replySubject(input.subject, template.subject),
    suggestedBody: template.body,
    referredEmails: mergedReferred,
    referralIntroDraft: null,
  };
}
