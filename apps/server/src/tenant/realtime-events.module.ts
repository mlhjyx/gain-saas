import { Module } from '@nestjs/common';
import { ConfigModule } from '../shared/config.module.js';
import { RealtimeEventsService } from './realtime-events.service.js';

/**
 * 叶子级实时事件中枢模块（Wave 3 I4）：
 * 被 TenantModule / ServiceModule / BffModule 直接导入，零循环依赖。
 */
@Module({
  imports: [ConfigModule],
  providers: [RealtimeEventsService],
  exports: [RealtimeEventsService],
})
export class RealtimeEventsModule {}
