import { Inject, Injectable } from '@nestjs/common';
import { createPublicKey, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { exportJWK, importPKCS8 } from 'jose';
import { APP_CONFIG } from '../shared/config.module.js';
import type { AppConfig } from '../config/configuration.js';

/** 公钥 JWK：DOM 的 JsonWebKey 不含 kid/alg/use，这里显式声明。 */
type R4PublicJwk = JsonWebKey & { kid: string; alg: 'RS256'; use: 'sig' };

async function toPublicJwk(publicKey: KeyObject, kid: string): Promise<R4PublicJwk> {
  const { kty, n, e } = await exportJWK(publicKey);
  return { kty, n, e, kid, alg: 'RS256', use: 'sig' };
}

/** 独立于用户身份钥的 temporalRuntime 签发钥及 Temporal 验签公钥。 */
@Injectable()
export class R4Keyring {
  private runtimeKey?: { key: CryptoKey; jwk: R4PublicJwk };
  private operatorJwk?: R4PublicJwk;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  async init(): Promise<void> {
    let pem = this.config.R4_TEMPORAL_RUNTIME_PRIVATE_KEY;
    let kid = this.config.R4_TEMPORAL_RUNTIME_KEY_ID ?? 'temporalRuntime-2026';
    if (!pem) {
      // 生产必须显式配置；开发/测试允许进程内临时密钥，重启即换。
      if (this.config.NODE_ENV === 'production') return;
      const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
      kid = 'temporalRuntime-ephemeral';
    }

    this.runtimeKey = {
      key: await importPKCS8(pem, 'RS256', { extractable: false }),
      jwk: await toPublicJwk(createPublicKey(pem), kid),
    };

    // Temporal 运维令牌由 r4-pki 签发，验签公钥随 Temporal JWKS 发布。
    const operatorFile = this.config.R4_TEMPORAL_OPERATOR_PUBLIC_KEY_FILE;
    if (operatorFile) {
      const publicKey = createPublicKey(readFileSync(operatorFile));
      this.operatorJwk = await toPublicJwk(publicKey, this.config.R4_TEMPORAL_OPERATOR_KEY_ID);
    }
  }

  isAvailable(): boolean {
    return this.runtimeKey !== undefined;
  }

  publicJwks(): { keys: R4PublicJwk[] } {
    if (!this.runtimeKey) throw new Error('R4 密钥族不可用: temporalRuntime');
    const keys = [this.runtimeKey.jwk];
    if (this.operatorJwk) keys.push(this.operatorJwk);
    return { keys };
  }

  signingKey(): { key: CryptoKey; kid: string } {
    if (!this.runtimeKey?.jwk.kid) throw new Error('R4 密钥族不可用: temporalRuntime');
    const { key, jwk } = this.runtimeKey;
    return { key, kid: jwk.kid };
  }
}
