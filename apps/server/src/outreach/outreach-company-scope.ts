const FREEMAIL_DOMAINS = new Set([
  'libero.it', 'alice.it', 'virgilio.it', 'tiscali.it', 'hotmail.it', 'outlook.it', 'orange.fr',
  'free.fr', 'laposte.net', 'wanadoo.fr', 'sfr.fr', 'hotmail.es', 'outlook.es', 'telefonica.net',
  'yahoo.com.mx', 'hotmail.de', 'live.de', 'gmx.at', 'gmx.ch', 'bluewin.ch', 'aliyun.com', 'sina.cn',
  'yahoo.com.cn', 'ymail.com', 'zoho.com', 'pm.me', 'tutanota.com', 'naver.com', 'rediffmail.com',
  'seznam.cz', 'wp.pl', 'o2.pl', 'uol.com.br', 'bol.com.br', 'yahoo.com.br', 'yahoo.in', 'btinternet.com',
  'comcast.net', 'att.net', 'verizon.net',
  'gmail.com', 'outlook.cn', 'hotmail.co.uk', 'outlook.de', 'outlook.fr', 'hotmail.fr',
  'yahoo.co.uk', 'yahoo.de', 'yahoo.fr', 'yahoo.co.jp', 'yahoo.es', 'yahoo.it',
  'mail.com', 'msn.com', 'aol.com', 'yeah.net', 'vip.qq.com', 'vip.163.com', '139.com', '189.cn',
  'sohu.com', 'yandex.com', 'yandex.ru', 'mail.ru', 'gmx.com', 'hey.com', 'mac.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'yahoo.com',
  'icloud.com',
  'me.com',
  'proton.me',
  'protonmail.com',
  'qq.com',
  'foxmail.com',
  '163.com',
  '126.com',
  'sina.com',
  'gmx.de',
  'gmx.net',
  'web.de',
  't-online.de',
]);

export function normalizeCompanyKey(name: string | null | undefined): string | null {
  if (!name) return null;
  const normalized = name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
  if (/^(?:n[./ ]?a|unknown|none|null|not (?:known|available|applicable)|private|individual|personal|self[- ]employed|freelancer|个人|未知|不详|暂无|未填写|无|[-—–_.?]+)$/u.test(normalized)) return null;
  return normalized.length >= 2 ? normalized : null;
}

export function recipientDomain(email: string | null | undefined): string | null {
  if (!email) return null;
  const at = email.lastIndexOf('@');
  if (at <= 0) return null;
  const domain = email.slice(at + 1).trim().toLowerCase().replace(/\.+$/u, '');
  if (!domain || FREEMAIL_DOMAINS.has(domain)) return null;
  return domain;
}

/** Only the engine company attached to the original delivery can establish a domain. */
export function corporateEmailDomain(email: string | null | undefined, website?: string | null): string | null {
  const domain = recipientDomain(email);
  if (!domain || !website) return null;
  const official = website.trim().toLowerCase().replace(/^www\./u, '').replace(/\.+$/u, '');
  return domain === official ? domain : null;
}
