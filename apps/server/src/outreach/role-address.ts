const ROLE_OR_SHARED_LOCAL_PARTS = new Set([
  'noreply', 'no-reply', 'no_reply', 'donotreply', 'do-not-reply', 'do_not_reply',
  'notification', 'notifications', 'notify', 'alert', 'alerts',
  'mailer-daemon', 'postmaster', 'bounce', 'bounces', 'daemon', 'auto', 'automated', 'autoresponder',
  'wordpress', 'form', 'forms', 'webform', 'website', 'webmaster', 'system', 'robot', 'bot',
  'relay', 'forward', 'forwarding', 'portal', 'platform', 'marketplace',
  'info', 'contact', 'sales', 'support', 'service', 'hello', 'hi',
  'inquiry', 'inquiries', 'enquiry', 'enquiries', 'admin', 'office', 'team', 'help', 'helpdesk',
  'billing', 'finance', 'accounts', 'hr', 'jobs', 'careers', 'marketing', 'pr', 'press', 'media',
  'legal', 'privacy', 'compliance', 'security', 'abuse', 'feedback',
  'orders', 'order', 'purchase', 'purchasing', 'procurement', 'rfq', 'quote', 'quotes',
  'export', 'import', 'trade', 'business', 'general', 'mail', 'inbox', 'reception',
  'customercare', 'customer-service', 'customerservice', 'leads', 'lead', 'crm',
  'messaging', 'messages', 'message',
]);

const ROLE_OR_SHARED_PREFIX_RE =
  /^(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|mailer[-_.]?daemon|auto[-_.]?reply|form[-_.]?relay|web[-_.]?form|notify|alert|bounce)/i;

export function isRoleOrSharedAddress(email: string | null | undefined): boolean {
  if (!email) return false;
  const trimmed = email.trim().toLowerCase();
  const at = trimmed.lastIndexOf('@');
  if (at <= 0) return false;
  const local = trimmed.slice(0, at).replace(/\+.*$/, '');
  if (!local) return true;
  if (ROLE_OR_SHARED_LOCAL_PARTS.has(local)) return true;
  return ROLE_OR_SHARED_PREFIX_RE.test(local);
}
