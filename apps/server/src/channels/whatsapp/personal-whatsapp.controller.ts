import { Body, Controller, Get, Header, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { AdminGuard } from '../../tenant/admin.guard.js';
import { TenantGuard } from '../../tenant/tenant.guard.js';
import { PersonalWhatsappService } from './personal-whatsapp.service.js';

@Controller('api/channels')
@UseGuards(TenantGuard)
export class PersonalWhatsappController {
  constructor(private readonly whatsapp: PersonalWhatsappService) {}

  @Post('whatsapp/accounts')
  @UseGuards(AdminGuard)
  @Header('Cache-Control', 'private, no-store')
  async create(@Req() req: Request, @Body() body: { displayName?: unknown } | undefined) {
    const displayName = typeof body?.displayName === 'string' ? body.displayName : undefined;
    return { data: await this.whatsapp.create(req.tenant!, displayName) };
  }

  @Post('accounts/:id/qr')
  @UseGuards(AdminGuard)
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @Header('Referrer-Policy', 'no-referrer')
  async requestQr(@Req() req: Request, @Param('id') id: string) {
    return { data: await this.whatsapp.requestQr(req.tenant!, id) };
  }

  @Get('accounts/:id/qr')
  @UseGuards(AdminGuard)
  @Header('Cache-Control', 'private, no-store')
  @Header('Referrer-Policy', 'no-referrer')
  async qr(@Req() req: Request, @Param('id') id: string) {
    return { data: await this.whatsapp.readQr(req.tenant!, id) };
  }

  @Get('accounts/:id/device')
  @UseGuards(AdminGuard)
  @Header('Cache-Control', 'private, no-store')
  async device(@Req() req: Request, @Param('id') id: string) {
    return { data: await this.whatsapp.deviceStatus(req.tenant!, id) };
  }

  @Post('accounts/:id/rescan')
  @UseGuards(AdminGuard)
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async rescan(@Req() req: Request, @Param('id') id: string) {
    return { data: await this.whatsapp.rescan(req.tenant!, id) };
  }

  @Post('accounts/:id/logout')
  @UseGuards(AdminGuard)
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async logout(@Req() req: Request, @Param('id') id: string) {
    return { data: await this.whatsapp.logout(req.tenant!, id) };
  }

  @Post('accounts/:id/disconnect')
  @UseGuards(AdminGuard)
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async disconnect(@Req() req: Request, @Param('id') id: string) {
    return { data: await this.whatsapp.disconnect(req.tenant!, id) };
  }
}
