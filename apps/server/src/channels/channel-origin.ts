import { ForbiddenException } from '@nestjs/common';
import type { Request } from 'express';

export function requireChannelSameOrigin(req: Request, action = '渠道操作'): void {
  const site = req.get('sec-fetch-site');
  const origin = req.get('origin');
  // The browser's same-origin signal also works through the existing frontend dev proxy.
  if (site === 'cross-site' || site === 'same-site' || origin === 'null'
    || (origin && site !== 'same-origin' && origin !== req.protocol + '://' + req.get('host'))) {
    throw new ForbiddenException({ error: { code: 'CHANNEL_ORIGIN_FORBIDDEN', message: action + '仅接受 GainOS 同源请求' } });
  }
}
