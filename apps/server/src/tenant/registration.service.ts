import {
  BadRequestException, ConflictException, ForbiddenException, GoneException, Inject, Injectable, Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { AppConfig } from '../config/configuration.js';
import { cleanEmail, cleanText, ContentRejectedError } from '../cooperation/cooperation-sanitizer.js';
import { AuthThrottleService } from '../shared/auth-throttle.service.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import { normalizeEmailForThrottle } from './auth.helpers.js';
import { IdentityMailService } from './identity-mail.service.js';

const uuid = z.string().uuid().refine(value => value[14] === '4').transform(value => value.toLowerCase());
const intake = z.object({
  requestId: uuid, companyName: z.string(), email: z.string(), region: z.string().optional(),
  registrationNumber: z.string().optional(), inviteCode: z.string().optional(),
}).strict();
const purpose = z.enum(['progress', 'supplement']);
type Purpose = z.infer<typeof purpose>;
type VerificationMail = { email: string; reference: string; code: string; purpose: Purpose };
const locator = z.object({ reference: uuid, email: z.string() }).strict();
const challenge = locator.extend({ purpose });
const progress = locator.extend({ code: z.string().regex(/^\d{8}$/) });
const supplement = progress.extend({ requestId: uuid, text: z.string() });
const invalid = () => new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: '请检查申请信息' } });
const unavailable = () => new ServiceUnavailableException({
  error: { code: 'VERIFICATION_UNAVAILABLE', message: '本人验证暂不可用，请保留受理编号' },
});
const denied = () => new ForbiddenException({
  error: { code: 'VERIFICATION_FAILED', message: '请核对受理编号、邮箱及验证码，或重新获取验证码' },
});
const conflict = () => new ConflictException({
  error: { code: 'IDEMPOTENCY_CONFLICT', message: '本次提交的信息已变更，请重新提交' },
});

export function retiredAdmission(): never {
  throw new GoneException({ error: { code: 'ADMISSION_RETIRED', message: '该操作已停用，请联系企业管理员' } });
}

@Injectable()
export class RegistrationDelivery {
  constructor(private readonly mail?: IdentityMailService) {}

  isAvailable(): boolean { return this.mail?.isAvailable() === true; }

  async send({ purpose, ...message }: VerificationMail): Promise<void> {
    if (!this.mail) throw unavailable();
    await this.mail.send({ ...message, kind: `registration-${purpose}` });
  }
}

function validate<T>(fn: () => T): T {
  try { return fn(); } catch (error) {
    if (error instanceof ContentRejectedError || error instanceof z.ZodError) throw invalid();
    throw error;
  }
}

type Tx = Prisma.TransactionClient;
async function record(tx: Tx, reference: string, event: string) {
  await tx.auditLog.create({ data: {
    realm: 'service', actorId: 'enterprise-applicant',
    action: 'enterprise.application.' + event, target: reference,
  } });
}

@Injectable()
export class RegistrationService {
  private readonly pii: PiiCryptoService;
  private readonly logger = new Logger(RegistrationService.name);

