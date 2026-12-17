import type { operations } from '@gain-saas/engine-client/isolated';
import { createHmac } from 'node:crypto';
import { HttpException, Inject, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { z } from 'zod';
import { EngineTokenSigner, OPS_ENGINE_WORKSPACE } from '../service/engine-token.signer.js';

export type Actor = { workspaceId: string; userId: string; role: 'admin' | 'member' };
const allowlists = {
  reply: 'OUTREACH_MANUAL_REPLY_WORKSPACES',
  mail: 'COMMUNICATION_AI_MAIL_WORKSPACES',
  whatsapp: 'COMMUNICATION_AI_WHATSAPP_WORKSPACES',
} as const;
type Feature = keyof typeof allowlists;
type Inference = operations['isolatedCommunicationTask'];
type Wire = Inference['requestBody']['content']['application/json'];
type TaskResult = Inference['responses'][200]['content']['application/json']['data']['result'];
const tasks = {
  'communication.mail_localize': 'mail',
  'communication.mail_analyze': 'mail',
  'communication.mail_reply': 'mail',
  'communication.whatsapp_translate': 'whatsapp',
  'communication.whatsapp_suggest': 'whatsapp',
  'communication.whatsapp_commitment': 'whatsapp',
} as const satisfies Record<Wire['task'], Feature>;
// Domain services redact and validate input before dispatch. The peer enforces the corresponding variant.
type Request = Pick<Wire, 'task' | 'requestId' | 'startedAt'> & { input: Record<string, unknown> };
// Validate redacted domain data at the transport boundary. The generated union
// checks required keys and literals. Lengths and canonicalization stay with the engine.
const text = z.string();
const language = { targetLanguage: text };
const display = { displayLanguage: text, targetLanguage: text.optional() };
const submission = z.discriminatedUnion('task', [
  z.strictObject({ task: z.literal('communication.mail_localize'), input: z.strictObject({
    ...language, region: text.optional(), subject: text.optional(), text, mode: z.enum(['draft', 'points']), purpose: text.optional(),
  }) }),
  z.strictObject({ task: z.literal('communication.mail_analyze'), input: z.discriminatedUnion('mode', [
    z.strictObject({ mode: z.literal('translate'), ...language, text, kind: z.enum(['subject', 'body']) }),
    z.strictObject({ mode: z.literal('overview'), ...language, currentText: text, subject: text, coverage: z.enum(['complete', 'partial']) }),
  ]) }),
  z.strictObject({ task: z.literal('communication.mail_reply'), input: z.strictObject({
    ...display, subject: text, currentText: text, userPoints: text,
  }) }),
  z.strictObject({ task: z.literal('communication.whatsapp_translate'), input: z.strictObject({
    ...language, items: z.array(z.strictObject({ key: z.int(), text })),
  }) }),
  z.strictObject({ task: z.literal('communication.whatsapp_suggest'), input: z.strictObject({
    ...display, userIntent: text.optional(), messages: z.array(z.strictObject({ direction: z.enum(['inbound', 'outbound']), text })),
  }) }),
  z.strictObject({ task: z.literal('communication.whatsapp_commitment'), input: z.strictObject({ text }) }),
]);

export const COMMUNICATION_TRANSPORT = Symbol('communication-stub');
export interface CommunicationTransport {
  mode: 'stub';
  post(token: string, body: Wire): Promise<unknown>;
}
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
export function communicationEnabled(feature: Feature, workspaceId: string): boolean {
  return process.env.NODE_ENV === 'test' && process.env.COMMUNICATION_MODE === 'stub' &&
    uuid.test(workspaceId) && workspaceId !== OPS_ENGINE_WORKSPACE && Object.hasOwn(allowlists, feature) &&
    (process.env[allowlists[feature]] ?? '').split(',').some(id => id.trim() === workspaceId);
}
export function assertCommunicationEnabled(feature: Feature, workspaceId: string) {
  if (!communicationEnabled(feature, workspaceId)) throw new NotFoundException('NOT_FOUND');
}

function failure(status: number, code: string, retryAfterSeconds?: number): never {
  throw new HttpException({ error: { code, message: code, ...(retryAfterSeconds ? { retryAfterSeconds } : {}) } }, status);
}

const plain = (limit: number) => z.string().max(2 * limit).refine(value =>
  !!value.trim() && Array.from(value).length <= limit && !/[\uD800-\uDFFF]/u.test(value) &&
  !/\p{Cc}/u.test(value.replace(/[\r\n\t]/gu, '')));
const header = () => plain(300).refine(value => !/[\r\n\u2028\u2029]/u.test(value));
const canonicalLanguage = (allowUnd: boolean) => z.string().max(64).refine(value => {
  try { return (allowUnd || value !== 'und') && Intl.getCanonicalLocales(value)[0] === value; } catch { return false; }
});
const checks = z.array(plain(2000)).max(5);
const needsLanguage = z.strictObject({ kind: z.literal('needs_language') });
const taskResults = {
  'communication.mail_localize': z.strictObject({ subject: header(), body: plain(20000), questions: checks }),
  'communication.mail_reply': z.union([
    needsLanguage,
    z.strictObject({ kind: z.literal('draft'), body: plain(20000), displayBody: plain(20000), checks, language: canonicalLanguage(false) }),
  ]),
  'communication.whatsapp_commitment': z.union([
    z.strictObject({ kind: z.literal('none') }),
    z.strictObject({ kind: z.literal('candidate'), quote: plain(400), dateHint: plain(80).nullable() }),
  ]),
  'communication.whatsapp_suggest': z.union([
    needsLanguage,
    z.strictObject({ kind: z.literal('suggestion'), reply: plain(2000), displayReply: plain(2000), language: canonicalLanguage(false) }),
  ]),
  'communication.whatsapp_translate': z.strictObject({ items: z.array(z.union([
    z.strictObject({ key: z.int().nonnegative(), status: z.literal('translated'), translation: plain(20000) }),
    z.strictObject({ key: z.int().nonnegative(), status: z.literal('failed') }),
  ])).min(1).max(10) }),
};
const mailTranslateResult = z.strictObject({ translation: plain(20000) });
const mailOverviewResult = z.strictObject({
  summary: plain(600), intent: z.enum(['inquiry', 'interested', 'declined', 'unclear']),
  evidence: z.array(plain(8000)).max(3), sourceLanguage: canonicalLanguage(true),
  languageState: z.enum(['single', 'mixed', 'unknown']),
});
function canonicalTarget(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try { return Intl.getCanonicalLocales(raw)[0]; } catch { return undefined; }
}
const normalizeText = (value: string) => value.normalize('NFC').replace(/\s+/gu, ' ').trim();
function validateResult(request: Request, raw: Record<string, unknown>): TaskResult {
  if (request.task === 'communication.mail_analyze') {
    const schema = request.input.mode === 'translate' ? mailTranslateResult : request.input.mode === 'overview' ? mailOverviewResult : null;
    if (!schema) failure(422, 'OUTPUT_INVALID');
    const outcome = schema.safeParse(raw);
    if (!outcome.success) failure(422, 'OUTPUT_INVALID');
    if (request.input.mode === 'overview') {
      const data = outcome.data as z.output<typeof mailOverviewResult>;
      const source = typeof request.input.currentText === 'string' ? normalizeText(request.input.currentText) : '';
      if (!data.evidence.length || !data.evidence.every(quote => source.includes(normalizeText(quote)))) {
        return { ...data, evidence: [], intent: 'unclear' } satisfies TaskResult;
      }
      return data satisfies TaskResult;
    }
    return outcome.data satisfies TaskResult;
  }
  const outcome = taskResults[request.task].safeParse(raw);
  if (!outcome.success) failure(422, 'OUTPUT_INVALID');
  const data = outcome.data;
  if ('items' in data) {
    const items = request.input.items;
    if (!Array.isArray(items) || items.length !== data.items.length ||
        data.items.some((item, index) => item.key !== index || item.key !== items[index]?.key)) failure(422, 'OUTPUT_INVALID');
  } else if ('kind' in data && data.kind === 'needs_language') {
    if (request.input.targetLanguage !== undefined) failure(422, 'OUTPUT_INVALID');
  } else if ('kind' in data && (data.kind === 'suggestion' || data.kind === 'draft')) {
    const expected = canonicalTarget(request.input.targetLanguage);
    if (request.input.targetLanguage !== undefined && (!expected || expected !== data.language)) {
      failure(422, 'OUTPUT_INVALID');
    }
  } else if ('kind' in data && data.kind === 'candidate') {
    if (typeof request.input.text !== 'string' || !request.input.text.includes(data.quote) ||
        (data.dateHint !== null && !data.quote.includes(data.dateHint))) {
      failure(422, 'OUTPUT_INVALID');
    }
  }
  return data satisfies TaskResult;
}

const peerDetail = z.object({ code: z.string(), retryAfterSeconds: z.unknown().optional() });
const peerError = z.object({ response: z.union([peerDetail, z.object({ error: peerDetail })]) });
const identity = { requestId: z.string(), taskVersion: z.literal('1') };
const running = z.strictObject({ ...identity, status: z.literal('running') }) satisfies z.ZodType<Inference['responses'][202]['content']['application/json']['data']>;
const receipt = z.union([
  running,
  z.strictObject({ ...identity, result: z.record(z.string(), z.unknown()) }),
]);
const knownErrors = new Map([
  ['REQUEST_CHANGED',409], ['RESULT_EXPIRED',409], ['OUTCOME_UNKNOWN',409], ['LIMIT_REACHED',429],
  ['NOT_FOUND',404], ['TASK_UNAVAILABLE',503], ['UPSTREAM_TIMEOUT',503], ['INPUT_INVALID',422], ['OUTPUT_INVALID',422],
]);

@Injectable()
export class CommunicationClient {
  constructor(
    @Inject(EngineTokenSigner) private readonly signer: EngineTokenSigner,
    @Optional() @Inject(COMMUNICATION_TRANSPORT) private readonly transport?: CommunicationTransport,
  ) {}

  version({ workspaceId, userId }: Actor, parts: readonly unknown[]): string {
    const raw = process.env.COMMUNICATION_HMAC_KEY_BASE64 ?? '';
    const key = Buffer.from(raw, 'base64');
    if (key.length !== 32 || key.toString('base64') !== raw) failure(503, 'TASK_UNAVAILABLE');
    return createHmac('sha256', key).update(JSON.stringify(['communication/v1', workspaceId, userId, parts])).digest('hex');
  }

  async invoke(actor: Actor, req: Request): Promise<TaskResult & Record<string, unknown>> {
    if (!actor || !req) failure(403, 'FORBIDDEN');
    const { task, requestId, startedAt, input } = req;
    if (!Object.hasOwn(tasks, task) || !uuid.test(actor.userId) || 'kind' in actor ||
        !['admin', 'member'].includes(actor.role) ||
        (actor.role !== 'admin' && (task === 'communication.mail_localize' || task === 'communication.mail_reply'))) {
      failure(403, 'FORBIDDEN');
    }
    const feature = tasks[task];
    const checkAccess = () => {
      assertCommunicationEnabled(feature, actor.workspaceId);
      if (task === 'communication.whatsapp_commitment' &&
          !(process.env.COMMUNICATION_COMMITMENT_WORKSPACES ?? '').split(',').some(id => id.trim() === actor.workspaceId)) {
        failure(404, 'NOT_FOUND');
      }
    };
    checkAccess();
    if (this.transport?.mode !== 'stub') failure(503, 'TASK_UNAVAILABLE');
    if (typeof requestId !== 'string' || !requestId.trim() || typeof startedAt !== 'string' || !startedAt.trim()) {
      failure(422, 'INPUT_INVALID');
    }
    const checked = submission.safeParse({ task, input });
    if (!checked.success) failure(422, 'INPUT_INVALID');
    const body: Wire = { ...checked.data, requestId, startedAt, contractVersion: 1, taskVersion: '1' };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let payload: unknown;
    try {
      const token = await this.signer.mintCommunication(actor.workspaceId, actor.userId);
      checkAccess();
      payload = await Promise.race([
        this.transport.post(token, body),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new HttpException({ code: 'UPSTREAM_TIMEOUT' }, 503)), 30000);
          timer.unref?.();
        }),
      ]);
    } catch (error) {
      // The in-process peer may use another Nest runtime. Copy only a known status code.
      if (error instanceof HttpException && error.getStatus() === 404) failure(404, 'NOT_FOUND');
      const parsed = peerError.safeParse(error);
      if (parsed.success) {
        const detail = parsed.data.response;
        const info = 'error' in detail ? detail.error : detail;
        const status = knownErrors.get(info.code);
        const retry =
          typeof info.retryAfterSeconds === 'number' &&
          Number.isInteger(info.retryAfterSeconds) &&
          info.retryAfterSeconds > 0 &&
          info.retryAfterSeconds <= 86400
            ? info.retryAfterSeconds
            : undefined;
        if (status) failure(status, info.code, status === 429 ? retry : undefined);
      }
      failure(503, 'TASK_UNAVAILABLE');
    } finally {
      clearTimeout(timer);
    }
    checkAccess();
    const parsed = receipt.safeParse((payload as { data?: unknown } | null)?.data);
    if (!parsed.success || parsed.data.requestId !== requestId) failure(422, 'OUTPUT_INVALID');
    if ('status' in parsed.data) failure(409, 'TASK_RUNNING');
    return validateResult(req, parsed.data.result);
  }
}
