import { AdminOperationsService } from './operations.service.js';
import { AdminAcquisitionService } from './acquisition.service.js';
import { BadRequestException, Controller, Get, Header, Param, ParseUUIDPipe, Query, Req, UseGuards } from '@nestjs/common';
import { AdminGuard, type AdminRequest } from './access.guard.js';
import { AdminEvidenceService } from './evidence.service.js';
import { z } from 'zod';

function searchTerm(q: unknown) {
  if (q === undefined) return '';
  if (typeof q !== 'string' || q.length > 128 || /[\p{Cc}\p{Cf}]/u.test(q)) throw new BadRequestException();
  return q.trim();
}

const auditId = z.uuid();
function exactAuditId(input: unknown) {
  const id = searchTerm(input).toLowerCase();
  if (id && !auditId.safeParse(id).success) throw new BadRequestException();
  return id;
}

const evidenceScopes = new Set(['all', 'ops', 'sources', 'storage', 'cost']);
type EvidenceScope = 'all' | 'ops' | 'sources' | 'storage' | 'cost';

function parseEvidenceScope(scope: unknown): EvidenceScope {
  if (scope === undefined || scope === '') return 'all';
  if (typeof scope !== 'string' || !evidenceScopes.has(scope)) throw new BadRequestException();
  return scope as EvidenceScope;
}

@UseGuards(AdminGuard)
@Controller('support/:workspaceId')
export class AdminEvidenceController {
  constructor(private readonly evidence: AdminEvidenceService, private readonly acquisition: AdminAcquisitionService,
    private readonly operations: AdminOperationsService) {}

  @Get('cost-report')
  @Header('Cache-Control', 'no-store')
  costs(@Req() req: AdminRequest, @Param('workspaceId', ParseUUIDPipe) workspace: string, @Query() query: unknown) {
    return this.evidence.costReport(req.admin, workspace.toLowerCase(), query);
  }

  @Get('quality')
  @Header('Cache-Control', 'no-store')
  quality(@Req() req: AdminRequest, @Param('workspaceId', ParseUUIDPipe) workspace: string, @Query() query: unknown) {
    return this.operations.quality(req.admin, workspace.toLowerCase(), query);
  }

  @Get('acquisition')
  @Header('Cache-Control', 'no-store')
  diagnose(@Req() req: AdminRequest, @Param('workspaceId', ParseUUIDPipe) workspace: string, @Query('q') q?: string) {
    return this.acquisition.query(req.admin, workspace.toLowerCase(), searchTerm(q).toLowerCase());
  }

  @Get('evidence')
  @Header('Cache-Control', 'no-store')
  read(
    @Req() req: AdminRequest,
    @Param('workspaceId', ParseUUIDPipe) workspace: string,
    @Query('q') q?: string,
    @Query('scope') scope?: string,
  ) {
    return this.evidence.query(req.admin, workspace.toLowerCase(), searchTerm(q), parseEvidenceScope(scope));
  }

  @Get('audit')
  @Header('Cache-Control', 'no-store')
  audit(
    @Req() req: AdminRequest,
    @Param('workspaceId', ParseUUIDPipe) workspace: string,
    @Query('q') q?: string,
    @Query('actorId') actorId?: string,
    @Query('originalId') originalId?: string,
    @Query('cursor') cursor?: string,
  ) {
    return this.evidence.audit(req.admin, workspace.toLowerCase(), searchTerm(q), {
      actorId: exactAuditId(actorId),
      originalId: exactAuditId(originalId),
      cursor: searchTerm(cursor),
    });
  }
}
