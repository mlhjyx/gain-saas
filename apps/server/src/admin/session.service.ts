import { hkdfSync, randomBytes } from 'node:crypto';
import { Inject, Injectable, UnauthorizedException, type OnModuleInit } from '@nestjs/common';
import * as argon2 from 'argon2';
import { jwtDecrypt, jwtVerify, SignJWT } from 'jose';
import { TOTP } from 'otpauth';
import { ScopedLoginThrottle, THROTTLE_POLICIES } from '../shared/auth-throttle.service.js';
import { AdminAccessService, type AdminActor } from './access.service.js';
import { ADMIN_CONFIG, type AdminConfig } from './admin-config.js';
import { AdminDatabase } from './admin-database.js';

const issuer = 'gain-saas:admin';
const type = 'gain-admin-session+jwt';
const ttl = 30 * 60;
const invalid = () => new UnauthorizedException({ code: 'ADMIN_BAD_CREDENTIALS' });

@Injectable()
export class AdminSessionService implements OnModuleInit {
  private readonly throttle: ScopedLoginThrottle;
  private dummyHash: string;
  readonly cookieName: string;
  readonly cookieOptions;

  constructor(
    @Inject(ADMIN_CONFIG) private readonly config: AdminConfig,
    private readonly db: AdminDatabase,
    private readonly access: AdminAccessService,
  ) {
    const secure = config.origin.startsWith('https:');
    this.cookieName = secure ? '__Host-gain_admin' : 'gain_admin_test';
    this.cookieOptions = { secure, path: '/', httpOnly: true, sameSite: 'strict' } as const;
    const key = Buffer.from(hkdfSync('sha256', config.signingKey, '', 'gain-admin:login-throttle', 32));
    this.throttle = new ScopedLoginThrottle(db, key, 'admin');
  }

  async onModuleInit() {
    this.dummyHash = await argon2.hash(randomBytes(32));
  }

  async login(input: {email: string; password: string; code: string}, ip: string) {
    const { email, password, code } = input;
    await this.throttle.consume(this.throttle.keyFor('admin-login-ip', ip), { limit: 60, windowMs: 60_000 });
    await this.throttle.consume(this.throttle.keyFor('admin-login', email), THROTTLE_POLICIES.opsLogin);

    const [account] = await this.db.$queryRaw<{
      ops_user_id: string; password_hash: string; operator_revision: string;
    }[]>`SELECT * FROM public.admin_login_account(${email})`;
    const valid = await argon2.verify(account?.password_hash ?? this.dummyHash, password).catch(() => false);
    if (!valid || !account) throw invalid();

    const opsUserId = account.ops_user_id;
    return this.db.$transaction(async tx => {
      // Serialize second-factor consumption. Only the counter is writable by the runtime role.
      const [identity] = await tx.$queryRaw<{factor_jwe: string; last_counter: bigint | null}[]>`
        SELECT factor_jwe, last_counter FROM public.admin_identity
        WHERE ops_user_id = ${opsUserId}::uuid AND revoked_at IS NULL FOR UPDATE`;
      if (!identity) throw invalid();
      const counter = await this.verifyFactor(opsUserId, identity.factor_jwe, identity.last_counter, code);
      const { version, operatorRevision, validUntil, user, workspaces, intakeRole, platformRole, platformActions } = await this.access.current(tx, opsUserId);
      // The operator record is now locked. Do not issue on an earlier password or email.
      if (operatorRevision !== account.operator_revision || user.email !== email) throw invalid();
      const now = Math.floor(Date.now() / 1000);
      const exp = Math.min(now + ttl, Math.floor(validUntil / 1000));
      if (exp <= now) throw invalid();
      await tx.adminIdentity.update({ where: { opsUserId }, data: { lastCounter: counter }, select: { opsUserId: true } });
      const expiresAt = new Date(exp * 1000);
      const { id } = await tx.adminSession.create({
        data: { opsUserId, expiresAt, authorizationVersion: version }, select: { id: true },
      });
      const token = await new SignJWT({ version, amr: ['pwd', 'otp'] })
        .setProtectedHeader({ alg: 'HS256', typ: type }).setIssuer(issuer).setAudience(this.config.origin)
        .setSubject(opsUserId).setJti(id).setIssuedAt(now).setExpirationTime(exp).sign(this.config.signingKey);
      return {
        token,
        maxAge: expiresAt.getTime() - Date.now(),
        data: {
          user,
          workspaces,
          ...(intakeRole ? { intakeRole } : {}),
          ...(platformRole ? { platformRole, platformActions } : {}),
          expiresAt: expiresAt.toISOString(),
        },
      };
    });
  }

  /** The management process never provisions, resets or exports an enrolled factor. */
  private async verifyFactor(opsUserId: string, encrypted: string, previous: bigint | null, code: string) {
    try {
      const { payload } = await jwtDecrypt(encrypted, this.config.factorKey, {
        issuer: 'gain-saas:admin-enrollment', audience: this.config.origin, subject: opsUserId,
        typ: 'gain-admin-factor+jwt', keyManagementAlgorithms: ['dir'], contentEncryptionAlgorithms: ['A256GCM'],
      });
      if (typeof payload.secret !== 'string' || !/^[A-Z2-7]{32}$/.test(payload.secret)) throw invalid();
      const otp = new TOTP({ secret: payload.secret, period: 30, digits: 6 });
      const timestamp = Date.now();
      const delta = otp.validate({ token: code, timestamp, window: 1, afterCounter: previous === null ? null : Number(previous) });
      if (delta === null) throw invalid();
      return BigInt(otp.counter({ timestamp }) + delta);
    } catch {
      throw invalid();
    }
  }

  async claims(token: unknown): Promise<AdminActor | null> {
    if (typeof token !== 'string' || !token) return null;
    try {
      const { payload } = await jwtVerify(token, this.config.signingKey, {
        issuer, audience: this.config.origin, typ: type, algorithms: ['HS256'], maxTokenAge: ttl,
        requiredClaims: ['sub', 'jti', 'exp', 'iat', 'version', 'amr'],
      });
      if (!payload.sub || !payload.jti || typeof payload.version !== 'string' ||
          !Array.isArray(payload.amr) || !payload.amr.includes('otp') || !payload.amr.includes('pwd')) return null;
      return { opsUserId: payload.sub, sessionId: payload.jti, authorizationVersion: payload.version };
    } catch {
      return null;
    }
  }

  async revoke(token: unknown) {
    const actor = await this.claims(token);
    if (!actor) return;
    await this.db.adminSession.updateMany({
      where: { id: actor.sessionId, opsUserId: actor.opsUserId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }
}
