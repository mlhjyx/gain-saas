import { Inject, Injectable } from '@nestjs/common';
import { SignJWT } from 'jose';
import { APP_CONFIG } from '../shared/config.module.js';
import type { AppConfig } from '../config/configuration.js';
import type { DeploymentBinding } from './deployment-binding.service.js';
import { R4Keyring } from './r4-keyring.service.js';

@Injectable()
export class CapabilityIssuer {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly keyring: R4Keyring,
  ) {}

  issue(nonce: string, binding: DeploymentBinding, now: number): Promise<string> {
    const iat = Math.floor(now / 1000);
    const exp = Math.min(iat + this.config.R4_CAPABILITY_TTL_SECONDS, Math.floor(binding.validUntil / 1000));
    const { key, kid } = this.keyring.signingKey('capability');
    return new SignJWT({
      nonce,
      backendSha: binding.backendSha,
      growthosSha: binding.growthosSha ?? binding.backendSha,
      policyDigest: binding.policyDigest ?? `sha256:${'0'.repeat(64)}`,
      namespace: this.config.R4_CAPABILITY_NAMESPACE,
      // 平台自动化退役。探针用签名和 nonce 核对当前部署绑定。
      rows: [],
    })
      .setProtectedHeader({ alg: 'RS256', kid, typ: 'platform-capability+jwt' })
      .setIssuer(this.config.R4_CAPABILITY_ISSUER)
      .setAudience(this.config.R4_CAPABILITY_AUDIENCE)
      .setIssuedAt(iat)
      .setExpirationTime(exp)
      .sign(key);
  }
}
