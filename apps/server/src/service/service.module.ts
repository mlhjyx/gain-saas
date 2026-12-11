import { Controller, Get, Module } from '@nestjs/common';
import { FollowupServicePrincipals } from '../followup/service-principals.service.js';
import { FollowupMailLinksService } from '../followup/mail-links.service.js';
import { PiiCryptoModule } from '../shared/pii-crypto.module.js';
import { ConfigModule } from '../shared/config.module.js';
import { PrismaService } from '../shared/prisma.service.js';
import { EngineTokenSigner } from './engine-token.signer.js';
import { EventConsumerService } from './event-consumer.service.js';
import { RealtimeEventsModule } from '../tenant/realtime-events.module.js';

/**
 * 服务域(SD4/SD5):JWKS 签发 + 事件消费。
 * EngineTokenSigner:BFF 现铸引擎身份 JWT(≤60s TTL),JWKS 端点暴露公钥;
 * EventConsumer:按 workspace_registry 逐 workspace 拉取→幂等入库→派生→ACK。
 */

@Controller('.well-known')
export class JwksController {
  constructor(private readonly signer: EngineTokenSigner) {}

  @Get('jwks.json')
  async jwks() {
    return this.signer.publicJwks();
  }
}

export function rolesForMembership(role: string): 'saas-admin' | 'saas-member' {
  return role === 'admin' ? 'saas-admin' : 'saas-member';
}

@Module({
  imports: [ConfigModule, PiiCryptoModule, RealtimeEventsModule],
  controllers: [JwksController],
  providers: [EngineTokenSigner, EventConsumerService, PrismaService, FollowupMailLinksService, FollowupServicePrincipals],
  exports: [EngineTokenSigner, EventConsumerService, PrismaService, FollowupMailLinksService, FollowupServicePrincipals],
})
export class ServiceModule {}
