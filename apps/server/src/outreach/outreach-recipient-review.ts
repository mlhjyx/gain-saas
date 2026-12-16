/**
 * 疑似拒联待核（纯函数，无 IO）。
 *
 * 明确退订、投诉（ARF）、退信（DSN）沿用原规则。所有空间里，只要来信本人可能拒绝联系或举报、
 * 又无法排除，就交给管理员看原件裁决，而不是直接写永久停联：
 * - 去掉引用、签名、免责声明和我方原文后，正文任意位置（含长回复中段）出现拒联或举报说法；
 * - 普通商业拒绝只作分类，只有另含疑似退订或举报时才进入待核；
 * - 明确退订或投诉，但发件人不是原收件人，或字眼只在主题里；
 * 休假自动回复不产生待核。
 * 待核暂停向原发送地址发信，明确全公司请求还限制原公司，裁决权在管理员。本文件只产出规则编号与位置，不做任何写入。
 */
import {
  deletionRequest,
  possibleContactRefusal,
  complianceHtmlText,
  hasBuyerRequest,
  stripQuotedReplyText,
  stripSignatureFooterControls,
  foldMatchText,
  TEMPORAL_PAUSE_RE,
  REPORTED_SPEECH_RE,
  type ParsedEmail,
} from './outreach-email-ingest.js';

export const RECIPIENT_REVIEW_HOLD = 'OUTREACH_RECIPIENT_REVIEW_HOLD';
export const RECIPIENT_REVIEW_EXCERPT_LIMIT = 4000;
const SCAN_LIMIT = 20_000;
const TAIL_SCAN_LIMIT = 4_000;
const LONG_REPLY_CHARS = 400;
const LONG_REPLY_SEGMENTS = 4;

export type RecipientReviewKind = 'REFUSAL' | 'REPORT';
export type RecipientReviewLegacyAction = 'NONE' | 'OPT_OUT' | 'UNSUBSCRIBE' | 'COMPLAINT';
export interface RecipientReviewSignal {
  readonly id: string;
  readonly source: 'body' | 'subject' | 'header' | 'rule';
  /** 所在句在摘录中的起始位置；主题、规则类信号或超出摘录时为 null。 */
  readonly at: number | null;
}
export interface RecipientReviewAssessment {
  readonly signals: readonly RecipientReviewSignal[];
  readonly kind: RecipientReviewKind | null;
  readonly mixed: boolean;
  readonly buyerConflict?: boolean;
  readonly routing: boolean;
  readonly longReply: boolean;
  readonly subjectOnly: boolean;
  readonly automatic: boolean;
  readonly original?: { format: 'text' | 'html'; body: string };
  readonly excerpt: string;
  readonly excerptTruncated: boolean;
}

export function normalizeReviewAddress(email: string | null | undefined): string | null {
  const value = email?.trim().toLowerCase() ?? '';
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(value) && value.length <= 320 ? value : null;
}

// ---------------------------------------------------------------------------
// 正文：只看来信人自己写的部分
// ---------------------------------------------------------------------------

const HEADER_START = /^(?:from|von|de|da|van|od|från|fra|发件人|寄件者|差出人)\s*[:：]/iu;
const HEADER_FOLLOW = /^(?:sent|date|gesendet|datum|envoy[ée]|enviado|fecha|inviato|data|verzonden|skickat|sendt|发送时间|日期|送信日時|to|an|à|para|a|aan|收件人)\s*[:：]/iu;
const ON_WROTE_START = /^(?:on|am|le|el|il|em|op|den|w dniu)\b.{0,160}$/iu;
const CJK_DATE_QUOTE_START = /^\d{4}年\d{1,2}月\d{1,2}日.{0,80}$/u;
const WROTE_END = /(?:wrote|schrieb|a écrit|escribió|ha scritto|escreveu|schreef|skrev|napisał|写道|<[^<>\s]+@[^<>\s]+>)\s*[:：]\s*$/iu;

/** 在现有引用剥离之外，再截掉两行式“On … wrote:”和无地址的 Outlook 引用头。 */
function cutLooseQuotes(text: string): string {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (line === '--' || line === '-- ' || /^-- ?$/u.test(lines[i]!)) return lines.slice(0, i).join('\n');
    if (HEADER_START.test(line) && lines.slice(i + 1, i + 5).some((next) => HEADER_FOLLOW.test(next.trim()))) {
      return lines.slice(0, i).join('\n');
    }
    if (!/[.!?。！？]$/u.test(line) && (ON_WROTE_START.test(line) || CJK_DATE_QUOTE_START.test(line)) && !WROTE_END.test(line) && lines.slice(i + 1, i + 3).some((next) => WROTE_END.test(next.trim()))) {
      return lines.slice(0, i).join('\n');
    }
  }
  return text;
}

/** 拉丁字母去重音并统一小写、繁体归一；保留假名浊点。长度可能变化，只用于匹配，不用于定位。 */
function fold(text: string): string {
  return foldMatchText(text);
}

// 我方外发页脚的固定句式（退订链接、来源告知、分隔线）。
const OUR_FOOTER = /^(?:---+|abmelden \/ unsubscribe:.*|source: publicly available.*|.*via the unsubscribe link\.?)$/u;

function outboundLines(outbound?: { subject?: string | null; body?: string | null }): Set<string> {
  const lines = new Set<string>();
  for (const line of `${outbound?.subject ?? ''}\n${outbound?.body ?? ''}`.split(/\r?\n/u)) {
    const value = fold(line);
    if (value.length >= 16) lines.add(value);
  }
  return lines;
}

interface Segment { readonly text: string; readonly folded: string; readonly at: number }

function segments(text: string): Segment[] {
  const out: Segment[] = [];
  for (const match of text.matchAll(/[^\n.!?。！？;；]+[.!?。！？;；]*/gu)) {
    const raw = match[0];
    const folded = fold(raw);
    if (!folded) continue;
    const lead = raw.length - raw.trimStart().length;
    out.push({ text: raw.trim(), folded, at: (match.index ?? 0) + lead });
  }
  return out;
}

