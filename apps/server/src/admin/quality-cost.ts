import { NotFoundException } from '@nestjs/common';
import { readAcquisition } from './acquisition.service.js';
import { z } from 'zod';
import type { AdminEvidence, Prisma } from '@prisma/client';
import { replayAttemptCosts, type Money } from './attempt-cost.js';

import { qualityPeriod, acquisitionBinding as runBinding } from '../shared/admin-operations.js';
export const qualityWindow = qualityPeriod.safeExtend({taskRunId: z.uuid().toLowerCase().optional()});
export type RunBinding = z.infer<typeof runBinding>;
export async function resolveDelivery(tx: Prisma.TransactionClient, workspaceId: string, taskRunId: string) {
  const data = await readAcquisition(tx, workspaceId, taskRunId);
  const matches = data.items.filter(item => item.taskRunId === taskRunId);
  const row = matches[0];
  if (data.truncated || matches.length !== 1 || row.admission !== 'accepted' || !row.engineRunId || !row.planId) {
    throw new NotFoundException();
  }
  const run = { taskId: row.taskId, taskRunId, planId: row.planId, engineRunId: row.engineRunId };
  return { run, salesVisible: row.salesVisible, deliveries: row.deliveries, status: row.status };
}
export async function resolveRun(tx: Prisma.TransactionClient, workspaceId: string, taskRunId: string) {
  return (await resolveDelivery(tx, workspaceId, taskRunId)).run;
}
const reference = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/);
const currency = z.strictObject({ currency: z.string().regex(/^[A-Z]{3}$/),
  units: z.string().regex(/^(0|[1-9][0-9]{0,38})$/), scale: z.int().min(0).max(18) });
const account = { provider: reference, accountId: reference, requestId: reference.nullable() };
export const snapshot = z.strictObject({
  executionId: reference, acquisition: runBinding.optional(),
  // Only an explicit full-run statement from the independent evidence publisher
  // can cover an entire run. A complete execution snapshot alone is insufficient.
  coverage: z.literal('complete_run').optional(),
  attempts: z.array(z.strictObject({ ...account, attemptId: reference, estimate: currency.optional() })).min(1).max(500),
  deliveryIds: z.array(reference).max(500),
  receipts: z.array(z.strictObject({ ...account, billId: reference.nullable().transform(v => v ?? ''), lineId: reference.nullable().transform(v => v ?? ''),
    amount: currency.nullable() })).max(1000),
  contract: z.strictObject({ priceVersion: reference.nullable(), receivable: currency }).optional(),
});

function add(groups: Map<string, Money>, amount: Money) {
  const previous = groups.get(amount.currency);
  const scale = Math.max(previous?.scale ?? 0, amount.scale);
  const rescale = (m: Money) => BigInt(m.units) * 10n ** BigInt(scale - m.scale);
  const units = rescale(amount) + (previous ? rescale(previous) : 0n);
  groups.set(amount.currency, { currency: amount.currency, scale, units: String(units) });
}

// Resolve the latest complete snapshot before filtering by business date or run.
// A changed date, binding, or an invalid replacement must not resurrect the older version.
export async function readQualityCosts(tx: Prisma.TransactionClient, workspaceId: string, now: Date,
  from: Date, to: Date, run: RunBinding | null) {
  const rows = await tx.$queryRaw<AdminEvidence[]>`
    WITH latest AS MATERIALIZED (
    SELECT DISTINCT ON (resource_id) resource_id AS "resourceId", reference,
      observed_at AS "observedAt", valid_until AS "validUntil", data_at AS "dataAt", isolated, payload
    FROM public.admin_evidence
    WHERE workspace_id = ${workspaceId}::uuid AND kind = 'cost' AND observed_at <= ${now}
      AND (NOT isolated OR ${process.env.NODE_ENV === 'test'})
    ORDER BY resource_id, observed_at DESC LIMIT 501
    )
    SELECT "resourceId",reference,"observedAt","validUntil","dataAt",isolated,
      CASE WHEN (SELECT count(*) FROM latest) <= 500 THEN payload END AS payload
    FROM latest`;
  return summarizeCosts(rows, now, from, to, run);
}

export function summarizeCosts(rows: AdminEvidence[], now: Date, from: Date, to: Date, run: RunBinding | null) {
  const truncated = rows.length > 500;
  if (truncated) return { completeRun:false, truncated, incomplete: 0, undated: 0, unbound: 0, entries: [], totals: [], validUntil: null };
  const collisions = new Set<string>();
  const owner = new Map<string, string>();
  const parsed = rows.map(row => {
    const input = snapshot.safeParse(row.payload).data;
    if (!input || input.executionId !== row.resourceId) return null;
    // replayAttemptCosts guards one execution. Never attribute the same supplier line
    // or physical request to multiple executions, even outside the selected window.
    const claim = (key: string) => {
      const previous = owner.get(key);
      if (previous && previous !== row.resourceId) {
        collisions.add(previous);
        collisions.add(row.resourceId);
      }
      owner.set(key, row.resourceId);
    };
    for (const a of input.attempts) {
      if (a.requestId) claim(JSON.stringify([a.provider, a.accountId, a.requestId]));
    }
    for (const r of input.receipts) {
      if (r.billId && r.lineId) claim(JSON.stringify([r.provider, r.accountId, r.billId, r.lineId]));
    }
    return { row, input };
  });
  let incomplete = 0, undated = 0, unbound = 0;
  const totals = new Map<string, Money>();
  const entries = [];
  let expires = Infinity;
  let wholeStatement = false;
  for (const item of parsed) {
    if (!item) { incomplete++; continue; }
    const { row, input } = item;
    if (run) {
      const link = input.acquisition;
      if (!link) { unbound++; continue; }
      if (link.taskRunId !== run.taskRunId) {
        // An engine run cannot be attributed to two different task runs.
        if (link.engineRunId === run.engineRunId) incomplete++;
        continue;
      }
      if (link.taskId !== run.taskId || link.engineRunId !== run.engineRunId || link.planId !== run.planId) {
        incomplete++; continue;
      }
    } else {
      if (!row.dataAt) { undated++; continue; }
      if (row.dataAt < from || row.dataAt >= to) continue;
    }
    if (collisions.has(row.resourceId) || row.validUntil <= now) { incomplete++; continue; }
    let replay;
    try { replay = replayAttemptCosts(input); } catch { incomplete++; continue; }
    if (replay.pendingReceipts.length || replay.attempts.some(a => a.status === 'unknown' || a.status === 'estimated')) {
      incomplete++; continue;
    }
    for (const amount of replay.settled) add(totals, amount);
    expires = Math.min(expires, +row.validUntil);
    wholeStatement = input.coverage === 'complete_run';
    entries.push({ id: row.resourceId, reference: row.reference, isolated: row.isolated,
      dataAt: row.dataAt, settled: replay.settled, attempts: replay.attempts.map(a => ({
        id: a.attemptId, provider: a.provider, amounts: a.receipts.map(r => r.amount!),
      })) });
  }
  const completeRun = !!run && entries.length === 1 && wholeStatement && !incomplete && !unbound;
  return { completeRun, truncated, incomplete, undated, unbound, entries, totals: [...totals.values()],
    validUntil: Number.isFinite(expires) ? new Date(expires) : null };
}
