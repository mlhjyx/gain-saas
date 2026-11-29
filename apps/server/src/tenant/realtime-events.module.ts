import { Module } from '@nestjs/common';
import { ConfigModule } from '../shared/config.module.js';
import { PrismaService } from '../shared/prisma.service.js';
import { RealtimeEventsService } from './realtime-events.service.js';

/**
 * 叶子级实时事件中枢模块（Wave 3 I4）：
 * 被 TenantModule / ServiceModule / BffModule 直接导入，零循环依赖。
 * 注入 PrismaService 用于双进程部署（gain-saas-web + gain-saas-worker）下的懒启动跨进程 DB 增量桥接。
 */
@Module({
  imports: [ConfigModule],
  providers: [PrismaService, RealtimeEventsService],
  exports: [RealtimeEventsService],
})
export class RealtimeEventsModule {}
