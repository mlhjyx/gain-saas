import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import {
  BadGatewayException, BadRequestException, ConflictException, HttpException,
  Injectable, NotFoundException, ServiceUnavailableException,
} from '@nestjs/common';
import { OpsService } from '../ops/ops.service.js';
import { OpsChannelsService } from '../ops/ops-channels.service.js';
import { DispatchReviewService } from '../ops/dispatch-review.service.js';
import { sanitizeSensitiveFields } from '../ops/ops-sensitive-fields.js';
import { ChannelOpsDiagnosticsService } from '../channels/runtime/channel-ops-diagnostics.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import type { VerifiedBridgeClaims } from '../shared/admin-bridge-protocol.js';
import {
  expectedConfirmation, type ChannelReview, type DispatchReviewCommand,
  type PlatformRead, type PlatformWrite, type WorkspaceRead,
} from '../shared/admin-resources.js';

type Row = Record<string, unknown>;
const channelReceipt = z.object({ id: z.uuid(), name: z.string().min(1),
  status: z.enum(['ENABLED','DISABLED','AUTO_DISABLED']) });
const probeReceipt = z.object({
  probeId: z.uuid(), status: z.enum(['SUCCEEDED','FAILED']), recordsFound: z.int().nonnegative(),
  pagesFetched: z.int().nonnegative(), durationMs: z.int().nonnegative(), errorCode: z.string().nullable(),
});
const invalid = () => new BadRequestException({error: {code:'INVALID_RESOURCE_INPUT'}});
const unavailable = () => new BadGatewayException({error: {code:'RESOURCE_RESPONSE_INVALID'}});
const changed = () => new ConflictException({error: {code:'RESOURCE_CHANGED'}});
const protectedConfig = () => new BadRequestException({error: {code:'RESOURCE_CONFIG_PROTECTED'}});
function object(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw unavailable();
  return value as Row;
}
function array(value: unknown): Row[] {
  if (!Array.isArray(value)) throw unavailable();
  return value.map(object);
}
function pick(row: Row, fields: string[]) {
  return Object.fromEntries(fields.filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]]));
}

function sourceLink(value: unknown) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) ? url.origin + url.pathname : null;
  } catch {
    return null;
  }
}

// Never turn a redaction into a future replacement configuration. If a protected
// field occurs anywhere the whole editable section is withheld.
function hidden(value: unknown) {
  if (!isDeepStrictEqual(sanitizeSensitiveFields(value, 'redact'), value)) return true;
  const unsafe = (item: unknown): boolean => {
    if (typeof item === 'string') {
      if (/^https?:\/\//iu.test(item)) {
        try {
          const url = new URL(item);
          return Boolean(url.username || url.password || url.search || url.hash);
        } catch { return true; }
      }
      return /^(bearer |basic )/iu.test(item);
    }
    return !!item && typeof item === 'object' && Object.entries(item).some(([k,v]) => {
      // The engine adds this exact default to every credential-free manifest.
      if (k === 'auth' && isDeepStrictEqual(v, {type:'none'})) return false;
      return /^(cookie|set-cookie|headers|auth|proxy-authorization)$/iu.test(k) || unsafe(v);
    });
  };
  return unsafe(value);
}
function visibleConfig(row: Row, field: 'config'|'manifest') {
  if (!Object.hasOwn(row,field)) return {};
  return hidden(row[field]) ? { [field + 'Hidden']: true } : { [field]: row[field] };
}

function sourceView(row: Row, detail = false) {
  const cadence = row.cadence ? pick(object(row.cadence), ['kind','everyMs']) : null;
  return {
    ...pick(row, ['id','provider_key','source_key','label','status','region','series_key','sector_tags',
      'last_fetch_at','next_fetch_at','created_at','updated_at','fetch_count','failed_fetch_count','entity_count','last_fetch_status']),
    cadence, ...(detail ? visibleConfig(row, 'config') : {}),
  };
}

