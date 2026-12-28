import { Module } from '@nestjs/common';
import { CooperationModule } from '../cooperation/cooperation.module.js';
import { ConfigModule } from '../shared/config.module.js';
import { AdminBridgeCooperationController } from './admin-bridge-cooperation.controller.js';
import { AdminBridgeGuard } from './admin-bridge.guard.js';

@Module({
  imports: [ConfigModule, CooperationModule],
  controllers: [AdminBridgeCooperationController],
  providers: [AdminBridgeGuard],
})
export class AdminBridgeModule {}