  constructor(
    private readonly db: PrismaService,
    private readonly throttle: AuthThrottleService,
    businessPii: PiiCryptoService,
    private readonly delivery: RegistrationDelivery,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {
    // Legacy intake-only deployments keep their existing ring until cutover.
    // Never pass the business keyring to the management process.
    if (!config.ENTERPRISE_INTAKE_KEYRING_JSON && !config.ENTERPRISE_INTAKE_KEY) {
      this.pii = businessPii;
      return;
    }
    this.pii = new PiiCryptoService({
      ...config, PII_KEYRING_JSON: config.ENTERPRISE_INTAKE_KEYRING_JSON,
      PII_ENCRYPTION_KEY: config.ENTERPRISE_INTAKE_KEY,
    });
    const keys = this.pii.requireKeyring().keys;
    if (businessPii.enabled && [...businessPii.requireKeyring().keys.values()].some(b =>
      [...keys.values()].some(k => k.equals(b)))) {
      throw new Error('Enterprise intake requires an independent keyring');
    }
  }

  policy() {
    return { inviteCodeRequired: Boolean(this.config.INVITE_CODE), verificationAvailable: this.delivery.isAvailable() };
  }

  async submit(body: unknown, ip: string) {
    const windowMs = this.config.REGISTER_RATE_LIMIT_WINDOW_SECONDS * 1000;
    await this.throttle.consume(this.throttle.keyFor('tenant-register:ip', ip), {
      limit: this.config.REGISTER_RATE_LIMIT_IP, windowMs,
    });
    const { requestId, inviteCode, email, content } = validate(() => {
      const input = intake.parse(body);
      const email = cleanEmail(input.email);
      return { requestId: input.requestId, inviteCode: input.inviteCode, email,
        content: JSON.stringify({
          email, companyName: cleanText('companyName', input.companyName, { max: 128, required: true }),
          region: cleanText('region', input.region, { max: 64 }),
          registrationNumber: cleanText('registrationNumber', input.registrationNumber, { max: 100 }),
        }),
      };
    });
    await this.throttle.consume(this.throttle.keyFor('tenant-register:email', normalizeEmailForThrottle(email)), {
      limit: this.config.REGISTER_RATE_LIMIT_EMAIL, windowMs,
    });
    if (this.config.INVITE_CODE) {
      const provided = Buffer.from(inviteCode ?? '', 'utf16le');
      const expected = Buffer.from(this.config.INVITE_CODE, 'utf16le');
      if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
        throw new BadRequestException({ error: { code: 'INVITE_CODE_INVALID', message: '内测资格码无效' } });
      }
    }
    // No tenant exists yet. Scope encryption to this submission and bind the
    // operation id as field purpose. A replay must match the entire normalized input.
    const reference = randomUUID();
    const field = 'enterprise-intake:' + requestId;
    const payload = this.pii.encryptSecret(reference, content, field).ciphertext;
    return this.db.$transaction(async tx => {
      await tx.$executeRaw`SELECT set_config('app.intake_request', ${requestId}, true)`;
      // Prisma createMany supplies status and timestamp defaults itself.
      // Only the database may set those fields on public submissions.
      const inserted = await tx.$executeRaw`
        INSERT INTO public.enterprise_application (reference, request_id, payload)
        VALUES (${reference}::uuid, ${requestId}::uuid, ${payload})
        ON CONFLICT (request_id) DO NOTHING`;
      const row = await tx.enterpriseApplication.findUniqueOrThrow({ where: { requestId } });
      if (inserted) await record(tx, row.reference, 'received');
      else if (this.pii.decryptSecret(row.reference, row.payload, field) !== content) throw conflict();
      return { code: 'APPLICATION_RECEIVED', reference: row.reference };
    });
  }

  private async checkAccess(ip: string, sending: boolean) {
    const action = sending ? 'code' : 'check';
    await this.throttle.consume(this.throttle.keyFor('intake-' + action + ':ip', ip),
      { limit: sending ? 60 : 90, windowMs: 900_000 });
    if (!this.delivery.isAvailable()) throw unavailable();
  }

  private async withApplication<T>(reference: string, fn: (tx: Tx) => Promise<T>) {
    return this.db.$transaction(async tx => {
      await tx.$executeRaw`SELECT set_config('app.intake_reference', ${reference}, true)`;
      return fn(tx);
    });
  }

  private digest(reference: string, email: string, action: Purpose, code: string) {
    return this.throttle.keyFor('intake-verification', [reference, email, action, code]);
  }

