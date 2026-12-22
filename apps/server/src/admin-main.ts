import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import cookieParser from 'cookie-parser';
import { json, type Request, type Response, type NextFunction } from 'express';
import { AdminAppModule } from './admin/admin-app.module.js';
import { readAdminConfig } from './admin/admin-config.js';

async function bootstrap() {
  const config = readAdminConfig(process.env);
  const app = await NestFactory.create(AdminAppModule.register(config.auth), {
    bodyParser: false, abortOnError: false, logger: false,
  });
  app.setGlobalPrefix('api/admin/v1');
  if (config.auth) {
    const { origin } = config.auth;
    const { host } = new URL(origin);
    app.use((req: Request, res: Response, next: NextFunction) => {
      res.setHeader('Cache-Control', 'no-store');
      if (req.path === '/api/admin/v1/health/ready' && req.method === 'GET') return next();
      const read = req.method === 'GET' || req.method === 'HEAD';
      const source = req.get('origin');
      const site = req.get('sec-fetch-site');
      // The loopback TLS terminator must preserve Host. Never trust client-supplied forwarded hosts.
      if (req.get('host') !== host || (site && site !== 'same-origin') ||
          (source !== origin && !(read && source === undefined && site === 'same-origin'))) {
        return res.status(403).json({ code: 'ADMIN_ORIGIN_DENIED' });
      }
      return next();
    });
    app.use(cookieParser());
    app.use(json({ limit: '16kb', inflate: false }));
  }
  app.enableShutdownHooks();
  await app.listen(config.port, config.host);
  console.info('GainOS Admin listening on', await app.getUrl());
}

bootstrap().catch((error: unknown) => {
  const invalid = error instanceof Error && error.message.startsWith('ADMIN_PORT');
  console.error(invalid ? 'Invalid ADMIN_PORT' : 'Management API failed to start');
  process.exitCode = 1;
});
