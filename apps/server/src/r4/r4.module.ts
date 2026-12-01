import { Module, OnModuleInit } from '@nestjs/common';
import { ConfigModule } from '../shared/config.module.js';
import { PrismaService } from '../shared/prisma.service.js';
import { CapabilityIssuer } from './capability-issuer.service.js';
import { CapabilityController } from './capability.controller.js';
import { DeploymentBindingService } from './deployment-binding.service.js';
import { MachineTokenController } from './machine-token.controller.js';
import { MachineTokenService } from './machine-token.service.js';
import { R4JwksController } from './r4-jwks.controller.js';
import { R4Keyring } from './r4-keyring.service.js';
import { R4LeaseService } from './r4-lease.service.js';

@Module({
  imports: [ConfigModule],
  controllers: [R4JwksController, MachineTokenController, CapabilityController],
  providers: [R4Keyring, MachineTokenService, CapabilityIssuer, DeploymentBindingService, PrismaService, R4LeaseService],
  exports: [R4LeaseService],
})
export class R4Module implements OnModuleInit {
  constructor(private readonly keyring: R4Keyring) {}

  async onModuleInit(): Promise<void> {
    await this.keyring.init();
  }
}
