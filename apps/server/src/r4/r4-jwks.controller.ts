import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { R4Keyring } from './r4-keyring.service.js';

/**
 * 发布 Temporal 机器令牌的验签公钥。生产缺少签发配置时返回 503。
 */
@Controller('.well-known')
export class R4JwksController {
  constructor(private readonly keyring: R4Keyring) {}

  @Get('temporal-runtime-jwks.json')
  temporalRuntime(): { keys: JsonWebKey[] } {
    if (!this.keyring.isAvailable()) {
      throw new ServiceUnavailableException({
        error: { code: 'R4_JWKS_UNAVAILABLE', message: 'R4 密钥族未配置: temporalRuntime' },
      });
    }
    return this.keyring.publicJwks();
  }
}
