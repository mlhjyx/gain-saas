import { BadRequestException, Body, Controller, Header, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { AdminGuard, type AdminRequest } from './access.guard.js';
import { AdminSearchService } from './search.service.js';

const search = z.strictObject({
  kind: z.enum(['all', 'workspace', 'company', 'user', 'task', 'request', 'case',
    'cost', 'source', 'database', 'backup']).default('all'),
  workspaceId: z.uuid().transform(id => id.toLowerCase()).optional(),
  q: z.string().max(254).regex(/^[^\p{Cc}\p{Cf}]*$/u).trim().toLowerCase().default(''),
  page: z.int().min(1).max(1000000).default(1),
  pageSize: z.int().min(1).max(50).default(20),
  batch: z.int().min(1).max(1000000).default(1),
});
export type SearchInput = z.infer<typeof search>;

@UseGuards(AdminGuard)
@Controller('search')
export class AdminSearchController {
  constructor(private readonly service: AdminSearchService) {}

  @Post()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  search(@Req() request: AdminRequest, @Body() body: unknown) {
    const parsed = search.safeParse(body);
    if (!parsed.success) throw new BadRequestException({ code: 'INVALID_SEARCH_INPUT' });
    return this.service.search(request.admin, parsed.data);
  }
}
