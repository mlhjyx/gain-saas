// Run after building @gain-saas/server. No database, network, customer data or live credentials.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ImapFlowClient, OutreachImapPoller } from '../../apps/server/dist/outreach/outreach-imap.poller.js';
import { pollSentFolder } from '../../apps/server/dist/outreach/sent-poll.js';

const workspaceId = randomUUID(), mailboxId = randomUUID(), leaseToken = randomUUID();
const address = 'seller@example.invalid';
const actor = { kind: 'service', workspaceId, principalId: randomUUID(), attemptId: randomUUID(), jobCode: 'imap_ingest' };
const config = { OUTREACH_IMAP_ENABLED: true, FOLLOWUP_MESSAGE_LINKS_ENABLED: true };
const header = uid => Buffer.from('From: ' + address + '\r\nTo: buyer@example.invalid\r\nMessage-ID: <' + uid + '@example.invalid>\r\n\r\n');

function fixture(count = 3) {
  const state = {
    sentFolder: 'Sent', sentScope: 'threads', sentUidValidity: null, sentLastUid: null, sentCursorSince: null,
    sentRepairAt: null, sentRepairUid: null, sentRepairValidity: null, sentRepairSince: null, sentRepairThroughUid: null,
    sentImported: 0, sentSkipped: 0, sentDuplicates: 0,
  };
  const f = { count, generation: 12n, path: 'Sent', open: [], seen: [], active: true, principal: true, state };
  const client = new ImapFlowClient(config);
  client.withClient = (credentials, fn, options) => {
    assert.equal(options.readOnly, true);
    assert.equal(credentials.mailbox, 'Sent');
    f.open.push(credentials.mailbox);
    return fn({
      mailbox: { exists: f.count, uidNext: f.count + 1, path: f.path, uidValidity: f.generation },
      async *fetch(range, query) {
        assert.equal(query.source, undefined);
        if (query.headers) {
          for (const field of ['Message-ID', 'In-Reply-To', 'X-Autoreply', 'Resent-From', 'Resent-To']) assert.ok(query.headers.includes(field));
          for (const uid of range.split(',').map(Number).reverse()) {
            if (uid !== f.missing) yield { uid, headers: header(uid) };
          }
        } else {
          const [from, to] = range.split(':').map(n => n === '*' ? f.count : Number(n));
          for (let uid = from; uid <= Math.min(f.count, to); uid++) {
            yield { uid, size: 5000000, internalDate: new Date(Date.now() - (uid === f.old ? 20 : 1) * 86400000) };
          }
        }
      },
    }, new AbortController().signal);
  };
  const tx = {
    outreachMailbox: {
      async findFirst({ where }) {
        assert.equal(where.workspaceId, workspaceId);
        assert.equal(where.id, mailboxId);
        assert.equal(where.imapLeaseToken, leaseToken);
        assert.equal(where.state, 'ACTIVE');
        return f.active && state.sentFolder ? { ...state } : null;
      },
      async updateMany({ where, data }) {
        assert.equal(where.imapLeaseToken, leaseToken);
        assert.equal(where.workspaceId, workspaceId);
        if (!f.active || state.sentFolder !== where.sentFolder || state.sentScope !== where.sentScope) return { count: 0 };
        for (const [key, value] of Object.entries(data)) state[key] = value?.increment ? state[key] + value.increment : value;
        return { count: 1 };
      },
    },
    async $executeRaw(sql) {
      assert.ok(sql.text.includes('pg_advisory_xact_lock'));
      f.locked = true;
    },
    async $queryRaw(parts, ...values) {
      const sql = parts.join('?');
      if (sql.includes('followup_service_principal')) return f.principal ? [{ revision: '1' }] : [];
      assert.match(sql, /FOR NO KEY UPDATE/);
      assert.equal(f.locked, true);
      f.locked = false;
      assert.deepEqual(values, [workspaceId, mailboxId, address, leaseToken, 'Sent', 'threads']);
      return f.active && !f.revoked ? [{ id: mailboxId }] : [];
    },
  };
  const input = {
    actor, mailboxId, address, leaseToken, deadline: Date.now() + 60000, timeoutMs: 5000,
    credentials: { mailbox: 'INBOX' }, crypto: {}, mailLinks: {},
    prisma: { withWorkspace: async (ws, fn) => { assert.equal(ws, workspaceId); return fn(tx); } },
    fetch: client.fetchIncremental.bind(client),
    importMessage: async (transaction, { message, scope }) => {
      assert.equal(tx, transaction);
      assert.equal(scope, 'threads');
      assert.deepEqual(message.raw, header(message.uid));
      if (f.fail === message.uid) throw new Error('synthetic failure');
      if (message.uid === f.skip) return 'skipped';
      const key = message.uidValidity + ':' + message.uid;
      if (f.seen.includes(key)) return 'duplicate';
      f.seen.push(key);
      return 'imported';
    },
  };
  return Object.assign(f, { input, run: () => pollSentFolder(input) });
}

