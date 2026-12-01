import { Inject, Injectable } from '@nestjs/common';
import { createPublicKey } from 'node:crypto';
import { exportJWK, importPKCS8 } from 'jose';
import { APP_CONFIG } from '../shared/config.module.js';
import type { AppConfig } from '../config/configuration.js';

/** 发布 R4 平台 Grant 与撤销所使用的独立公钥。 */
@Injectable()
export class EngineBudgetGrantSigner {
  private jwk?: JsonWebKey;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  get hasPublicJwks(): boolean {
    return Boolean(this.jwk);
  }

  async init(): Promise<void> {
    const privateKeyPem = this.config.ENGINE_BUDGET_GRANT_PRIVATE_KEY;
    const keyId = this.config.ENGINE_BUDGET_GRANT_KEY_ID;
    const issuer = this.config.ENGINE_BUDGET_GRANT_ISSUER;
    if (!privateKeyPem || !keyId || !issuer) return;
    await importPKCS8(privateKeyPem, 'RS256');
    // 只发布公钥参数;引擎的 loadExecutionBudgetJwks 会拒绝带私钥字段的 JWKS。
    const publicKey = createPublicKey(privateKeyPem);
    const jwk = await exportJWK(publicKey);
    jwk.kid = keyId;
    jwk.alg = 'RS256';
    jwk.use = 'sig';
    this.jwk = jwk;
  }

  /** `/.well-known/execution-budget-jwks.json` 的输出(只含公钥)。 */
  get publicJwks(): { keys: JsonWebKey[] } {
    if (!this.jwk) throw new Error('预算签名钥未初始化');
    return { keys: [this.jwk] };
  }
}
