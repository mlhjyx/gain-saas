import { Controller, Get, Header, Param, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { rejectTask, runQuery, taskId, taskQuery } from './employee-task-access.js';
import { EmployeeTasksService } from './employee-tasks.service.js';
import { TenantGuard } from './tenant.guard.js';

const noCache = () => Header('Cache-Control', 'private, no-store');

function invalid(): never {
  return rejectTask('VALIDATION_ERROR');
}

// Read the wire format before any query parser can collapse duplicate keys
// or discard nested fields. A detail resource has no query parameters.
export function employeeTaskParams(req: Request, list = false) {
  const raw = req.originalUrl;
  if (
    req.method !== 'GET' ||
    req.headers['transfer-encoding'] !== undefined ||
    (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0') ||
    req.body !== undefined ||
    raw.includes('#')
  )
    invalid();
  const split = raw.indexOf('?');
  if (split < 0) return {};
  if (!list) invalid();
  const args = raw.slice(split + 1);
  try {
    decodeURIComponent(args);
  } catch {
    invalid();
  }
  const params = new URLSearchParams(args);
  const keys = new Set(params.keys());
  if (
    args.startsWith('?') ||
    args.split('&').length !== params.size ||
    keys.size !== params.size ||
    keys.has('__proto__')
  )
    invalid();
  return Object.fromEntries(params);
}

function objectId(raw: string) {
  const id = taskId.safeParse(raw);
  return id.success ? id.data : invalid();
}

@Controller('api/employees/tasks')
@UseGuards(TenantGuard)
export class EmployeeTasksController {
  constructor(private readonly service: EmployeeTasksService) {}

  @Get()
  @noCache()
  list(@Req() req: Request) {
    const query = taskQuery.safeParse(employeeTaskParams(req, true));
    if (!query.success) invalid();
    return this.service.list(req.tenant!, query.data);
  }

  @Get(':taskId')
  @noCache()
  detail(@Req() req: Request, @Param('taskId') id: string) {
    employeeTaskParams(req);
    return this.service.get(req.tenant!, objectId(id));
  }

  @Get(':taskId/runs')
  @noCache()
  runs(@Req() req: Request, @Param('taskId') id: string) {
    const query = runQuery.safeParse(employeeTaskParams(req, true));
    if (!query.success) invalid();
    return this.service.runs(req.tenant!, objectId(id), query.data);
  }

  @Get(':taskId/runs/:taskRunId')
  @noCache()
  run(@Req() req: Request, @Param('taskId') id: string, @Param('taskRunId') runId: string) {
    employeeTaskParams(req);
    return this.service.run(req.tenant!, objectId(id), objectId(runId));
  }
}