// 免责声明、签名页脚、隐私链接、新闻信退订说明：来信人自己的模板，不是对我方的请求。
const DISCLAIMER =
  /\b(?:click(?: here)?|klicken sie|cliquez|haga clic|clicca|manage (?:your )?(?:preferences|subscription)|newsletter|confidential|privileged|intended (?:only )?for|intended recipient|disclaimer|haftungsausschluss|vertraulich|confidentiel|riservat\w*|privacy (?:policy|notice|statement)|datenschutz(?:erklarung|hinweis\w*)|informationen zum datenschutz|politique de confidentialite|informativa (?:sulla )?privacy|aviso de privacidad|politica de privacidad|this (?:e-?mail|message) (?:was sent|has been sent|is intended|and any attachments))\b|https?:\/\/|\bwww\./u;

// 只删掉否定或陈述性的片段，句中其他说法照常判断。
const KEEP_CONTACT = /\b(?:do not|don't|never) (?:stop (?:contacting|e-?mailing|writing to) (?:our |the )?(?:company|team|staff|me|us)|(?:remove|block|suppress|blacklist) our (?:entire |whole )?(?:domain|company))\b|(?:请)?(?:不要|别|不用)停止(?:联系|给|向)(?:我司|我们公司|我们|我)/gu;
const NEUTRALIZE: readonly RegExp[] = [
  KEEP_CONTACT,
  /\b(?:do not|don't|never) (?:delete|erase|remove) (?:my|our) (?:contact |personal )?(?:information|details|data|records|e-?mail|address)\b/gu,
  /(?:请)?(?:不要|别|不用)(?:把|将)?我(?:们)?从[^，。]{0,18}(?:名单|列表)[中里]?(?:移除|删除|删掉)/gu,
  /\b(?:remove|delete) (?:my|our|the) (?:[a-z-]+ ){0,2}(?:price|parts?|product|packing) lists?\b/gu,
  /\b(?:we are|i am) not asking you to (?:erase|delete|remove) (?:my|our) (?:personal )?data\b/gu,
  /\b(?:do not|don't|never) (?:need|want|wish) to unsubscribe\b/gu,
  /\b(?:i am|we are) not asking you to (?:remove|block|suppress) our (?:entire |whole )?domain\b/gu,
  /\bremove our (?:entire |whole )?domain from (?:the |your )?(?:blacklist|exclusion list|blocklist|do-not-contact list)\b/gu,
  /(?:请)?(?:不要再|别再|勿再)联系我(?:的)?同事/gu,
  /(?:请)?(?:不要|别|不用|无需|不需要)(?:退订|取消订阅)/gu,
  /\b(?:do not|don't|never) (?:unsubscribe me|delete my (?:personal )?data)\b/gu,
  /(?:请)?(?:不要|别|不用)(?:删除|删掉|清除)我的?(?:邮箱|数据|个人信息)/gu,
  /\b(?:spam|junk)[ -]?(?:folder|box|filter|ordner|mappe|dossier|carpeta|cartella|map)\b/gu,
  /\b(?:in|into|to|im|in den|dans|en|nella|na)\s+(?:the |my |our |mein |meinem |den |le |mon |el |mi |la |il |mia |a |o )?(?:spam|junk|indesirables|correo no deseado)\b/gu,
  /\b(?:not|no|isn't|is not|wasn't|kein|keine|pas (?:du|un)|no es|non e|nao e)\s+(?:a\s+)?spam\b/gu,
  /\b(?:emergency[- ]stop(?:\s+(?:switch|button|circuit|valve|device|relay|control)\w*)?|(?:one|non|full|auto|back|hard|end|door|bus|pit)[- ]stop|not-aus(?:-[\p{L}\d]+)?)\b/gu,
  /(?:请)?(?:不要|别|不用)(?:发|用)邮件[，,]\s*(?:请|麻烦|直接)?(?:加(?:我)?微信|用?微信|发微信|whatsapp)/gu,
  /\b(?:do not|don't|dont|never|please don't)\s+hesitate\b/gu,
  /\bn'hesitez pas\b|\bzogern sie nicht\b|\bno dude\w*\b|\bnon esit\w*\b|\bnao hesite\w*\b/gu,
  /\bif (?:you|u) (?:are|'re|re) not interested\b/gu,
  /垃圾(?:邮件)?箱|被(?:归|分|放|误判)(?:为|到|进|成)?垃圾|进(?:了|到)?垃圾|迷惑メールフォルダ/gu,
  /不是垃圾邮件/gu,
];

type Rule = readonly [id: string, re: RegExp];

const RULES: readonly Rule[] = [
  ['refusal.stop_contact', /\b(?:non (?:inviatemi|inviateci|scrivetemi|scriveteci|contattarmi|contattarci|scrivermi|contattatemi) piu|non desider(?:o|iamo) (?:piu )?ricevere (?:altre |altro |piu )?(?:e-?mail|messaggi|comunicazioni)|dejen? de (?:enviar|mandar|escribir)(?:me|nos)\b|(?:schreiben|kontaktieren|mailen) sie (?:mir|uns|mich) (?:bitte )?nicht mehr|ne souhait(?:e|ons) plus recevoir (?:vos |d'|de )?(?:e-?mails?|courriels?|messages?)|ne m'(?:ecrivez|envoyez|appelez) plus|ne plus m'(?:ecrire|envoyer|appeler))\b/u],
  ['refusal.remove', /^(?:please )?remove[.!]?$/u],
  // ---- 举报：垃圾邮件、骚扰、拉黑 ----
  ['report.spam', /\bspam(?:my|ming|mer|mers|med)?\b|\bjunk ?(?:mail|e-?mail)s?\b|\bphishing\b|\bscam\b|\bharass(?:ment|ing)?\b|\bunsolicited\b|\breport(?:ed|ing)?\s+(?:you|this|that|it|your\s+\w+)\s+(?:as|to|for)\b|\bblock(?:ed|ing)?\s+(?:you|your|this sender|this domain)\b|\bblacklist\w*|\bmark(?:ed|ing)?\s+(?:this |it |you )?as (?:spam|junk)\b|\breport abuse\b/u],
  ['report.spam', /\bbelastigung\b|\bunerwunscht\w*|\bunverlangt\w*|\bwerbemull\b|\bals spam\b|\bpourriel\w*|\bindesirable\w*|\bharcelement\b|\bnon sollicit\w*|\bcorreo (?:no deseado|basura)\b|\bacoso\b|\bno solicitad\w*|\bposta indesiderata\b|\bindesiderat\w*|\bmolest\w*|\bnon richiest\w*|\blixo eletronico\b|\bindesejad\w*|\bassedio\b|\bnao solicitad\w*|\bongewenst\w*|\bongevraagd\w*/u],
  ['report.spam', /垃圾邮件|垃圾信|骚扰|举报|(?:我|我们)?(?:要|将|会|已|已经)?投诉(?:你|您|贵)|拉黑|屏蔽(?:你|您|贵|此|这个|该)|诈骗|钓鱼邮件|迷惑メール|スパム|通報/u],
  // ---- 举报：法规、监管、律师 ----
  ['report.legal', /\bgdpr\b|\bcan-?spam\b|\bccpa\b|\bpecr\b|\bcasl\b|\bdata protection (?:act|law|authority|officer|regulation|commissioner)\b|\binformation commissioner\b|\bico\b|\bftc\b|\bcnil\b|\baepd\b|\blegal action\b|\blawyer\b|\battorney\b|\bcease and desist\b|\billegal\b|\bunlawful\b/u],
  ['report.legal', /\bdsgvo\b|\bdatenschutz\w*|\buwg\b|\babmahn\w*|\banwalt\w*|\brechtsanwalt\w*|\bunzulassig\w*|\brechtswidrig\w*|\brgpd\b|\bavocat\b|\bmise en demeure\b|\billicite\b|\blopd\w*|\babogad\w*|\bilegal\w*|\bgarante (?:della )?privacy\b|\bavvocat\w*|\bdiffida\b|\blgpd\b|\banpd\b|\badvogad\w*|\bavg\b|\bautoriteit persoonsgegevens\b|\badvocaat\b|\billegaal\b/u],
  ['report.legal', /个人信息保护法|个保法|律师|起诉|违法|不合法|工信部/u],
  // ---- 举报：质疑地址来源或称未同意 ----
  ['report.consent_origin', /\b(?:how|where) (?:did|do|have) you (?:get|got|find|found|obtain|obtained|source|sourced)\b.*\b(?:my|our|this)\b|\bnever (?:signed up|subscribed|opted in|agreed|consented|asked for)\b|\bwithout (?:my|our) (?:consent|permission)\b|\b(?:i|we) (?:did not|didn't|never) (?:sign up|subscribe|opt in|give (?:you )?(?:my|our|permission|consent))\b/u],
  ['report.consent_origin', /\bwoher haben sie (?:meine|unsere|diese)\b|\bohne (?:meine|unsere) (?:einwilligung|zustimmung|erlaubnis)\b|\bou avez-vous (?:eu|obtenu|trouve|recupere)\b|\bsans (?:mon|notre) (?:consentement|accord|autorisation)\b|\bde donde (?:ha|han|has) (?:sacado|obtenido|conseguido)\b|\bsin (?:mi|nuestro) (?:consentimiento|permiso)\b|\bdove avete (?:preso|trovato|ottenuto)\b|\bsenza (?:il mio|il nostro) (?:consenso|permesso)\b|\bonde (?:voces|voce|vcs) (?:conseguiram|conseguiu|obtiveram|pegaram)\b|\bsem (?:meu|nosso) (?:consentimento|permissao)\b|\bzonder (?:mijn|onze) toestemming\b/u],
  ['report.consent_origin', /(?:从哪(?:里|儿)?|哪里|怎么)(?:得到|拿到|获取|获得|弄到|搞到)|未经(?:我|我们|本人)?(?:的)?(?:同意|允许|授权)|没有(?:订阅|同意)过/u],
  // ---- 拒联：退订 ----
  ['refusal.unsubscribe', /\b(?:den?|dame|denme|dennos)\s+de\s+baja\s+(?:mi|mis|nuestro|nuestra)\s+(?:correo|cuenta|direccion|suscripcion|email)\b|\bno\s+vuelvan?\s+a\s+(?:enviar(?:me|nos)?|mandar(?:me|nos)?)\s+(?:publicidad|correos?|mensajes?)\b/u],
  ['refusal.unsubscribe', /\bunsubscrib\w*|\bopt(?:ing|ed)?[- ]?out\b|\babmeld\w*|\babbestell\w*|\baustrag\w*|\bdesinscri\w*|\bdesabonn\w*|\bdar(?:me|nos|nos)? de baja\b|\bdesuscri\w*|\bdisiscriv\w*|\bdescadastr\w*|\bdesinscrever\b|\bafmeld\w*|\buitschrijv\w*|\buitschrijf\w*/u],
  ['refusal.unsubscribe', /退订|取消订阅|退阅|配信停止|配信解除|購読解除/u],
  // ---- 拒联：移出名单、删除地址 ----
  ['refusal.remove', /\b(?:remove|delete|erase|take|drop|strike|purge|scrub|exclude|unlist)\s+(?:me|us|myself|ourselves|this (?:e-?mail )?address|(?:my|our)\s+(?:[\w-]+\s+)?(?:e-?mail|address|addresses|name|contact|details|data|info\w*|company))\b/u],
  ['refusal.remove', /\b(?:remove|delete|erase|take|drop|strike|purge|scrub|exclude|unlist)\b.*\b(?:off|from|out of)\s+(?:your|the|this|these|all|any|whatever|that)\s+(?:[\w-]+\s+){0,2}(?:list|lists|database|databases|mailing|mailings|distribution|crm|system|records|contacts)\b/u],
  ['refusal.remove', /\b(?:entfernen|loschen|streichen|nehmen) sie (?:mich|uns|meine|unsere)\b|\b(?:aus|von) (?:ihrem|ihrer|ihren|dem|der|allen) (?:[\w-]+ ){0,2}(?:[\w-]*verteiler\w*|[\w-]*liste\w*|datenbank\w*|mailing\w*)\b/u],
  ['refusal.remove', /\b(?:retirez|supprimez|effacez|enlevez|rayez)[- ](?:moi|nous)\b|\b(?:retirer|supprimer|effacer|enlever|rayer) (?:mon|notre|mes|nos|moi|nous)\b|\b(?:de|des) (?:votre|vos|cette|ces) (?:liste|listes|fichier|fichiers|base|bases)\b/u],
  ['refusal.remove', /\b(?:eliminarme|borrarme|quitarme|sacarme|eliminarnos|borrarnos)\b|\b(?:eliminen|elimine|borren|borre|quiten|quite|saquen)(?:me|nos)?\b.*\b(?:lista|base de datos|registro)\b|\b(?:rimuovete|rimuovermi|rimuoverci|cancellatemi|cancellarmi|toglietemi)\b|\b(?:remova|removam|retire|retirem|exclua|excluam)(?:-me|-nos)\b|\bverwijder (?:mij|me|ons|mijn|onze)\b|\buit (?:uw|jullie|de|het) (?:\w+ )?(?:lijst|bestand|database|mailinglijst|verzendlijst)\b/u],
  ['refusal.remove', /(?:移除|删除|删掉|去掉|剔除)(?:我|我们|我的|本人|这个邮箱|此邮箱|该邮箱)|从(?:你们|贵司|贵公司|您)?的?[^，。！？\s]{0,6}(?:名单|列表|数据库|通讯录)(?:中|里)?(?:移除|删除|去掉)|リストから(?:削除|外して)|アドレスを削除/u],
  // ---- 拒联：不要再联系 ----
  ['refusal.stop_contact', /\b(?:stop|cease|quit|halt|discontinue)\s+(?:all\s+|any\s+|further\s+)*(?:e-?mailing|mailing|sending|contacting|messaging|writing|spamming|bothering|pestering|harassing|reaching out|calling|pitching|soliciting)\b|\b(?:do not|don't|dont|never|please don't)\s+(?:ever\s+)?(?:e-?mail|contact|write(?: to)?|message|bother|reach out(?: to)?|send)\s+(?:me|us|this (?:e-?mail )?address|anyone)\b|\b(?:do not|don't|dont|never)\s+(?:send|e-?mail)\s+(?:me\s+|us\s+)?(?:any\s+)?(?:more|further|again|anymore|another)\b|\bno (?:more|further)\s+(?:e-?mails?|mails?|messages?|contact|solicitations?|marketing|offers)\b|\bleave (?:me|us) alone\b|\b(?:i|we) (?:do not|don't|dont|no longer) (?:want|wish) to (?:receive|get|hear)(?:\s+(?:any\s+|more\s+|further\s+|your\s+|these\s+)*(?:marketing\s+|promotional\s+|sales\s+|commercial\s+)?(?:e-?mails?|mails?|messages?|newsletters?|communications?|correspondence|solicitations?|offers?|calls?)\b|\s+from\s+you\b|\s*$)|^stop\W*$/u],
  ['refusal.stop_contact', /\bnicht(?: mehr)? (?:kontaktieren|anschreiben|schreiben|anrufen|mailen|zuschicken|senden)\b|\bkeinen? (?:weiteren? )?(?:e-?mails?|mails?|nachrichten|werbung|angebote|zusendungen|kontakt(?:aufnahme)?)\b|\bhoren sie (?:bitte )?auf\b|\bunterlassen sie\b|\bne (?:me|nous) (?:contactez|recontactez|ecrivez|envoyez|sollicitez|relancez) (?:plus|pas)\b|\bne (?:plus|pas) (?:me |nous |m')?(?:contacter|recontacter|ecrire|envoyer|solliciter|relancer)\b|\b(?:arretez|cessez) (?:de|d')|(?:^|[,，]\s*)(?:plus de |plus d')(?:e-?mails?|mails?|messages?|sollicitations?|courriels?)\b/u],
  ['refusal.stop_contact', /\b(?:ya |nunca (?:mas )?)?no (?:me|nos) (?:contacten|contacte|escriban|escriba|envien|envie|manden|molesten)\b|\b(?:dejen|deje) de (?:enviar|escribir|contactar|mandar|molestar)\b|\bno (?:quiero|queremos|deseo|deseamos) (?:(?:mas )?recibir (?:mas )?|mas )(?:(?:sus|vuestros|estos) )?(?:e-?mails?|correos?|mensajes?|publicidad|comunicaciones|contacto\w*)\b|\bno mas (?:correos|mensajes|e-?mails|contacto)\b|\bnon (?:(?:mi|ci) (?:(?:ri)?contattate|(?:ri)?contatti|scrivete|scriva|inviate|mandate|disturbate)|(?:(?:ri)?contattate|scrivete|inviate|mandate)(?:mi|ci))\b|\b(?:smettete|smetta) di\b|\bnon (?:voglio|vogliamo|desidero|desideriamo) (?:(?:piu )?ricevere (?:piu )?|piu )(?:(?:le vostre|vostre|altre|queste) )?(?:e-?mails?|messaggi|pubblicita|comunicazioni|contatt[oi])\b|\bnao (?:me|nos) (?:contate|contatem|contacte|escreva|escrevam|envie|enviem|mandem|incomode)\b|\b(?:parem|pare) de (?:(?:me |nos )?(?:enviar|escrever|contatar|mandar)|entrar em contac?to)\b|\bnao (?:quero|queremos|desejo|desejamos) (?:(?:mais )?receber (?:mais )?|mais )(?:(?:os seus|seus|vossos|esses|estes) )?(?:e-?mails?|mensagens?|publicidade|comunicacoes|contac?tos?)\b|\bniet meer (?:mailen|e-?mailen|benaderen|contacteren|sturen)\b|\bgeen (?:verdere )?(?:contact|e-?mails?|mails?|berichten) meer\b|\b(?:stop|stopt) met (?:mailen|e-?mailen|sturen|benaderen|contacteren)\b/u],
  ['refusal.stop_contact', /(?:不要|别|勿|请勿|不用|无需|不必)(?:再|老|老是)(?:给我|给我们|向我|向我们|跟我|跟我们)?(?:联系|发|发送|打扰|来信|写信|推销|骚扰)|(?:不要|别|请勿|勿)(?:给我|给我们|向我|向我们)?(?:联系|打扰|骚扰|推销)|(?:不要|别|请勿|勿)(?:给我|给我们|向我|向我们)(?:发|发送)|停止(?:发送|联系|打扰|推送|骚扰|发信|发邮件)|不再(?:接收|联系|收到)|拒收|送らないで|連絡(?:を|して)?(?:しないで|こないで)|メール(?:を)?しないで|メール不要|(?:営業|案内)?(?:メール|ご連絡|連絡)[はを]?(?:不要|お控え|控えて|ご遠慮|お断り)/u],
  // ---- 拒联：不感兴趣、不需要 ----
  ['refusal.decline', /\bnot interested\b|\bno interest\b|\bno,? thanks?\b(?! for)|\bno thank you\b(?! for)|\bnot (?:a )?(?:good )?fit\b|\b(?:do not|don't|dont) need (?:your|this|these|any)\b|\bno need for (?:your|this|these)\b|\bnot looking for (?:any|new|a new|another)\b|\bnot relevant (?:to|for) (?:us|me)\b|\bwrong (?:person|contact)\b|\bnot the right (?:person|contact)\b/u],
  ['refusal.decline', /\bkein(?:e)? interesse\b|\bnicht interessiert\b|\bkein bedarf\b|\bnein,? danke\b|\bpas interesse\w*|\baucun interet\b|\bnon merci\b|\bno (?:me|nos) interesa\b|\bno (?:estoy|estamos) interesad\w*|\bsin interes\b|\bno,? gracias\b|\bnon (?:sono|siamo) interessat\w*|\bnon (?:mi|ci) interessa\b|\bno,? grazie\b|\bnessun interesse\b|\bnao (?:tenho|temos) interesse\b|\bnao (?:estou|estamos) interessad\w*|\bnao,? obrigad\w*|\bsem interesse\b|\bgeen interesse\b|\bniet geinteresseerd\b|\bgeen behoefte\b/u],
  ['refusal.decline', /不感兴趣|没(?:有)?兴趣|(?:暂时|目前|暂)?不需要(?!退订|取消订阅)|暂无需求|没有需求|无需求|不考虑|没有合作意向|无意向|興味(?:が)?(?:ありません|ない)|必要ありません/u],
  // ---- 拒联：删除个人数据 ----
  ['refusal.erase_data', /\b(?:delete|erase|remove|purge)\s+(?:all\s+)?(?:of\s+)?(?:my|our)\s+(?:personal\s+)?(?:data|information|info|details|records)\b|\bright to (?:be forgotten|erasure)\b|\bloschen sie (?:meine|unsere|alle)\b|\brecht auf (?:vergessenwerden|loschung)\b|\bsupprim\w+ (?:mes|nos|toutes mes) (?:donnees|informations|coordonnees)\b|\bdroit (?:a l'oubli|a l'effacement|d'effacement)\b|\b(?:borren|eliminen|supriman) (?:mis|nuestros|todos mis) datos\b|\bderecho (?:al olvido|de supresion)\b|\b(?:cancellate|eliminate) (?:i miei|i nostri) dati\b|\bdiritto all'oblio\b|\b(?:apaguem|excluam|eliminem) (?:meus|nossos) dados\b|删除(?:我|我们)的(?:个人)?(?:信息|数据|资料)|被遗忘权/u],
];

// A refusal may use an address, not a person, as its grammatical object.
// Require an action and a marketing channel in the same short span. These
// hints may queue review, never write a permanent opt-out on their own.
// French “ces” is a determiner, not Spanish “cesar” or French “cesser”.
const WITHDRAW_ACTION = /\b(?:refrain|remove|withdraw|erase|delete|exclude|cease|discontinue|stop|block|suppress|object|widerruf\w*|losch\w*|entfern\w*|untersag\w*|einstell\w*|stellen sie|widerspr\w*|cess\w*|arret\w*|stopp\w*|oppos\w*|retir\w*|supprim\w*|effac\w*|elimin\w*|borr\w*|cancel\w*|suprim\w*|suspend\w*|ces[ae]\w*|interromp\w*|interrump\w*|rimuov\w*|revoc\w*|opong\w*|no (?:me |nos )?envie\w*|non invia\w*|ne plus)\b/u;
const MARKETING_CHANNEL = /\b(?:marketing|advertising|promotional|mailing|sales (?:messages|emails|campaigns)|outreach|werb\w*|direktmarketing|nachfass\w*|akquise\w*|demarchage|prospection|publicit\w*|sollicitations?|promocion\w*|promozion\w*|mercadotecnia|comerciales|commerciali|commerciale|pubblicit\w*|publicidad|newsletter|contact (?:database|list))\b/u;
const EXCLUSION_LIST = /\b(?:do[- ]not[- ](?:contact|mail|email)|non[- ]sollicitation|no[- ]contacto|non sollecitare|sperrliste|werbesperre|liste noire|lista de exclusion|lista di esclusione)\b/u;

// A request can stop mail to one address while referring another contact.
// Never treat the referral itself as a refusal or as permission to send.
const ADDRESS_REFUSAL =
  /\b(?:do not|don'?t|stop|never)\s+(?:send|sending)\b.{0,90}\b(?:to (?:my|our|this) (?:inbox|address|e-?mail)|anymore|any more|again)\b|\bnicht mehr an (?:meine|unsere|diese) (?:adresse|mailadresse|e-?mail-adresse|postfach)\b|\bne plus (?:m'|nous |me )(?:envoyer|adresser|transmettre)\b|\bnon (?:mandar\w*|inviar\w*|spedir\w*) piu\b|\b(?:cancel\w*|rimuov\w*|elimin\w*) (?:i nostri|i miei|il mio|il nostro) (?:recapiti|contatti|indirizzo)\b|\bya no (?:me |nos )?(?:envie\w*|mande\w*)\b.{0,96}\b(?:correo|direccion|buzon|ofertas|propuestas)\b/u;

function possibleWithdrawal(text: string): boolean {
  if (EXCLUSION_LIST.test(text) || ADDRESS_REFUSAL.test(text)) return true;
  text = text.replace(/\bemergency stop (?:switch|button|circuit)s?\b/gu, ' ');
  // Bounded overlap keeps long paragraphs linear even with repeated cues.
  for (let i = 0; i < text.length; i += 96) {
    const span = text.slice(i, i + 192);
    if (WITHDRAW_ACTION.test(span) && MARKETING_CHANNEL.test(span)) return true;
  }
  return false;
}

// A request to pause correspondence is actionable even without an exact
// restart date. Ordinary sales timing ("try again next quarter") is separate.
function requestsContactPause(text: string): boolean {
  if (REPORTED_SPEECH_RE.test(text) ||
      /\b(?:if|unless|wenn|falls|example|how (?:do|can) i|asked (?:me|us) to|do not pause|don't pause|not to pause|ne pas suspendre|nicht pausieren)\b|不要暂停|无需暂停|示例/u.test(text)) return false;
  // Do not borrow the object from another instruction ("pause the meeting
  // and email me"). Sending goods and postponing a project are separate.
  const correspondence = /\b(?:outreach|correspondence|contact(?:ing)?|communications?|follow[ -]?ups?|e-?mail(?:s|ing)?|mailings?|nachrichten|kontakt\w*|envois?|courriels?|correos?|contact\w*|contatt\w*|mensagens|berichten|reach(?:ing)? out|writ(?:e|ing) to (?:me|us))\b|邮件|来信|联系|联络|連絡|メール/u;
  const pause = /\b(?:pause|suspend|temporarily stop|hold off|put .{0,44}on hold|pausieren|aussetzen|suspendre|suspendez|interrompre|pausar|suspendan?|sospendere|sospendete|suspendam?|pauzeren|pauzeer)\b|暂停|暂缓|一時停止/u;
  const restrict = /\b(?:do not|don't|not before|wait until|no further|no more|avoid|refrain from|defer|postpone|stop|keine|nicht|absehen|verzichten|pas de|ne pas|evitez|pas avant|no (?:me |nos )?(?:envien|contacten)|non (?:mi |ci )?contattate|geen|niet|nao)\b|不要|别再|请勿|暂不|お控え|ご遠慮/u;
  // German aussetzen splits around its object in a polite imperative.
  // Require a communication object and final particle, not "aus Deutschland".
  const suspendMail = /^(?:bitte\s+)?setzen sie (?:bitte )?(?:(?:den|die|das|alle|ihre|ihren|jegliche|jeglichen|weiteren?|weiterer|samtliche) ){0,4}(?:e-?mails?(?:[- ]versand)?|nachrichten|kontakt(?:aufnahme)?|schriftverkehr|korrespondenz)\b[^,;!?.]{0,100}\s+aus\s*[,!?.]*$/u;
  return text.split(/\s+(?:and|but|und|et|pero|ma)\s+|[;；]/u).some(clause =>
    (suspendMail.test(clause.trim()) && !/\b(?:nicht|nie|keinesfalls)\b/u.test(clause)) ||
    correspondence.test(clause) && (pause.test(clause) ||
      (TEMPORAL_PAUSE_RE.test(clause) && restrict.test(clause))) &&
    !/\b(?:order|shipment|production|delivery|payment|project|subscription|account|lieferung|commande|pedido)\b|订单|交货|生产|付款/u.test(clause));
}

function matchSegment(folded: string): string[] {
  let text = folded;
  text = text.replace(/\bavg\.? (?=monthly|annual|order|daily|weekly)|\bgdpr[- ]compliant\b/gu, ' ');
  for (const re of NEUTRALIZE) text = text.replace(re, ' ');
  const hits: string[] = possibleContactRefusal(text) || (!deletionRequest(text) && possibleWithdrawal(text)) ? ['refusal.stop_contact'] : [];
  if (requestsContactPause(text)) hits.push('refusal.temporary_pause');
  for (const [id, re] of RULES) if (!hits.includes(id) && re.test(text)) hits.push(id);
  return hits;
}

const REPLY_PREFIX = /^(?:re|fw|fwd|aw|wg|sv|tr|rv|vs|antw|回复|答复|转发)\s*[:：]/iu;

// Match explicit collective scope in the sender's own words. Never use a domain named
// in untrusted text as the target, only the original outbound recipient and company.
const COMPANY_REQUESTS = [
  // A company as the complete object is different from a department or an employee.
  /\b(?:do not|don't|never|stop) (?:contact(?:ing)?|e-?mail(?:ing)?) us (?:as (?:a|an) (?:company|firm|organization|organisation)|at our (?:company|firm|organization|organisation))(?=$|[.!?,;])/u,
  /\b(?:do not|don't|never|stop) (?:contact(?:ing)?|e-?mail(?:ing)?) (?:our|this) (?:company|firm|organisation|organization)(?: (?:again|anymore))?(?=$|[.!?,;])/u,
  /\b(?:kontaktieren sie unser unternehmen nicht mehr|ne plus contacter notre (?:societe|entreprise)|ne contactez plus notre (?:societe|entreprise)|no (?:vuelvan a )?contact(?:en|ar) (?:con |a )?nuestra empresa|non contattate (?:piu )?la nostra azienda)(?=$|[.!?,;])/u,
  /(?:不要再|别再|请勿|停止)联系(?:我司|我们公司|本公司)(?:了)?(?=$|[。！？，、,.!;])/u,
  /\b(?:do not|don't|never|stop) (?:contact(?:ing)?|e-?mail(?:ing)?|writ(?:e|ing) to) (?:(?:anyone|anybody|everyone) (?:at|in|from) |(?:any|all) of our (?:employees|team|staff)|our (?:whole|entire) (?:company|team|staff|organization|organisation|domain))\b/u,
  /\b(?:remove|unsubscribe|block|suppress|blacklist|take) (?:everyone at |our (?:(?:whole|entire) (?:company|team|staff)|(?:entire |whole )?domain))\b|\bdomain-wide do-not-contact\b/u,
  /\b(?:do not|don't) wish to be contacted\b.{0,120}\ball our (?:employees|staff|offices)\b/u,
  /(?:不要再|别再|请勿|禁止|停止)(?:给|向|联系|打扰)(?:(?:我司|本公司|我们公司|我公司)的?(?:任何人|所有人|全体员工|任何员工)|全公司)|(?:屏蔽|拉黑|封禁)(?:我们|我司|本公司)的?(?:整个|所有)?域名/u,
  /\b(?:kontaktieren sie niemanden (?:mehr )?(?:in|aus) unserem unternehmen|keine weiteren e-mails an unsere firma (?:oder|und) unsere mitarbeiter|sperren sie unsere (?:komplette )?domain|untersagt\b.{0,150}\ban mitarbeiter unter)\b/u,
  /\b(?:ne (?:contactez plus personne dans notre entreprise|plus contacter notre (?:societe|entreprise) ni nos (?:collaborateurs|employes))|bloquez (?:definitivement )?(?:le|notre) domaine|cesser\b.{0,150}\bvers nos adresses)\b/u,
  /\b(?:no (?:contacten a nadie de nuestra empresa|vuelvan a contactar con nuestra empresa ni con nuestros empleados)|bloqueen nuestro dominio|cese definitivo\b.{0,180}\bdirigido a @)/u,
  /\b(?:non contattate piu la nostra azienda ne i nostri dipendenti|bloccate (?:permanentemente )?il dominio|diffida\b.{0,160}\ba qualsiasi casella)\b/u,
];
const ROUTING_ONLY = /\b(?:else|directly|instead|other|i handle purchasing|company's (?:sales|purchasing) team|personal addresses|private addresses|our team in|only (?:me|contact)|direkt mich)\b|其他(?:人|同事|员工)|直接发给我|只联系我|除了我|别找我同事/u;
const GROUP_MENTION = /\b(?:stop|never|do not|don't) (?:e-?mail(?:ing)?|contact(?:ing)?) (?:our|this) (?:company|employees|team|staff)\b|(?:不要再|别再|请勿)联系我司/u;

export function assessRecipientReview(
  email: ParsedEmail,
  opts: { outbound?: { subject?: string | null; body?: string | null }; automatic?: boolean } = {},
): RecipientReviewAssessment {
  const base = email.textBody.trim() ? email.textBody : complianceHtmlText(email.htmlBody ?? '');
  // S-91：去引文后超过 20,000 字的长回复，除前 20,000 字外补扫末尾 4,000 字，避免长信尾部拒联/投诉漏判。
  const strippedOwn = stripSignatureFooterControls(cutLooseQuotes(stripQuotedReplyText(base.replace(/\r\n/gu, '\n'))));
  const own = strippedOwn.length > SCAN_LIMIT
    ? `${strippedOwn.slice(0, SCAN_LIMIT)}\n${strippedOwn.slice(Math.max(SCAN_LIMIT, strippedOwn.length - TAIL_SCAN_LIMIT))}`
    : strippedOwn;
  const ours = outboundLines(opts.outbound);
  const kept = own.split('\n').filter((line) => {
    const value = fold(line);
    return !value || (!OUR_FOOTER.test(value) && !ours.has(value));
  }).join('\n').trim();
  const excerpt = kept.slice(0, RECIPIENT_REVIEW_EXCERPT_LIMIT);
  const found = new Map<string, RecipientReviewSignal>();
  // 整行页脚先按原长度抹空（保持位置不变），网址与邮箱里的点也不再切句。
  const masked = kept.split('\n')
    .map((line) => {
      const value = fold(line);
      if (/^informationen nach art\.? 13 dsgvo zur datenverarbeitung bei [\p{L}\d &-]{1,90}\.?$/u.test(value) &&
          !possibleWithdrawal(value) && !/\b(?:spam|abmahnung|anwalt|beschwerde)\b/u.test(value)) return ' '.repeat(line.length);
      // A single URL or mention of a newsletter cannot hide another sentence
      // reporting abuse. Still exclude standalone boilerplate below.
      return DISCLAIMER.test(value) && !possibleWithdrawal(value) && !/\b(?:spam|junk|phishing|pourriel)\b/u.test(value)
        ? ' '.repeat(line.length) : line;
    })
    .join('\n')
    .replace(/https?:\/\/\S{1,2048}|\bwww\.\S{1,2048}|[^\s@]{1,64}@[^\s@.]{1,63}(?:\.[^\s@.]{1,63}){1,8}/gu, (value) => ' '.repeat(value.length));
  const parts = segments(masked);
  for (const part of parts) {
    if (DISCLAIMER.test(part.folded) && !possibleWithdrawal(part.folded) &&
        !/\b(?:spam|junk|phishing|pourriel)\b/u.test(part.folded)) continue;
    for (const id of matchSegment(part.folded)) {
      if (!found.has(id)) found.set(id, { id, source: 'body', at: part.at < excerpt.length ? part.at : null });
    }
  }
  const automatic = opts.automatic ?? isAutomatic(email);
  const originalBody = fold(kept);
  let foldedBody = originalBody;
  for (const pattern of NEUTRALIZE) foldedBody = foldedBody.replace(pattern, ' ');
  const routing = ROUTING_ONLY.test(foldedBody) || originalBody !== originalBody.replace(KEEP_CONTACT, ' ');
  // A request for a quotation must be distinct from the opt-out itself.
  // A signature, catalog name or complaint about the price is insufficient.
  const buyerConflict = !routing && kept.split(/[.!?。！？;；\n,，]/u).some(part => {
    const request = fold(part).replaceAll('請', '请').replaceAll('發', '发').replaceAll('報價', '报价').replaceAll('樣品', '样品');
    if (/\b(?:who|why|never|stop|unsubscribe|don't|do not)\b|谁|誰|为何|为什么|退订|不要/u.test(request)) return false;
    return /\b(?:send|share|provide|senden|schicken|envoyez|enviennos|inviate|need|request)\b|(?:请|需要|希望).{0,12}(?:发|提供|报价|样品)/u.test(request) &&
      hasBuyerRequest(request);
  });
  const mixed = buyerConflict || routing || hasBuyerRequest(kept) || hasBuyerRequest(foldedBody) || /\b(?:but|however|aber|sondern|mais|pero|tuttavia)\b|但是|不过|然而/u.test(foldedBody);
  const companyRequest = COMPANY_REQUESTS.some(pattern => pattern.test(foldedBody));
  // A question, quotation, negation or limited pause cannot establish a permanent prohibition.
  const qualified = TEMPORAL_PAUSE_RE.test(foldedBody) || REPORTED_SPEECH_RE.test(foldedBody) ||
    /\b(?:if|unless|for example|asked|not asking|do not remove|don't remove|not to)\b|[?？“”"]|示例|不是要/u.test(foldedBody);
  if (mixed && /\b(?:no need for|(?:we|i) (?:do not|don't) need)\b/u.test(foldedBody)) {
    found.set('refusal.decline', { id: 'refusal.decline', source: 'body', at: null });
  }
  if (!automatic && companyRequest && !mixed) {
    if (!qualified) found.set('refusal.company_explicit', { id: 'refusal.company_explicit', source: 'body', at: null });
    found.set('refusal.company', { id: 'refusal.company', source: 'body', at: null });
  } else if (GROUP_MENTION.test(foldedBody) || (mixed && companyRequest)) {
    found.set('refusal.stop_contact', { id: 'refusal.stop_contact', source: 'body', at: null });
  }
  const bodyHits = found.size;
  const subject = email.subject?.trim() ?? '';
  const appendedStop = !kept && /[-–—:]\s*(?:unsubscribe|stop|退订)\s*$/iu.test(subject) &&
    !fold(opts.outbound?.subject ?? '').endsWith(fold(subject.replace(REPLY_PREFIX, '')));
  if (subject && (!REPLY_PREFIX.test(subject) || appendedStop) && !ours.has(fold(subject))) {
    for (const id of matchSegment(fold(subject))) {
      if (!found.has(id)) found.set(id, { id, source: 'subject', at: null });
    }
  }
  if (automatic && found.size) found.set('auto.with_refusal', { id: 'auto.with_refusal', source: 'header', at: null });
  const signals = [...found.values()];
  return {
    signals,
    kind: kindOf(signals),
    mixed, routing, buyerConflict,
    longReply: kept.length > LONG_REPLY_CHARS || parts.length >= LONG_REPLY_SEGMENTS,
    subjectOnly: bodyHits === 0 && found.size > 0,
    automatic,
    original: email.textBody.trim() ? { format: 'text', body: email.textBody }
      : email.htmlBody?.trim() ? { format: 'html', body: email.htmlBody }
      : { format: 'text', body: email.subject ?? '' },
    excerpt,
    excerptTruncated: kept.length > RECIPIENT_REVIEW_EXCERPT_LIMIT,
  };
}

function isAutomatic(email: ParsedEmail): boolean {
  const header = (name: string) => (email.headers[name]?.[0] ?? '').trim().toLowerCase();
  const auto = header('auto-submitted');
  return (auto !== '' && auto !== 'no') || ['yes', 'true'].includes(header('x-autoreply')) ||
    header('x-auto-response-suppress') !== '' || ['auto_reply', 'junk'].includes(header('precedence')) ||
    /\b(?:out of (?:the )?office|auto(?:matic)?\s*reply|autoreply|abwesenheitsnotiz|automatische\s+antwort|fuori\s+ufficio|respuesta\s+autom[áa]tica|r[ée]ponse\s+automatique)\b|^(?:自动回复|外出自动回复|休假通知)/iu
      .test(email.subject ?? '');
}

function kindOf(signals: readonly RecipientReviewSignal[]): RecipientReviewKind | null {
  if (!signals.length) return null;
  return signals.some((signal) => signal.id.startsWith('report.')) ? 'REPORT' : 'REFUSAL';
}

// ---------------------------------------------------------------------------
// 分流：原规则的结果 + 识别结果 → 最终写入
// ---------------------------------------------------------------------------

export type InboundKind = 'REPLY' | 'UNSUBSCRIBE' | 'COMPLAINT' | 'BOUNCE';
export interface RecipientReviewRouteInput {
  readonly arf: boolean;
  readonly dsn: boolean;
  /** 原规则（含主题）判定。 */
  readonly kind: InboundKind;
  /** 去掉主题后原规则的判定，用于识别“只在主题里”。 */
  readonly bodyKind: InboundKind;
  readonly classification: string;
  readonly senderVerified: boolean;
  readonly assessment: RecipientReviewAssessment | null;
}
export interface RecipientReviewRoute {
  readonly kind: InboundKind;
  /** null 表示沿用原规则计算是否写停联。 */
  readonly suppress: boolean | null;
  readonly review: null | {
    readonly kind: RecipientReviewKind;
    readonly signals: readonly RecipientReviewSignal[];
    readonly company?: boolean;
    readonly legacyAction: RecipientReviewLegacyAction;
  };
}

export function routeRecipientReview(input: RecipientReviewRouteInput): RecipientReviewRoute {
  const legacy: RecipientReviewRoute = { kind: input.kind, suppress: null, review: null };
  if (input.arf || input.dsn || input.kind === 'BOUNCE') return legacy;
  const found = [...(input.assessment?.signals ?? [])];
  const add = (id: string) => { if (!found.some((s) => s.id === id)) found.push({ id, source: 'rule', at: null }); };
  let legacyAction: RecipientReviewLegacyAction = 'NONE';
  if (input.assessment?.automatic) return { kind: 'REPLY', suppress: false, review: null };
  // A verified company-wide prohibition includes the original recipient.
  // Other addresses remain under review until scope is confirmed.
  if (found.some(signal => signal.id === 'refusal.company')) {
    // A company review never replaces an independently verified personal opt-out.
    const direct = input.senderVerified && (found.some(signal => signal.id === 'refusal.company_explicit') ||
      (input.bodyKind === input.kind && (input.kind === 'UNSUBSCRIBE' || input.kind === 'COMPLAINT')));
    if (direct) add('personal.suppressed');
    return { kind: direct ? (input.kind === 'COMPLAINT' ? 'COMPLAINT' : 'UNSUBSCRIBE') : 'REPLY', suppress: direct, review: {
      kind: kindOf(found) ?? 'REFUSAL', company: true, signals: found, legacyAction: input.kind === 'REPLY' ? 'NONE' : input.kind,
    } };
  }
  if (input.kind === 'UNSUBSCRIBE' || input.kind === 'COMPLAINT') {
    const subjectOnly = input.bodyKind === 'REPLY';
    const conflict = input.kind === 'UNSUBSCRIBE' && input.assessment?.buyerConflict;
    if (input.senderVerified && !subjectOnly && !conflict) return legacy;
    if (conflict) add('conflict.buyer_request');
    legacyAction = input.kind;
    if (!input.senderVerified) add('explicit.unverified_sender');
    if (subjectOnly) add('explicit.subject_only');
    const kind: RecipientReviewKind = input.kind === 'COMPLAINT' || kindOf(found) === 'REPORT' ? 'REPORT' : 'REFUSAL';
    return { kind: 'REPLY', suppress: false, review: { kind, signals: found, legacyAction } };
  }
  // A request to erase personal information is a manual task, never consent
  // withdrawal by itself. Independent contact restrictions still require review.
  if (input.classification === 'DELETION_REQUEST' && !found.some(s =>
    s.id === 'refusal.temporary_pause' || s.id === 'refusal.stop_contact' || s.id === 'refusal.unsubscribe' || s.id === 'report.spam')) return legacy;
  if (input.senderVerified && found.every(s => s.id === 'refusal.decline' && s.source === 'body')) return legacy;
  if (!input.senderVerified && input.classification === 'NEGATIVE') add('explicit.unverified_sender');
  if (!found.length) return legacy;
  return { kind: 'REPLY', suppress: false, review: { kind: kindOf(found) ?? 'REFUSAL', signals: found, legacyAction } };
}
