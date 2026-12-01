import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import { APP_CONFIG } from '../shared/config.module.js';
import type { AppConfig } from '../config/configuration.js';
import { R4Keyring } from './r4-keyring.service.js';

/**
 * 客户 Temporal 机器 token 签发。
 *
 * 线格式逐字取自引擎的校验器 `apps/api/src/platform-authority/machine-token-verifier.ts`：
 *  - 外层信封恰好 8 个键，schemaVersion = platform-machine-token/v1
 *  - JWT header 恰好 alg/kid/typ，typ 固定为 temporal-runtime+jwt
 *  - 客户 Temporal 的 permissions 必须与 profile 对应，且顺序一致
 *  - exp - iat 必须恰好 300 秒；jti 必须是 UUID
 * 任何一处偏离都会被引擎判 MachineTokenDeniedError，所以这里不做「宽松处理」。
 */

export const MACHINE_TOKEN_SCHEMA_VERSION = 'platform-machine-token/v1';
export const MACHINE_TOKEN_TTL_SECONDS = 300;

const TEMPORAL_PERMISSIONS = {
  'temporal-customer-worker': ['default:worker'],
  'temporal-customer-client': ['default:read', 'default:write'],
} as const;

export type MachineTokenProfile = keyof typeof TEMPORAL_PERMISSIONS;

export interface MachineTokenRequest {
  profile: MachineTokenProfile;
  nonce: string;
  subject: string;
  configurationRevision: string;
}

export interface MachineTokenEnvelope {
  schemaVersion: string;
  profile: MachineTokenProfile;
  nonce: string;
  subject: string;
  issuedAt: number;
  expiresAt: number;
  configurationRevision: string;
  token: string;
}

@Injectable()
export class MachineTokenService {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly keyring: R4Keyring,
  ) {}

  async issue(request: MachineTokenRequest, now = Date.now()): Promise<MachineTokenEnvelope> {
    if (!/^[0-9a-f]{32}$/.test(request.nonce)) throw new Error('nonce 必须是 32 位小写 hex');
    if (!/^[0-9a-f]{64}$/.test(request.configurationRevision))
      throw new Error('configurationRevision 必须是 64 位小写 hex');
    if (!Object.hasOwn(TEMPORAL_PERMISSIONS, request.profile))
      throw new Error(`未知 profile: ${request.profile}`);

    const iat = Math.floor(now / 1000);
    const exp = iat + MACHINE_TOKEN_TTL_SECONDS;
    const { key, kid } = this.keyring.signingKey();
    const claims = {
      profile: request.profile,
      permissions: [...TEMPORAL_PERMISSIONS[request.profile]],
    };

    const token = await new SignJWT(claims)
      .setProtectedHeader({
        alg: 'RS256',
        kid,
        typ: 'temporal-runtime+jwt',
      })
      .setIssuer(this.config.R4_MACHINE_TOKEN_ISSUER)
      .setAudience(this.config.R4_MACHINE_TOKEN_TEMPORAL_AUDIENCE)
      .setSubject(request.subject)
      .setJti(randomUUID())
      .setIssuedAt(iat)
      .setNotBefore(iat)
      .setExpirationTime(exp)
      .sign(key);

    return {
      schemaVersion: MACHINE_TOKEN_SCHEMA_VERSION,
      profile: request.profile,
      nonce: request.nonce,
      subject: request.subject,
      issuedAt: iat,
      expiresAt: exp,
      configurationRevision: request.configurationRevision,
      token,
    };
  }
}