  async requestCode(body: unknown, ip: string) {
    await this.checkAccess(ip, true);
    const { reference, purpose: action, email } = validate(() => {
      const data = challenge.parse(body);
      return { ...data, email: cleanEmail(data.email) };
    });
    const policy = { limit: 10, windowMs: 900_000 };
    await this.throttle.consume(this.throttle.keyFor('intake-code:email', normalizeEmailForThrottle(email)), policy);
    await this.throttle.consume(this.throttle.keyFor('intake-code:ref', reference), policy);
    const code = randomInt(100_000_000).toString().padStart(8, '0');
    const codeHash = this.digest(reference, email, action, code);
    const matched = await this.withApplication(reference, async tx => {
      const row = await tx.enterpriseApplication.findUnique({ where: { reference } });
      if (!row) return false;
      const content = JSON.parse(this.pii.decryptSecret(reference, row.payload, 'enterprise-intake:' + row.requestId));
      if (content.email !== email) return false;
      // Use the same clock for issuance and consumption across all web instances.
      const updated = await tx.$executeRaw`
        UPDATE public.enterprise_application
        SET code_hash = ${codeHash}, code_expires_at = clock_timestamp() + interval '10 minutes'
        WHERE reference = ${reference}::uuid`;
      if (!updated) return false;
      await record(tx, reference, 'verification_requested');
      return true;
    });
    if (matched) {
      // Keep SMTP latency out of the public response, which does not disclose a match.
      setImmediate(() => {
        void this.deliver({ email, reference, purpose: action, code }, codeHash)
          .catch(() => this.logger.warn('Registration notification not confirmed'));
      });
    }
    return { code: 'VERIFICATION_REQUESTED' };
  }

  private async deliver(message: VerificationMail, codeHash: string) {
    try {
      await this.delivery.send(message);
    } catch {
      // A failed delivery must not invalidate a newer request.
      const { reference } = message;
      await this.withApplication(reference, async tx => {
        await tx.enterpriseApplication.updateMany({
          where: { reference, codeHash }, data: { codeHash: null, codeExpiresAt: null },
        });
        await record(tx, reference, 'verification_delivery_failed');
      });
    }
  }

  async verify(body: unknown, ip: string, action: Purpose) {
    await this.checkAccess(ip, false);
    const { reference, email, code, extra } = validate(() => {
      const additional = action === 'supplement' ? supplement.parse(body) : null;
      const data = additional ?? progress.parse(body);
      return { reference: data.reference, email: cleanEmail(data.email), code: data.code,
        extra: additional ? {
          requestId: additional.requestId, text: cleanText('text', additional.text, { required: true, max: 2000, multiline: true })!,
        } : null,
      };
    });
    await this.throttle.consume(this.throttle.keyFor('intake-check:ref', reference), { limit: 15, windowMs: 900_000 });
    const result = await this.withApplication(reference, async tx => {
      // Consume under a row lock, in the same transaction as any supplement.
      const hash = this.digest(reference, email, action, code);
      const used = await tx.$executeRaw`
        UPDATE public.enterprise_application SET code_hash = NULL, code_expires_at = NULL
        WHERE reference = ${reference}::uuid AND code_hash = ${hash} AND code_expires_at > clock_timestamp()`;
      if (!used) throw denied();
      const row = await tx.enterpriseApplication.findUniqueOrThrow({ where: { reference } });
      if (extra) {
        if (row.status === 'closed') return 'closed' as const;
        const { requestId, text } = extra;
        const key = { reference, requestId };
        const field = 'enterprise-supplement:' + requestId;
        const prior = await tx.enterpriseSupplement.findUnique({ where: { reference_requestId: key } });
        if (prior) {
          if (this.pii.decryptSecret(reference, prior.payload, field) !== text) return 'conflict' as const;
        } else {
          const payload = this.pii.encryptSecret(reference, text, field).ciphertext;
          await tx.$executeRaw`
            INSERT INTO public.enterprise_supplement (id, reference, request_id, payload)
            VALUES (${randomUUID()}::uuid, ${reference}::uuid, ${requestId}::uuid, ${payload})`;
          await record(tx, reference, 'supplemented');
        }
      } else {
        await record(tx, reference, 'progress_read');
      }
      // A supplement can invalidate a pending review in the same transaction.
      const current = extra ? await tx.enterpriseApplication.findUniqueOrThrow({where:{reference}}) : row;
      return { reference, status: current.status, submittedAt: current.submittedAt,
        ...(current.status === 'needs_info' && current.supplementPrompt ? {
          supplementPrompt: this.pii.decryptSecret(reference,current.supplementPrompt,'review-reason'),
        } : {}),
        supplementCount: await tx.enterpriseSupplement.count({ where: { reference } }) };
    });
    if (result === 'closed') throw new ConflictException({
      error: { code: 'APPLICATION_CLOSED', message: '该申请已结束，无法继续补件' },
    });
    if (result === 'conflict') throw conflict();
    return result;
  }
}
