import assert from 'node:assert/strict';
import test from 'node:test';
import { replayAttemptCosts } from '../../apps/server/src/admin/attempt-cost.ts';

const money = units => ({ units, currency: 'CNY', scale: 2 });
const main = { provider: 'sample', accountId: 'one', requestId: 'main' };
const backup = { ...main, requestId: 'backup' };
const invoice = { ...main, billId: 'bill', lineId: 'one', amount: money('500') };
const input = {
  executionId: 'example',
  attempts: [{ ...main, attemptId: '1' }, { ...backup, attemptId: '2' }],
  deliveryIds: ['delivered', 'delivered'],
  receipts: [{ ...backup, billId: 'bill', lineId: 'two', amount: money('300') }],
};
test('late invoice counted once per bill line, independently of deliveries and receivables', () => {
  const before = replayAttemptCosts(input);
  assert.equal(before.unknownCount, 1);
  assert.deepEqual(before.settled, [money('300')]);
  const after = replayAttemptCosts({ ...input, receipts: [...input.receipts, invoice, invoice] });
  assert.deepEqual(after.settled, [money('800')]);
  assert.equal(after.unknownCount, 0);
  assert.equal(after.deliveryCount, 1);
  assert.equal(after.receivable, null);
});
test('estimates cannot resolve an ambiguous charge, even with a known amount', () => {
  const attempts = ['1', '2'].map(attemptId => ({ ...main, attemptId, estimate: money('200') }));
  const result = replayAttemptCosts({ ...input, attempts, receipts: [invoice] });
  assert.equal(result.unknownCount, 2);
  assert.equal(result.pendingReceipts.length, 1);
  assert.deepEqual(result.settled, []);
  assert.deepEqual(result.attempts.map(a => a.estimate), [money('200'), money('200')]);
});
