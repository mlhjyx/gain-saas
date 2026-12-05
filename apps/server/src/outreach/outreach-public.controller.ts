import {
  Controller,
  Get,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { OutreachUnsubscribeService } from './outreach-unsubscribe.service.js';

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function page(body: string): string {
  return `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Abmelden / 退订</title><style>body{font-family:system-ui,sans-serif;max-width:520px;margin:48px auto;padding:0 20px;color:#222}button{background:#1f6feb;color:#fff;border:0;border-radius:8px;padding:10px 18px;font-size:15px;cursor:pointer}small{color:#666}</style></head><body>${body}</body></html>`;
}

/**
 * 公共退订端点（M2 步 11-4）。无登录态，凭一次性 token：
 * - GET 只展示确认页，不消费 token（邮件扫描器/预取不会误退订）；
 * - POST 消费 token（支持邮件客户端 List-Unsubscribe=One-Click）。
 * 租户退订与待同步原因一并登记。平台同步等待专用禁联权限。
 */
const PUBLIC_RATE_LIMIT_MAX = 60;
const PUBLIC_RATE_LIMIT_WINDOW_MS = 60_000;

@Controller('api/public/outreach')
export class OutreachPublicController {
  private readonly rateHits = new Map<string, { count: number; resetAt: number }>();

  constructor(private readonly unsubscribe: OutreachUnsubscribeService) {}

  private applyPublicHeaders(res: Response): void {
    res.setHeader?.('Cache-Control', 'no-store');
    res.setHeader?.('X-Frame-Options', 'DENY');
    res.setHeader?.('Referrer-Policy', 'no-referrer');
  }

  private rateLimited(req: Request): boolean {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    if (this.rateHits.size > 10_000) this.rateHits.clear();
    const entry = this.rateHits.get(ip);
    if (!entry || entry.resetAt <= now) {
      this.rateHits.set(ip, { count: 1, resetAt: now + PUBLIC_RATE_LIMIT_WINDOW_MS });
      return false;
    }
    entry.count += 1;
    return entry.count > PUBLIC_RATE_LIMIT_MAX;
  }

  @Get('unsubscribe')
  confirm(@Query('token') token: string | undefined, @Res() res: Response) {
    this.applyPublicHeaders(res);
    if (!token) {
      return res
        .status(400)
        .type('html')
        .send(page('<h1>链接无效</h1><p>缺少退订凭据。</p>'));
    }
    const safeToken = escapeHtml(token);
    return res.type('html').send(
      page(
        `<h1>Abmelden / 退订</h1><p>点击下方按钮，确认不再接收此类邮件。</p>` +
          `<form method="post" action="/api/public/outreach/unsubscribe">` +
          `<input type="hidden" name="token" value="${safeToken}">` +
          `<button type="submit">Abmelden / 确认退订</button></form>` +
          `<p><small>Mit dem Absenden werden Sie aus weiteren Kampagnen dieses Absenders entfernt.</small></p>`,
      ),
    );
  }

  @Post('unsubscribe')
  async consume(@Req() req: Request, @Res() res: Response) {
    this.applyPublicHeaders(res);
    if (this.rateLimited(req)) {
      return res.status(429).json({
        error: { code: 'RATE_LIMITED', message: '请求过于频繁，请稍后重试' },
      });
    }
    const queryToken = typeof req.query.token === 'string' ? req.query.token : undefined;
    const bodyToken =
      typeof (req.body as { token?: unknown } | undefined)?.token === 'string'
        ? ((req.body as { token: string }).token)
        : undefined;
    const token = queryToken ?? bodyToken;
    const result = await this.unsubscribe.consume(token);

    if (req.accepts(['json', 'html']) === 'html') {
      return res.type('html').send(
        page(
          `<h1>Abgemeldet / 已退订</h1><p>Sie erhalten von diesem Absender keine weiteren Kampagnen-E-Mails.</p>` +
            `<p><small>Falls Sie weiterhin E-Mails erhalten, antworten Sie bitte direkt auf die Nachricht.</small></p>`,
        ),
      );
    }
    return res.json({
      data: { unsubscribed: true, alreadyUsed: result.alreadyUsed },
    });
  }
}
