import { BadRequestException, Body, Controller, Header, HttpCode, Post, Req, ServiceUnavailableException } from '@nestjs/common';
import type { Request } from 'express';
import { CapabilityIssuer } from './capability-issuer.service.js';
import { DeploymentBindingService, DeploymentBindingUnavailable } from './deployment-binding.service.js';
import { assertInternalTls } from './internal-tls-only.js';

@Controller('api/internal/v1/platform-automation')
export class CapabilityController {
  constructor(
    private readonly bindings: DeploymentBindingService,
    private readonly issuer: CapabilityIssuer,
  ) {}

  @Post('capabilities')
  @HttpCode(200)
  @Header('content-type', 'application/jose')
  async issue(@Body() body: { nonce?: unknown }, @Req() req: Request): Promise<string> {
    assertInternalTls(req);
    if (typeof body?.nonce !== 'string' || !/^[0-9a-f]{32}$/.test(body.nonce)) {
      throw new BadRequestException({
        error: { code: 'CAPABILITY_REQUEST_INVALID', message: '需要 { nonce }（32 位小写 hex）' },
      });
    }
    const now = Date.now();
    try {
      return await this.issuer.issue(body.nonce, this.bindings.read(now), now);
    } catch (error) {
      if (error instanceof DeploymentBindingUnavailable) {
        throw new ServiceUnavailableException({
          error: { code: 'PLATFORM_CAPABILITY_UNAVAILABLE', message: error.message },
        });
      }
      throw error;
    }
  }
}