test('no Sent fetch without opt-in, active lease, distinct directory and known scope', async () => {
  for (const folder of [null, 'INBOX', 'INbox', 'Sent\nOther']) {
    const f = fixture();
    f.state.sentFolder = folder;
    if (folder) await assert.rejects(f.run()); else await f.run();
    assert.deepEqual(f.open, []);
  }
  const f = fixture();
  f.active = false;
  await f.run();
  f.active = true;
  f.state.sentScope = 'all';
  await assert.rejects(f.run());
  assert.deepEqual(f.open, []);
});

test('initial read is bounded by newest 100 and 14 days, 50 per pass, then incremental', async () => {
  const f = fixture(120);
  f.old = 21;
  f.skip = 23;
  await f.run();
  assert.equal(f.seen[0], '12:22');
  assert.equal(f.state.sentSkipped, 1);
  assert.equal(f.state.sentLastUid, 71n);
  assert.equal(f.state.sentHasMore, true);
  await f.run();
  assert.equal(f.state.sentImported, 98);
  assert.equal(f.state.sentHasMore, false);
  f.count++;
  await f.run();
  assert.equal(f.state.sentLastUid, 121n);
  assert.equal(f.state.sentImported, 99);
  assert.ok(f.state.sentLastPolledAt instanceof Date);
});

test('a missing header never falls back to body or acknowledges the failed UID', async () => {
  const f = fixture();
  f.missing = 2;
  await assert.rejects(f.run());
  assert.equal(f.state.sentLastUid, 1n);
  assert.equal(f.state.sentLastError, 'IMAP_SENT_HEADERS_UNAVAILABLE');
  assert.ok(f.state.sentCursorSince instanceof Date);
  f.missing = null;
  await f.run();
  assert.equal(f.state.sentLastUid, 3n);
  assert.equal(f.state.sentLastError, null);
  assert.equal(f.state.sentImported, 3);
});

test('first import failure persists retry anchor and paged cutoff', async () => {
  const f = fixture();
  f.fail = 1;
  await assert.rejects(f.run());
  assert.equal(f.state.sentLastUid, 0n);
  assert.ok(f.state.sentCursorSince instanceof Date);
  f.fail = null;
  f.count = 108;
  await f.run();
  assert.equal(f.seen[0], '12:1');
});

test('changing UIDVALIDITY resets progress without confusing same-number UIDs', async () => {
  const f = fixture();
  await f.run();
  f.generation++;
  f.count = 1;
  await f.run();
  assert.equal(f.state.sentLastUid, 1n);
  assert.equal(f.state.sentUidValidity, 13n);
  assert.equal(f.seen.at(-1), '13:1');
});