function channelView(row: Row, detail = false) {
  const config = row.manifest ? object(row.manifest) : null;
  const rate = config?.rateLimit ? object(config.rateLimit) : null;
  const daily = rate?.dailyRequests;
  return {
    ...pick(row, ['id','name','mode','category','status','failureStreak','lastRunAt','manifestSha256',
      'manifestVersion','connectorKind','probeRequired','createdAt','updatedAt']),
    health: row.health ? pick(object(row.health), ['circuit','consecutiveFailures','lastSuccessAt','disabledReason']) : null,
    ...(row.runs ? { runs: array(row.runs).map(r => pick(r, ['id','status','pagesFetched','recordsFound',
      'recordsMaterialized','failures','truncated','errorCode','startedAt','finishedAt'])) } : {}),
    ...(detail && {
      ...pick(row, ['license','owner','robotsPolicy']),
      tosUrl: row.tosUrl && !hidden(row.tosUrl) ? row.tosUrl : null,
      ...visibleConfig(row,'config'), ...visibleConfig(row,'manifest'),
      dailyRequests: typeof daily === 'number' ? daily : null,
      auth: row.auth ? pick(object(row.auth), ['type','configured']) : null,
    }),
  };
}

function runtimeView(value: unknown) {
  const row = object(value);
  const state = (item: unknown) => pick(object(item), ['enabled','ready','degradedReasons']);
  return {
    ...pick(row, ['checkedAt','ready','overallOldestPendingAt','overallOldestPendingAgeSeconds','degradedReasons']),
    worker: pick(object(row.worker), ['state','lastHeartbeatAt','liveProcesses','staleProcesses']),
    schema: pick(object(row.schema), ['state']),
    publishing: state(row.publishing), personalWhatsApp: state(row.personalWhatsApp),
  };
}

@Injectable()
export class AdminBridgeResourcesService {
  constructor(
    private readonly ops: OpsService,
    private readonly channels: OpsChannelsService,
    private readonly diagnostics: ChannelOpsDiagnosticsService,
    private readonly reviews: DispatchReviewService,
    private readonly prisma: PrismaService,
  ) {}

  async read(actorId: string, request: PlatformRead) {
    switch (request.op) {
      case 'providers':
        return (await this.ops.providers()).map(row =>
          pick(row, ['id','key','class','status','automation_status','cost_per_call_cents','created_at']));
      case 'sources':
        return (await this.ops.sources(request.query)).map(row => sourceView(row));
      case 'source': {
        const detail = await this.ops.source(request.id, true);
        if (detail.source.id !== request.id) throw unavailable();
        return { source: sourceView(detail.source, true),
          recentFetches: detail.recentFetches.map(row => pick(row, ['id','status','total','added','updated',
            'removed','unchanged','cost_cents','parser_version','started_at','finished_at'])) };
      }
      case 'channels':
        return array(await this.channels.list(actorId)).map(row => channelView(row));
      case 'channel':
        return channelView(await this.channel(actorId, request.id), true);
      case 'records': {
        const data = object(await this.channels.records(actorId, request.id, String(request.query.limit ?? 50),
          request.query.reviewStatus));
        if (data.channelId !== request.id) throw unavailable();
        return { channelId: data.channelId, counts: data.counts, records: array(data.records).map(row => ({
          ...pick(row,['id','name','country','industry','lastSeenAt','contentHash','reviewStatus']),
          sourceUrl: sourceLink(row.sourceUrl),
        })) };
      }
      case 'runtime': return runtimeView((await this.diagnostics.summary()).data);
      case 'schedules': {
        const response = await this.ops.schedules(true);
        return { workflowWhitelist: response.workflowWhitelist,
          schedules: response.schedules.map(({ note: _note, ...schedule }) => schedule) };
      }
      case 'workflows': return this.ops.workflows(request.query.status, request.query.limit);
    }
  }

  private async channel(actorId: string, id: string) {
    const row = object(await this.channels.detail(actorId, id));
    if (row.id !== id) throw unavailable();
    return row;
  }

