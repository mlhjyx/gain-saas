import assert from 'node:assert/strict';
import test from 'node:test';
import {
  parseDsn, parseEmail, replyComplianceKind,
} from '../../apps/server/src/outreach/outreach-email-ingest.ts';

test('a current stop request differs from a product term or quoted history', () => {
  const classify = (text) => replyComplianceKind(parseEmail(
    'From: buyer@example.invalid\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n' + text,
  ));
  assert.equal(classify('Please unsubscribe me.'), 'UNSUBSCRIBE');
  assert.equal(classify('Can you quote an emergency stop button?'), 'REPLY');
  assert.equal(classify('Please quote 10 pumps.\r\n\r\n> Please unsubscribe me.'), 'REPLY');
});

test('single-recipient delivery reports distinguish transient from permanent failures', () => {
  for (const [status, action, hard] of [['4.2.2', 'delayed', false], ['5.1.1', 'failed', true]]) {
    const email = parseEmail([
      'Content-Type: multipart/report; report-type=delivery-status; boundary="demo"',
      '', '--demo', 'Content-Type: message/delivery-status', '',
      'Final-Recipient: rfc822; buyer@example.invalid',
      'Action: ' + action, 'Status: ' + status, '', '--demo--', '',
    ].join('\r\n'));
    const bounce = parseDsn(email);
    assert.equal(bounce?.recipient, 'buyer@example.invalid');
    assert.equal(bounce.status, status);
    assert.equal(bounce.hard, hard);
  }
});