test('repair snapshot completes without rewinding live progress or chasing new arrivals', async () => {
  const f = fixture(100);
  Object.assign(f.state, { sentLastUid: 100n, sentUidValidity: f.generation, sentRepairAt: new Date() });
  await f.run();
  assert.equal(f.state.sentRepairUid, 50n);
  assert.equal(f.state.sentRepairThroughUid, 100n);
  assert.equal(f.state.sentLastUid, 100n);
  f.count = 190;
  await f.run();
  assert.equal(f.state.sentLastUid, 150n);
  assert.equal(f.state.sentHasMore, true);
  assert.equal(f.state.sentRepairAt, null);
  assert.ok(f.state.sentLastRepairAt instanceof Date);
  assert.equal(f.state.sentImported, 150);
  assert.equal(f.state.sentDuplicates, 0);
  await f.run();
  assert.equal(f.state.sentLastUid, 190n);
});

test('a repair finds missing records while counting repeated copies only as duplicates', async () => {
  const f = fixture();
  await f.run();
  f.seen.splice(1, 1);
  f.state.sentRepairAt = new Date();
  await f.run();
  assert.equal(f.state.sentDuplicates, 2);
  assert.equal(f.state.sentImported, 4);
  assert.equal(f.seen.length, 3);
});

test('no import on revoked lease, unexpected folder or inactive service actor', async () => {
  for (const patch of [{ revoked: true }, { path: 'Other' }, { principal: false }]) {
    const f = Object.assign(fixture(), patch);
    await assert.rejects(f.run());
    assert.deepEqual(f.seen, []);
  }
});

test('expired budget prevents additional mailbox network requests', async () => {
  const f = fixture();
  f.input.deadline = 0;
  await assert.rejects(f.run());
  assert.equal(f.state.sentLastError, 'IMAP_SENT_TIMEOUT');
  assert.deepEqual(f.open, []);
});

async function syncMailboxWithFailingSent(hasMore) {
  const f = fixture();
  const releases = [];
  const prisma = {
    ...f.input.prisma,
    async $queryRaw(parts,...values) {
      if (parts.join('?').includes('app_check_byo')) return [{ owned: true }];
      releases.push(values);
      return [{ updated: 1 }];
    },
  };
  const client = {
    async fetchIncremental(credentials) {
      if (credentials.mailbox === 'Sent') throw new Error('synthetic failure containing sensitive details');
      return { folder: 'INBOX', uidValidity: 8n, scanHighUid: 43n, messages: [], failedUids: [], hasMore };
    },
  };
  const poller = new OutreachImapPoller(prisma, {}, client, config, {
    enabled: true, decryptSecret: () => JSON.stringify({ authMode:'password', username:address }),
  }, undefined, { resolve: async () => actor }, {});
  poller.logger = { warn(){}, log(){} };
  const summary = { errors:0 };
  await poller.pollSingleMailbox({
    row: { id:mailboxId, workspace_id:workspaceId, address, imap_host:'imap.example.invalid', credentials_ciphertext:'mock' },
    leaseToken, nowMs:Date.now(), leaseUntilMs:Date.now()+60000, timeoutMs:5000, summary, trigger:'manual',
  });
  return { summary, releases, state: f.state };
}

test('INBOX backlog drains before Sent headers can be incorrectly acknowledged as unmatched', async () => {
  const { summary, releases, state } = await syncMailboxWithFailingSent(true);
  assert.equal(summary.errors, 0);
  assert.equal(state.sentLastPolledAt, undefined);
  assert.equal(state.sentLastUid, null);
  assert.equal(releases[0][8], 43n);
});

test('Sent failure is visible without failing the INBOX checkpoint or enabling global backoff', async () => {
  const { summary, releases, state } = await syncMailboxWithFailingSent(false);
  assert.equal(summary.errors, 1);
  assert.equal(state.sentLastError, 'IMAP_SENT_FAILED');
  assert.equal(releases.length, 1);
  assert.equal(releases[0][3], true);
  assert.equal(releases[0][8], 43n);
  assert.equal(releases[0][9], 'INBOX');
});
