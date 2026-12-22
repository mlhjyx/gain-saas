import { BadRequestException, Body, Controller, Get, HttpCode, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { AdminGuard, type AdminRequest } from './access.guard.js';
import { AdminSessionService } from './session.service.js';

const credentials = z.strictObject({
  email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
  password: z.string().min(1).max(1024),
  code: z.string().regex(/^\d{6}$/),
});

@Controller()
export class AdminAuthController {
  constructor(private readonly sessions: AdminSessionService) {}

  @Post('auth/login')
  @HttpCode(200)
  async login(@Body() body: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const input = credentials.safeParse(body);
    if (!input.success) throw new BadRequestException({ code: 'ADMIN_INVALID_INPUT' });
    const result = await this.sessions.login(input.data, req.ip ?? 'unknown');
    res.cookie(this.sessions.cookieName, result.token, { ...this.sessions.cookieOptions, maxAge: result.maxAge });
    return result.data;
  }

  @Get('session')
  @UseGuards(AdminGuard)
  session(@Req() req: AdminRequest) {
    return req.adminSession;
  }

  @Post('auth/logout')
  @HttpCode(200)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    res.clearCookie(this.sessions.cookieName, this.sessions.cookieOptions);
    await this.sessions.revoke(req.cookies?.[this.sessions.cookieName]);
    return { ok: true };
  }
}
