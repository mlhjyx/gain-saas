import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import cookieParser from 'cookie-parser';
import { json, type Request, type Response, type NextFunction } from 'express';
import { AdminAppModule } from './admin/admin-app.module.js';
import { readAdminConfig } from './admin/admin-config.js';
import { recoveryAdminAllows, requireRecoveryStartup } from './shared/recovery-hold.js';

const adminPrefix = 'api/admin/v1';

function isAdminReadyRequest(req: Request): boolean {
  return req.method === 'GET' && req.path === `/${adminPrefix}/health/ready`;
}

async function bootstrap() {
  requireRecoveryStartup();
  const config = readAdminConfig(process.env);
  const app = await NestFactory.create(AdminAppModule.register(config.auth), {
    bodyParser: false, abortOnError: false, logger: false,
  });
  app.setGlobalPrefix(adminPrefix);
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (recoveryAdminAllows(req.method, req.path)) return next();
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Retry-After', '60');
    return res.status(503).json({ error: { code: 'RECOVERY_HOLD', message: '恢复核对中，请稍后重试' } });
  });
  if (config.auth) {
    const { origin } = config.auth;
    const { host } = new URL(origin);
    app.use((req: Request, res: Response, next: NextFunction) => {
      res.setHeader('Cache-Control', 'no-store');
      if (isAdminReadyRequest(req)) return next();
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
    // A batch review may carry 200 record IDs and 200 corresponding content hashes.
    app.use('/' + adminPrefix + '/ops/resources/channels', json({ limit: '128kb', inflate: false }));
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
