// Integer units of 10^-scale in the original currency. Strings survive JSON without rounding.
export interface Money {
  currency: string;
  scale: number;
  units: string;
}

interface RequestRef {
  provider: string;
  accountId: string;
  requestId: string | null;
}

export interface CostAttempt extends RequestRef {
  attemptId: string;
  estimate?: Money;
}

export interface CostReceipt extends RequestRef {
  billId: string;
  lineId: string;
  amount: Money | null;
}

export interface AttemptCostInput {
  executionId: string;
  attempts: readonly CostAttempt[];
  deliveryIds: readonly string[];
  receipts: readonly CostReceipt[];
  // A separately priced contract snapshot, never inferred from supplier costs.
  contract?: { priceVersion: string | null; receivable: Money };
}

interface PendingReceipt {
  receipt: CostReceipt;
  reason: 'missing_key' | 'conflict' | 'unmatched' | 'ambiguous' | 'missing_amount';
}

export interface AttemptCostReport {
  executionId: string;
  attemptCount: number;
  deliveryCount: number;
  unknownCount: number;
  attempts: (CostAttempt & {
    status: 'unknown' | 'estimated' | 'free' | 'settled';
    settled: Money[];
    receipts: CostReceipt[];
  })[];
  settled: Money[];
  pendingReceipts: PendingReceipt[];
  receivable: Money | null;
}

function present(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function validateMoney(amount: Money): void {
  if (!present(amount.currency) || !Number.isSafeInteger(amount.scale) || amount.scale < 0 ||
      typeof amount.units !== 'string' || !/^(0|[1-9][0-9]*)$/.test(amount.units)) {
    throw new TypeError('Expected a currency, non-negative scale and unsigned integer units');
  }
}

function requestKey(ref: RequestRef): string | null {
  const parts = [ref.provider, ref.accountId, ref.requestId];
  return parts.every(present) ? JSON.stringify(parts) : null;
}

function totals(amounts: readonly Money[]): Money[] {
  const groups = new Map<string, Money>();
  for (const { currency, scale, units } of amounts) {
    const key = JSON.stringify([currency, scale]);
    const previous = groups.get(key)?.units ?? '0';
    groups.set(key, { currency, scale, units: String(BigInt(previous) + BigInt(units)) });
  }
  return Array.from(groups.values());
}

// Input is one execution's complete, scoped snapshot, including all earlier bill imports.
// No usage row, estimate, or delivery constitutes proof of a supplier charge.
export function replayAttemptCosts(input: AttemptCostInput): AttemptCostReport {
  if (!present(input.executionId) || !input.deliveryIds.every(present)) {
    throw new TypeError('Missing execution or delivery ID');
  }
  const receivable = present(input.contract?.priceVersion) ? input.contract!.receivable : null;
  if (receivable !== null) validateMoney(receivable);

  const byAttempt = new Map<string, CostReceipt[]>();
  const byRequest = new Map<string, string | null>();
  for (const attempt of input.attempts) {
    if (!present(attempt.attemptId) || byAttempt.has(attempt.attemptId)) {
      throw new TypeError('Missing or duplicate physical attempt ID');
    }
    if (attempt.estimate !== undefined) validateMoney(attempt.estimate);
    byAttempt.set(attempt.attemptId, []);
    const key = requestKey(attempt);
    if (key !== null) byRequest.set(key, byRequest.has(key) ? null : attempt.attemptId);
  }

  // Resolve conflicts before assigning any line. Arrival order cannot select a winner.
  const lines = new Map<string, Map<string, CostReceipt>>();
  const pendingReceipts: PendingReceipt[] = [];
  // A pending line affects every attempt sharing this scoped request, even
  // when byRequest cannot identify a unique recipient for settlement.
  const unresolvedRequests = new Set<string>();
  function hold(receipt: CostReceipt, reason: PendingReceipt['reason']) {
    pendingReceipts.push({ receipt, reason });
    const key = requestKey(receipt);
    if (key !== null) unresolvedRequests.add(key);
  }

  for (const receipt of input.receipts) {
    const { provider, accountId, billId, lineId, requestId, amount } = receipt;
    if (amount != null) validateMoney(amount);
    const identity = [provider, accountId, billId, lineId];
    if (!identity.every(present)) {
      hold(receipt, 'missing_key');
      continue;
    }
    const key = JSON.stringify(identity);
    const variants = lines.get(key) ?? new Map<string, CostReceipt>();
    variants.set(JSON.stringify([requestId, amount?.currency, amount?.scale, amount?.units]), receipt);
    lines.set(key, variants);
  }

  for (const variants of lines.values()) {
    for (const receipt of variants.values()) {
      const key = requestKey(receipt);
      const attemptId = key === null ? undefined : byRequest.get(key);
      if (variants.size > 1) hold(receipt, 'conflict');
      else if (attemptId === undefined) hold(receipt, 'unmatched');
      else if (attemptId === null) hold(receipt, 'ambiguous');
      else if (receipt.amount == null) hold(receipt, 'missing_amount');
      else byAttempt.get(attemptId)!.push(receipt);
    }
  }

  const attempts: AttemptCostReport['attempts'] = input.attempts.map(attempt => {
    const receipts = byAttempt.get(attempt.attemptId)!;
    const settled = totals(receipts.map(receipt => receipt.amount!));
    // Even a verified zero line cannot prove the entire call free if another line is pending.
    const key = requestKey(attempt);
    const status = key !== null && unresolvedRequests.has(key) ? 'unknown'
      : settled.length === 0 ? (attempt.estimate ? 'estimated' : 'unknown')
      : settled.every(amount => amount.units === '0') ? 'free' : 'settled';
    return { ...attempt, status, settled, receipts };
  });
  return {
    executionId: input.executionId,
    attemptCount: attempts.length,
    deliveryCount: new Set(input.deliveryIds).size,
    unknownCount: attempts.filter(attempt => attempt.status === 'unknown').length,
    attempts,
    settled: totals(attempts.flatMap(attempt => attempt.settled)),
    pendingReceipts,
    receivable,
  };
}
