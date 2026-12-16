import { cleanEmail, cleanText, EMAIL_LIMIT } from './cooperation-sanitizer.js';

/** 官网表单固定来源；客户端不能自报来源，避免伪造渠道口径。 */
export const COOPERATION_INTENT_SOURCE = 'website';

export const COOPERATION_BODY_BYTES = 24 * 1024;
export const cooperationFields = {
  name: { max: 100, required: true },
  email: { max: EMAIL_LIMIT, required: true },
  company: { max: 200 },
  contact: { max: 300 },
  industry: { max: 100 },
  region: { max: 100 },
  message: { max: 2000, multiline: true },
} as const;

export type CooperationIntentInput = {
  [K in keyof typeof cooperationFields]: typeof cooperationFields[K] extends { required: true }
    ? string : string | null;
};

export function parseCooperationIntentPayload(body: unknown): CooperationIntentInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new TypeError('body must be an object');
  }
  const record = body as Record<string, unknown>;
  return {
    name: cleanText('name', record.name, cooperationFields.name)!,
    email: cleanEmail(record.email),
    company: cleanText('company', record.company, cooperationFields.company),
    contact: cleanText('contact', record.contact, cooperationFields.contact),
    industry: cleanText('industry', record.industry, cooperationFields.industry),
    region: cleanText('region', record.region, cooperationFields.region),
    message: cleanText('message', record.message, cooperationFields.message),
  };
}
