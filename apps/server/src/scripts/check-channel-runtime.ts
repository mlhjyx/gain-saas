import '../shared/channel-env.js';
import { Logger } from '@nestjs/common';
import { hasForbiddenChannelWorkerEnv, loadChannelConfig } from '../channels/channel-config.js';
import { ChannelDatabase, channelDatabaseErrorCode } from '../channels/persistence/channel-database.js';
import { ChannelRepository, channelWorkspaceId } from '../channels/persistence/channel.repository.js';
import { ChannelPublishStorage } from '../channels/runtime/channel-publish-storage.js';
import { ChannelReadinessService } from '../channels/runtime/channel-readiness.service.js';
import { ChannelRuntimeRepository } from '../channels/runtime/channel-runtime.repository.js';

type CapabilityScope = 'any' | 'publishing' | 'personal-whatsapp';

interface ParsedArgs {
  workspaceId: string | null;
  requireReady: boolean;
  requireContentEvidence: boolean;
  capability: CapabilityScope;
  maxBacklogSeconds: number | null;
  failOnUnknown: boolean;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  let workspaceId: string | null = null;
  let requireReady = false;
  let requireContentEvidence = false;
  let capability: CapabilityScope = 'any';
  let maxBacklogSeconds: number | null = null;
  let failOnUnknown = false;

  for (const arg of argv) {
    if (arg === '--require-ready') {
      requireReady = true;
    } else if (arg === '--require-content-evidence') {
      requireReady = true;
      requireContentEvidence = true;
    } else if (arg === '--fail-on-unknown') {
      failOnUnknown = true;
    } else if (arg.startsWith('--workspace=')) {
      const parsed = channelWorkspaceId(arg.slice('--workspace='.length));
      if (!parsed) throw new Error('CHANNEL_CHECK_ARGUMENT_INVALID');
      workspaceId = parsed;
    } else if (arg.startsWith('--capability=')) {
      const value = arg.slice('--capability='.length);
      if (value !== 'any' && value !== 'publishing' && value !== 'personal-whatsapp') {
        throw new Error('CHANNEL_CHECK_ARGUMENT_INVALID');
      }
      capability = value;
      if (value !== 'any') requireReady = true;
    } else if (arg.startsWith('--max-backlog-seconds=')) {
      const raw = arg.slice('--max-backlog-seconds='.length);
      const parsed = Number(raw);
      if (!/^\d+$/u.test(raw) || !Number.isSafeInteger(parsed) || parsed < 0) {
        throw new Error('CHANNEL_CHECK_ARGUMENT_INVALID');
      }
      maxBacklogSeconds = parsed;
    } else {
      throw new Error('CHANNEL_CHECK_ARGUMENT_INVALID');
    }
  }

  return { workspaceId, requireReady, requireContentEvidence, capability, maxBacklogSeconds, failOnUnknown };
}

function unknownResultCount(input: {
  publishUnknown: number;
  chatCommandUnknown: number;
  chatDeliveryUnknown: number;
}): number {
  return input.publishUnknown + input.chatCommandUnknown + input.chatDeliveryUnknown;
}

