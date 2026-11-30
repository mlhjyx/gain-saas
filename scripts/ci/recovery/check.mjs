import { isDeepStrictEqual } from 'node:util';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function adoption(observed) {
  const reasons = [];
  if (observed.webReady !== true) reasons.push('web_not_ready');
  if (observed.workerReady !== true) reasons.push('worker_not_ready');
  if (!/^sha256:[0-9a-f]{64}$/.test(observed.expectedDigest) ||
      observed.webDigest !== observed.expectedDigest ||
      observed.workerDigest !== observed.expectedDigest) reasons.push('artifact_mismatch');
  return { eligible: reasons.length === 0, reasons };
}

const pendingWallet = {
  accounts: 1, available: 80, held: 20, spent: 0, lotRemaining: 100, holdRows: 1,
  holdStatus: 'HELD', settled: 0, released: 0, ledgerRows: 2, deltaAvailable: 80,
  deltaHeld: 20, debits: 0, refunds: 0, billableUnits: 0, revenueMicros: 0,
};
const settledWallet = {
  ...pendingWallet, available: 94, held: 0, spent: 6, lotRemaining: 94, holdStatus: 'SETTLED',
  settled: 6, released: 14, ledgerRows: 4, deltaAvailable: 94, deltaHeld: 0, debits: 1,
  refunds: 1, billableUnits: 3,
};
const emptyOutreach = { smtp: 0, sends: 0, authorizationUses: 0 };

function pendingEvent(event) {
  return event?.source === 1 && event.published === 1 && event.delivery === 1 &&
    event.backendAck === 0 && event.inbox === 0 && event.applied === 0 && event.saasAck === 0 &&
    event.projectedPayload === null && event.notifications === 0 && typeof event.payload === 'string';
}

function recoveredEvent(event, original) {
  return event?.source === 1 && event.published === 1 && event.delivery === 1 &&
    event.backendAck === 1 && event.inbox === 1 && event.applied === 1 && event.saasAck === 1 &&
    event.payload === original?.payload && event.projectedPayload === original?.payload &&
    event.notifications === 1;
}

export function pending(snapshot) {
  return snapshot.events.length === 2 && snapshot.events.every(pendingEvent) &&
    ['hold', 'task', 'grantAndHold'].every(key => typeof snapshot.artifacts[key] === 'string') &&
    isDeepStrictEqual(snapshot.wallet, pendingWallet) &&
    isDeepStrictEqual(snapshot.task, { rows: 1, running: 1, done: 0 }) &&
    isDeepStrictEqual(snapshot.outreach, emptyOutreach);
}

export function reconciliation(before, after) {
  const reasons = [];
  if (!pending(before)) reasons.push('invalid_before');
  const lostEvents = before.events.filter((event, index) => {
    const recovered = after.events[index];
    return recovered?.source !== 1 || recovered.payload !== event.payload;
  }).length;
  const lostHold = before.artifacts.hold !== after.artifacts.hold;
  const lostCommittedWork = lostEvents + Number(lostHold);
  if (lostCommittedWork || !isDeepStrictEqual(before.artifacts, after.artifacts)) reasons.push('committed_work');
  if (after.events.length !== 2 ||
      !before.events.every((event, index) => recoveredEvent(after.events[index], event))) reasons.push('events');
  if (!isDeepStrictEqual(after.task, { rows: 1, running: 0, done: 1 })) reasons.push('task');
  if (!isDeepStrictEqual(after.wallet, settledWallet)) reasons.push('wallet');
  if (!isDeepStrictEqual(after.outreach, emptyOutreach)) reasons.push('outreach');
  return { passed: reasons.length === 0, lostCommittedWork, reasons };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, first, second] = process.argv.slice(2);
  const read = file => JSON.parse(readFileSync(file, 'utf8'));
  let result;
  switch (mode) {
    case 'adoption':
      result = adoption(read(first));
      break;
    case 'pending':
      result = { passed: pending(read(first)) };
      break;
    case 'compare':
      result = reconciliation(read(first), read(second));
      break;
    default:
      throw new Error('unknown recovery check');
  }
  console.log(JSON.stringify(result));
  process.exitCode = (result.passed ?? result.eligible) ? 0 : 1;
}
