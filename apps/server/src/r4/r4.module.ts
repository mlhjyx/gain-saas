import { Module, OnModuleInit } from '@nestjs/common';
import { ConfigModule } from '../shared/config.module.js';
import { MachineTokenController } from './machine-token.controller.js';
import { MachineTokenService } from './machine-token.service.js';
import { R4JwksController } from './r4-jwks.controller.js';
import { R4Keyring } from './r4-keyring.service.js';

@Module({
  imports: [ConfigModule],
  controllers: [R4JwksController, MachineTokenController],
  providers: [R4Keyring, MachineTokenService],
})
export class R4Module implements OnModuleInit {
  constructor(private readonly keyring: R4Keyring) {}

  async onModuleInit(): Promise<void> {
    await this.keyring.init();
  }
}
