const FREEMAIL_DOMAINS = new Set([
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
  return normalized.length >= 2 ? normalized : null;
}

export function corporateEmailDomain(email: string | null | undefined): string | null {
  if (!email) return null;
  const at = email.lastIndexOf('@');
  if (at <= 0) return null;
  const domain = email.slice(at + 1).trim().toLowerCase();
  if (!domain || FREEMAIL_DOMAINS.has(domain)) return null;
  return domain;
}