  // Cross-system actions must have a durable request before dispatch. An outcome
  // that cannot be confirmed remains distinguishable from a rejected operation.
  private async audited(claims: VerifiedBridgeClaims, operation: string, target: string, write: () => Promise<unknown>) {
    const { actorId, jti: requestId } = claims;
    const common = { realm:'ops', actorId, target };
    const record = (outcome: 'applied'|'rejected'|'unconfirmed') => this.prisma.auditLog.create({
      data: {...common, action:'admin.resources.completed', detail:{requestId,operation,outcome}},
    });
    try {
      await this.prisma.auditLog.create({
        data: {...common, id: requestId, action:'admin.resources.requested', detail:{requestId,operation}},
      });
    } catch {
      throw new ServiceUnavailableException({error:{code:'RESOURCE_AUDIT_UNAVAILABLE'}, meta:{requestId}});
    }
    let data;
    try {
      data = await write();
    } catch (error) {
      const status = error instanceof HttpException ? error.getStatus() : 503;
      const response = error instanceof HttpException ? error.getResponse() : null;
      const payload = typeof response === 'object' && response ? response as Row : {};
      const cause = payload.error && typeof payload.error === 'object' ? payload.error as Row : payload;
      const rejected = status < 500 || cause.code === 'CHANNEL_TEST_EGRESS_UNAVAILABLE' ||
        cause.code === 'TEMPORAL_UNAVAILABLE';
      await record(rejected ? 'rejected' : 'unconfirmed').catch(() => undefined);
      const code = typeof cause.code === 'string' ? cause.code
        : rejected ? 'RESOURCE_CHANGE_REJECTED' : 'RESOURCE_OUTCOME_UNCONFIRMED';
      // The public exception filter forwards the correlation ID only from meta.
      throw new HttpException({error:{code},meta:{requestId}}, status);
    }
    try {
      await record('applied');
    } catch {
      throw new ServiceUnavailableException({error:{code:'RESOURCE_OUTCOME_UNCONFIRMED'}, meta:{requestId}});
    }
    return {data,requestId};
  }

  async review(claims: VerifiedBridgeClaims, request: ChannelReview) {
    const {id, input} = request;
    return this.audited(claims, 'channel.records.review', id, async () => {
      const result = object(await this.channels.reviewRecords(claims.actorId, id, input));
      if (result.channelId !== id || result.verdict !== input.verdict) throw unavailable();
      return pick(result,['channelId','counts','verdict','reviewed','autoDisabled']);
    });
  }

  async manage(claims: VerifiedBridgeClaims, request: PlatformWrite) {
    const expected = expectedConfirmation(request);
    if (expected && (request.op === 'provider.status' || request.op === 'source.delete' || request.op === 'schedule.action' || request.op === 'schedule.create')) {
      const {confirmation} = request.input;
      if (confirmation.targetId !== expected.targetId || confirmation.targetLabel !== expected.targetLabel ||
          confirmation.consequence !== expected.consequence) throw invalid();
    }
    const operation = request.op === 'schedule.action' ? 'schedule.' + request.action : request.op;
    const target = 'id' in request ? request.id : request.op === 'provider.status' ? request.key
      : request.op === 'schedule.create' ? request.input.scheduleId : 'platform';
    return this.audited(claims, operation, target, () => this.apply(claims.actorId, request));
  }

  private async apply(actor: string, cmd: PlatformWrite) {
    switch (cmd.op) {
      case 'provider.status': {
        const provider = (await this.ops.providers()).find(row => row.key === cmd.key);
        if (!provider) throw new NotFoundException({error:{code:'NOT_FOUND'}});
        if (provider.automation_status === 'RETIRED') throw new ConflictException({error:{code:'PROVIDER_RETIRED'}});
        const result = await this.ops.setProviderStatus(cmd.key,cmd.input.status,actor);
        const after = object(result.provider);
        if (after.key !== cmd.key || after.status !== cmd.input.status) throw unavailable();
        return {provider: pick(after,['key','status']),note:'已切换运行时状态。'};
      }
      case 'source.status': {
        const {source} = await this.ops.source(cmd.id);
        if (source.status === 'RETIRED') throw new ConflictException({error:{code:'WEBSITE_WATCH_RETIRED'}});
        const result = await this.ops.setSourceStatus(cmd.id,cmd.input.status,actor);
        const after = object(result.source);
        if (after.id !== cmd.id || after.status !== cmd.input.status) throw unavailable();
        return {source: sourceView(after)};
      }
      case 'source.delete':
        return this.ops.deleteSource(cmd.id, actor, {key:cmd.input.confirmation.targetLabel,updatedAt:cmd.input.expectedUpdatedAt});
      case 'source.create':
      case 'source.update': {
        if (hidden(cmd.input.config) || hidden(cmd.input.cadence)) throw protectedConfig();
        if (cmd.op === 'source.update' && cmd.input.config !== undefined &&
            hidden((await this.ops.source(cmd.id)).source.config)) throw protectedConfig();
        const result = cmd.op === 'source.create' ? await this.ops.createSource(cmd.input,actor)
          : await this.ops.updateSource(cmd.id,cmd.input,actor);
        return {source: sourceView(object(result.source))};
      }
      case 'channel.create': {
        if (hidden(cmd.input.config) || hidden(cmd.input.manifest) || hidden(cmd.input.tosUrl)) throw protectedConfig();
        const created = object(await this.channels.create(actor,cmd.input));
        if (!channelReceipt.safeParse(created).success) throw unavailable();
        return channelView(created);
      }
      case 'channel.update':
        return this.updateChannel(actor,cmd.id,cmd.input);
      case 'channel.test': {
        const probe = probeReceipt.safeParse(await this.channels.test(actor,cmd.id));
        if (!probe.success) throw unavailable();
        return probe.data;
      }
      case 'schedule.create': {
        const {scheduleId, workflowType, intervalMinutes, note} = cmd.input;
        return this.ops.createSchedule({scheduleId,workflowType,intervalMinutes,note},actor);
      }
      case 'schedule.action': {
        const {expected: state,note} = cmd.input;
        switch (cmd.action) {
          case 'pause': return this.ops.pauseSchedule(cmd.id,note,actor,state);
          case 'unpause': return this.ops.unpauseSchedule(cmd.id,actor,state);
          case 'trigger': return this.ops.triggerSchedule(cmd.id,actor,state);
          case 'delete': return this.ops.deleteSchedule(cmd.id,actor,state);
        }
      }
    }
  }

