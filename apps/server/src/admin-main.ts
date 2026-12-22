import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AdminAppModule } from './admin/admin-app.module.js';
import { readAdminConfig } from './admin/admin-config.js';

async function bootstrap() {
  const config = readAdminConfig(process.env);
  const app = await NestFactory.create(AdminAppModule, { bodyParser: false });
  app.setGlobalPrefix('api/admin/v1');
  app.enableShutdownHooks();
  await app.listen(config.port, config.host);
  console.info('GainOS Admin listening on', await app.getUrl());
}

bootstrap().catch((error: unknown) => {
  const invalid = error instanceof Error && error.message.startsWith('ADMIN_PORT');
  console.error(invalid ? 'Invalid ADMIN_PORT' : 'Management API failed to start');
  process.exitCode = 1;
});
