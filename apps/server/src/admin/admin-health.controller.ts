import { Controller, Get, Header, Optional, ServiceUnavailableException } from '@nestjs/common';
import { AdminDatabase } from './admin-database.js';

@Controller()
export class AdminHealthController {
  constructor(@Optional() private readonly db?: AdminDatabase) {}

  @Get('health/ready')
  @Header('Cache-Control', 'no-store')
  async ready() {
    if (!this.db) return { service: 'gain-admin', status: 'ready', business: 'disabled' };
    try {
      await this.db.verify();
      return { service: 'gain-admin', status: 'ready', business: 'enabled' };
    } catch {
      throw new ServiceUnavailableException({ code: 'ADMIN_NOT_READY' });
    }
  }
}

@Controller()
export class DisabledAdminController {
  @Get('session')
  @Header('Cache-Control', 'no-store')
  session(): never {
    throw new ServiceUnavailableException({ code: 'ADMIN_NOT_ENABLED' });
  }
}