  private async updateChannel(actor: string, id: string, input: Row) {
    const {dailyRequests,expectedManifestSha256, ...fields} = input;
    if (dailyRequests !== undefined || fields.manifest !== undefined || fields.config !== undefined) {
      const current = await this.channel(actor,id);
      if (dailyRequests !== undefined || fields.manifest !== undefined) {
        if (!current.manifestSha256 || current.manifestSha256 !== expectedManifestSha256) {
          throw new ConflictException({error:{code:'CHANNEL_MANIFEST_CHANGED'}});
        }
      }
      if (fields.config !== undefined && (hidden(current.config) || hidden(fields.config))) throw protectedConfig();
      if (fields.manifest !== undefined && (hidden(current.manifest) || hidden(fields.manifest))) throw protectedConfig();
      if (dailyRequests !== undefined) {
        if (typeof dailyRequests !== 'number' || !Number.isSafeInteger(dailyRequests) ||
            dailyRequests < 1 || dailyRequests > 100_000 || Object.keys(fields).length) throw invalid();
        const previous = object(current.manifest);
        const rateLimit = previous.rateLimit ? object(previous.rateLimit) : {};
        if (rateLimit.dailyRequests === dailyRequests) throw changed();
        fields.manifest = {...previous,rateLimit:{...rateLimit,dailyRequests}};
        fields.name = current.name;
      }
    }
    if (hidden(fields.tosUrl)) throw protectedConfig();
    const updated = object(await this.channels.patch(actor,id,fields));
    if (updated.id !== id) throw unavailable();
    return channelView(updated);
  }

  async workspace(request: WorkspaceRead, includeCost: boolean) {
    const id = request.workspaceId;
    switch (request.op) {
      case 'attribution':
        return (await this.ops.providerAttribution(id)).map(({cost_cents, ...row}) => includeCost ? {...row,cost_cents} : row);
      case 'batches': return this.ops.candidateBatches(id, {limit: request.query.limit});
      case 'diagnostics': return runtimeView((await this.diagnostics.diagnostics(id)).data);
      case 'cleanup': {
        const result = (await this.diagnostics.cleanup(id,request.id)).data;
        return {workspaceId:id,requestId:request.id,receipts:result.receipts.map(item =>
          pick(object(item),['scope','status','errorCode','requestedAt','updatedAt','completedAt']))};
      }
      case 'publish': {
        const result = (await this.diagnostics.publishTask(id,request.id)).data;
        return pick(result, ['workspaceId','taskId','batchId','status','errorCode','resourceVersion','updatedAt',
          'activeLease','attemptCount','latestAttemptStatus','retryReasonCode','availableAt','submissionStartedAt']);
      }
    }
  }

  async dispatch(actor: string, request: DispatchReviewCommand) {
    if (request.op === 'list') return this.reviews.listReviews(request.workspaceId,request.query.after,request.query.view);
    const result = await this.reviews.decide(actor, request.workspaceId, request.id, request.input);
    return result.data;
  }
}
