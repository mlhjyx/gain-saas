import { Controller, Get, Header, ServiceUnavailableException } from '@nestjs/common';

@Controller()
export class AdminHealthController {
  // Liveness of the isolated management process only. No customer readiness claims.
  @Get('health/ready')
  @Header('Cache-Control', 'no-store')
  ready() {
    return { service: 'gain-admin', status: 'ready', business: 'disabled' };
  }

  @Get('session')
  @Header('Cache-Control', 'no-store')
  session(): never {
    // Until the dedicated admin identity is available, never accept another realm.
    throw new ServiceUnavailableException({ code: 'ADMIN_NOT_ENABLED' });
  }
}