async function main(): Promise<void> {
  // CLI 面向脚本与值班巡检，保持 stdout 为纯 JSON，避免 Nest 内部告警混入破坏解析。
  Logger.overrideLogger(false);

  let args: ParsedArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch {
    console.log(JSON.stringify({ ok: false, errorCode: 'CHANNEL_CHECK_ARGUMENT_INVALID' }));
    process.exitCode = 2;
    return;
  }

  if (args.requireReady && hasForbiddenChannelWorkerEnv()) {
    console.log(JSON.stringify({ ok: false, errorCode: 'CHANNEL_WORKER_FORBIDDEN_ENV' }));
    process.exitCode = 1;
    return;
  }
  const config = loadChannelConfig();
  const database = new ChannelDatabase(config);
  const channelRepository = new ChannelRepository(database);
  const runtimeRepository = new ChannelRuntimeRepository(database);
  const storage = new ChannelPublishStorage(config);
  const readiness = new ChannelReadinessService(
    database,
    channelRepository,
    runtimeRepository,
    storage,
    config,
  );

  try {
    const violations: string[] = [];

    if (args.workspaceId) {
      const report = await readiness.inspect(args.workspaceId, { service: 'check-cli' });
      const brokenSchema =
        report.schema.state === 'unmigrated'
        || report.schema.state === 'incompatible'
        || report.schema.state === 'unreachable';
      if (brokenSchema) violations.push(`SCHEMA_${report.schema.state.toUpperCase()}`);

      if (args.requireContentEvidence) violations.push(...report.contentEvidence.degradedReasons);
      if (args.requireReady) {
        if (report.schema.state !== 'ready') violations.push('REQUIRE_SCHEMA_READY');
        if (report.worker.state !== 'ready') violations.push('REQUIRE_WORKER_READY');
        if (args.capability === 'publishing' && !report.publishing.ready) {
          violations.push('REQUIRE_PUBLISHING_READY');
        } else if (args.capability === 'personal-whatsapp' && !report.personalWhatsApp.ready) {
          violations.push('REQUIRE_PERSONAL_WHATSAPP_READY');
        } else if (args.capability === 'any') {
          if (report.publishing.enabled === true && !report.publishing.ready) {
            violations.push('REQUIRE_PUBLISHING_READY');
          }
          if (report.personalWhatsApp.enabled && !report.personalWhatsApp.ready) {
            violations.push('REQUIRE_PERSONAL_WHATSAPP_READY');
          }
        }
      }

      if (
        args.maxBacklogSeconds !== null
        && report.overallOldestPendingAgeSeconds !== null
        && report.overallOldestPendingAgeSeconds > args.maxBacklogSeconds
      ) {
        violations.push('BACKLOG_AGE_EXCEEDED');
      }

      const unknownTotal = unknownResultCount({
        publishUnknown: report.publishing.queue?.submittedResultUnknown ?? 0,
        chatCommandUnknown: report.personalWhatsApp.queue?.commands.resultUnknown ?? 0,
        chatDeliveryUnknown: report.personalWhatsApp.queue?.deliveries.resultUnknown ?? 0,
      });
      if (args.failOnUnknown && unknownTotal > 0) {
        violations.push('RESULT_UNKNOWN_PRESENT');
      }

      const ok = violations.length === 0;
      console.log(JSON.stringify({
        ok,
        mode: 'workspace',
        workspaceId: args.workspaceId,
        violations: [...new Set(violations)],
        ...report,
      }, null, 2));
      if (!ok) process.exitCode = 1;
      return;
    }

    const report = await readiness.inspectRuntime({ service: 'check-cli' });
    const brokenSchema =
      report.schema.state === 'unmigrated'
      || report.schema.state === 'incompatible'
      || report.schema.state === 'unreachable';
    if (brokenSchema) violations.push(`SCHEMA_${report.schema.state.toUpperCase()}`);

    if (args.requireContentEvidence) violations.push(...report.contentEvidence.degradedReasons);
    if (args.requireReady) {
      if (report.schema.state !== 'ready') violations.push('REQUIRE_SCHEMA_READY');
      if (report.worker.state !== 'ready') violations.push('REQUIRE_WORKER_READY');
      if (args.capability === 'any' && !report.ready) violations.push(...report.degradedReasons);
      if (args.capability === 'publishing' && !report.publishing.ready) violations.push('REQUIRE_PUBLISHING_READY');
      if (args.capability === 'personal-whatsapp' && !report.personalWhatsApp.ready) {
        violations.push('REQUIRE_PERSONAL_WHATSAPP_READY');
      }
    }

    if (
      args.maxBacklogSeconds !== null
      && report.overallOldestPendingAgeSeconds !== null
      && report.overallOldestPendingAgeSeconds > args.maxBacklogSeconds
    ) {
      violations.push('BACKLOG_AGE_EXCEEDED');
    }

    const unknownTotal = unknownResultCount({
      publishUnknown: report.publishing.queue?.submittedResultUnknown ?? 0,
      chatCommandUnknown: report.chat?.commands.resultUnknown ?? 0,
      chatDeliveryUnknown: report.chat?.deliveries.resultUnknown ?? 0,
    });
    if (args.failOnUnknown && unknownTotal > 0) {
      violations.push('RESULT_UNKNOWN_PRESENT');
    }

    const ok = violations.length === 0;
    console.log(JSON.stringify({
      ok,
      mode: 'runtime',
      violations: [...new Set(violations)],
      ...report,
    }, null, 2));
    if (!ok) process.exitCode = 1;
  } finally {
    await database.onModuleDestroy();
    storage.onModuleDestroy();
  }
}

void main().catch((error: unknown) => {
  console.log(JSON.stringify({ ok: false, errorCode: channelDatabaseErrorCode(error) }));
  process.exitCode = 1;
});
