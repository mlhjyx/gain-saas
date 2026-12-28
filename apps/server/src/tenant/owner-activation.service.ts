import {
  BadRequestException, ForbiddenException, Injectable, Logger, ServiceUnavailableException,
} from '@nestjs/common';
import * as argon2 from 'argon2';
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AuthThrottleService } from '../shared/auth-throttle.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import { normalizeEmailForThrottle, validatePassword } from './auth.helpers.js';
import { IdentityMailService } from './identity-mail.service.js';

const email = z.string().trim().toLowerCase().max(254).pipe(z.email());
const request = z.strictObject({ email });
const verify = z.strictObject({ email, code: z.string().regex(/^\d{8}$/) });
const complete = z.strictObject({
  email, ticket: z.string().regex(/^[A-Za-z0-9_-]{43}$/), password: z.string().refine(value => !!validatePassword(value)),
});
const denied = () => new ForbiddenException({ error: { code: 'VERIFICATION_FAILED' } });
const unavailable = () => new ServiceUnavailableException({ error: { code: 'VERIFICATION_UNAVAILABLE' } });
type Step = 'request' | 'delivered' | 'delivery_failed' | 'verify' | 'check' | 'complete';

@Injectable()
abstract class ActivationDelivery {
  protected abstract readonly kind: 'owner-activation' | 'employee-activation';

  constructor(private readonly mail?: IdentityMailService) {}

  isAvailable(): boolean { return this.mail?.isAvailable() === true; }

  async send(message: { email: string; code: string }): Promise<void> {
    if (!this.mail) throw unavailable();
    await this.mail.send({ ...message, kind: this.kind });
  }
}

@Injectable()
export class OwnerActivationDelivery extends ActivationDelivery {
  protected readonly kind = 'owner-activation';
}

@Injectable()
export class EmployeeActivationDelivery extends ActivationDelivery {
  protected readonly kind = 'employee-activation';
}

// Only the two server-side providers can select a purpose. Never accept a
// workspace, account, role or activation kind in the public request body.
abstract class ActivationService {
  private readonly logger = new Logger(ActivationService.name);

  constructor(
    private readonly db: PrismaService,
    private readonly throttle: AuthThrottleService,
    private readonly delivery: ActivationDelivery,
    private readonly purpose: 'owner-activation' | 'employee-activation',
  ) {}

  policy() {
    return { verificationAvailable: this.delivery.isAvailable() };
  }

  private async input<T extends { email: string }>(
    action: 'code' | 'verify' | 'complete', schema: z.ZodType<T>, body: unknown, ip: string,
  ): Promise<T> {
    const prefix = this.purpose + '-' + action;
    const windowMs = 15 * 60 * 1000;
    await this.throttle.consume(this.throttle.keyFor(prefix + ':ip', ip),
      { limit: action === 'verify' ? 90 : 60, windowMs });
    if (!this.delivery.isAvailable()) throw unavailable();
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new BadRequestException({ error: { code: 'VALIDATION_ERROR' } });
    await this.throttle.consume(this.throttle.keyFor(prefix + ':email', normalizeEmailForThrottle(parsed.data.email)),
      { limit: action === 'verify' ? 15 : 10, windowMs });
    return parsed.data;
  }

  private async step(address: string, action: Step, proof: string | null = null,
    replacement: string | null = null, attempt: string | null = null) {
    const [row] = this.purpose === 'employee-activation'
      ? await this.db.$queryRaw<{ok: boolean}[]>`
        SELECT public.app_employee_activation_step(${address},${action},${proof},${replacement},${attempt}::uuid) AS ok`
      : await this.db.$queryRaw<{ok: boolean}[]>`
      SELECT public.app_owner_activation_step(${address},${action},${proof},${replacement},${attempt}::uuid) AS ok`;
    return row?.ok === true;
  }

  async requestCode(body: unknown, ip: string) {
    const { email } = await this.input('code',request,body,ip);
    const attempt = randomUUID();
    if (await this.step(email,'request',null,null,attempt)) {
      // Never wait for provider latency in this public response. An interrupted
      // or failed send leaves no usable code. Explicit resend replaces the attempt.
      setImmediate(() => {
        void this.deliver(email,attempt).catch(() => this.logger.warn(this.purpose + ' notification not confirmed'));
      });
    }
    return { code: 'VERIFICATION_REQUESTED' };
  }

  private async deliver(email: string, attempt: string) {
    const code = randomInt(100_000_000).toString().padStart(8,'0');
    try {
      await this.delivery.send({email,code});
    } catch {
      await this.step(email,'delivery_failed',null,null,attempt);
      return;
    }
    const digest = this.throttle.keyFor(this.purpose + ':code',[email,code]);
    await this.step(email,'delivered',null,digest,attempt);
  }

  async verify(body: unknown, ip: string) {
    const {email,code} = await this.input('verify',verify,body,ip);
    const ticket = randomBytes(32).toString('base64url');
    const ok = await this.step(email,'verify',
      this.throttle.keyFor(this.purpose + ':code',[email,code]),
      this.throttle.keyFor(this.purpose + ':ticket',[email,ticket]));
    if (!ok) throw denied();
    return { ticket };
  }

  async complete(body: unknown, ip: string) {
    const {email,ticket,password} = await this.input('complete',complete,body,ip);
    const digest = this.throttle.keyFor(this.purpose + ':ticket',[email,ticket]);
    // Avoid password hashing for invalid requests and holding any DB locks
    // across Argon2. The second check and single-use consumption are atomic.
    if (!await this.step(email,'check',digest)) throw denied();
    const hash = await argon2.hash(password,{type:argon2.argon2id});
    if (!await this.step(email,'complete',digest,hash)) throw denied();
    return { code: this.purpose === 'employee-activation' ? 'EMPLOYEE_ACTIVATED' : 'OWNER_ACTIVATED' };
  }
}

@Injectable()
export class OwnerActivationService extends ActivationService {
  constructor(db: PrismaService, throttle: AuthThrottleService, delivery: OwnerActivationDelivery) {
    super(db, throttle, delivery, 'owner-activation');
  }
}

@Injectable()
export class EmployeeActivationService extends ActivationService {
  constructor(db: PrismaService, throttle: AuthThrottleService, delivery: EmployeeActivationDelivery) {
    super(db, throttle, delivery, 'employee-activation');
  }
}
