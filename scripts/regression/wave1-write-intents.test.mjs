import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { PurchaseQuoteService } from '../../apps/server/dist/purchases/purchase-quote.service.js';
import { PostCommentsService } from '../../apps/server/dist/channels/engagement/post-comments.service.js';
import { optionalIdempotencyKey } from '../../apps/server/dist/shared/idempotency.service.js';

const actor = { workspaceId: randomUUID(), userId: randomUUID() };
const projectId = randomUUID();
const quote = {
  projectId, conversationId: randomUUID(), recipientBindingHash: 'a'.repeat(64),
  quantityTerms: { min: '1', unit: 'piece' }, priceTerms: { unitPrice: '12' }, currency: 'USD',
  incoterm: 'FOB', namedPlace: 'Shanghai', leadTimeTerms: { value: 10, unit: 'days', startEvent: 'deposit' },
  paymentTerms: 'T/T', validUntil: '2099-01-01T00:00:00Z',
};
const conflict = code => error => error.getStatus() === 409 && error.getResponse().error.code === code;

// Model transaction-scoped advisory locks with a per-key promise chain.
// No database, channel socket or external adapter is used.
function harness() {
  const locks = new Map();
  const records = new Map();
  const versions = [];
  const member = { id: randomUUID(), role: 'admin' };
  const project = { id: projectId, buyerId: randomUUID(), sellerCompanyId: randomUUID(),
    buyer: {}, ownerMembershipId: null, version: 1 };
  const id = ({ workspaceId, scope, key }) => JSON.stringify([workspaceId, scope, key]);
  const tx = {
    $queryRaw: async () => [{}],
    workspace: { findUnique: async () => ({ status: 'ACTIVE', purchaseMode: { mode: 'active' } }) },
    membership: { findFirst: async () => member },
    purchaseProject: { findFirst: async () => project, updateMany: async () => ({ count: 1 }) },
    purchaseLink: { findFirst: async () => ({ sourceId: 'source' }) },
    purchaseEvent: { create: async () => ({ id: randomUUID() }) },
    purchaseQuoteVersion: {
      findFirst: async ({ where }) => versions.find(v => Object.entries(where).every(([k, value]) => v[k] === value)),
      create: async ({ data }) => {
        versions.unshift({ id: randomUUID(), ...data });
        return versions[0];
      },
    },
    idempotencyRecord: {
      findUnique: async ({ where }) => records.get(id(where.workspaceId_scope_key)),
      create: async ({ data }) => {
        assert(!records.has(id(data)));
        records.set(id(data), data);
      },
      update: async ({ where, data }) => Object.assign(records.get(id(where.workspaceId_scope_key)), data),
      delete: async ({ where }) => records.delete(id(where.workspaceId_scope_key)),
    },
  };
  async function withWorkspace(workspace, run) {
    assert.equal(workspace, actor.workspaceId);
    const releases = [];
    try {
      return await run({ ...tx, async $executeRaw(sql, key) {
        if (!sql.join('').includes('pg_advisory_xact_lock(hashtextextended')) return;
        const before = locks.get(key);
        locks.set(key, new Promise(resolve => releases.push(resolve)));
        await before;
      } });
    } finally {
      releases.forEach(release => release());
    }
  }
  return { withWorkspace, records, versions, member };
}

test('optional header rejects malformed and duplicate keys', () => {
  assert.equal(optionalIdempotencyKey(undefined), undefined);
  assert.equal(optionalIdempotencyKey('short-key'), 'short-key');
  for (const value of ['', 'bad', 'valid-key, second-key', 'x'.repeat(129)]) {
    assert.throws(() => optionalIdempotencyKey(value), err => err.getStatus() === 400);
  }
});

test('P0-05 initial and revision replay, payload mismatch and revoked project access', async () => {
  const db = harness();
  const service = new PurchaseQuoteService(db, {});
  const create = (body, key) => service.createQuoteVersion(actor, body, key);
  const first = await create(quote, 'first-key');
  assert.equal(first.revision, 1);
  assert.deepEqual(await create(quote, 'first-key'), first);
  const next = { ...quote, quoteId: first.quoteId };
  const second = await create(next, 'second-key');
  assert.equal(second.revision, 2);
  assert.deepEqual(await create(next, 'second-key'), second);
  await assert.rejects(create({ ...quote, currency: 'EUR' }, 'first-key'), conflict('IDEMPOTENCY_KEY_REUSED'));
  db.member.role = 'member';
  await assert.rejects(create(quote, 'first-key'), err => err.getStatus() === 403);
  assert.equal(db.versions.length, 2);
});

test('P0-05 simultaneous same-key clients commit exactly one quote version', async () => {
  const db = harness();
  const service = new PurchaseQuoteService(db, {});
  const results = await Promise.all(Array.from({ length: 8 }, () => service.createQuoteVersion(actor, quote, 'same-key')));
  assert.equal(new Set(results.map(r => r.id)).size, 1);
  assert.equal(db.versions.length, 1);
  assert.equal(db.records.size, 1);
});

function comments(respond) {
  const db = harness();
  let calls = 0;
  const channel = { run: (ctx, write) => db.withWorkspace(ctx.workspaceId, tx => write({}, {}, tx)) };
  const repository = {
    getSyncTarget: async () => ({ provider: 'facebook', accountStatus: 'connected', upstreamPostId: 'post' }),
    getAccountDisplayName: async () => 'synthetic',
    insertLocalComment: async data => ({ id: randomUUID(), bodyText: data.bodyText }),
    writeAudit: async () => {},
  };
  const service = new PostCommentsService(repository, { createComment: async () => {
    assert.equal([...db.records.values()][0]?.responseStatus, 102);
    return respond(++calls);
  } }, channel);
  const taskId = randomUUID();
  return { send: (message = 'hello') => service.createComment(actor, taskId, { message }, 'comment-key'), calls: () => calls };
}

test('P0-06 lost response and pending replay never call Upload-Post twice', async () => {
  const { send, calls } = comments(() => { throw new Error('timeout'); });
  await assert.rejects(send(), conflict('COMMENT_DELIVERY_UNCERTAIN'));
  await assert.rejects(send(), conflict('COMMENT_DELIVERY_UNCERTAIN'));
  await assert.rejects(send('different'), conflict('IDEMPOTENCY_KEY_REUSED'));
  assert.equal(calls(), 1);
});

test('P0-06 in-flight and completed replay, definitive rejection releases registration', async () => {
  const deferred = Promise.withResolvers();
  const started = Promise.withResolvers();
  const { send, calls } = comments(() => { started.resolve(); return deferred.promise; });
  const first = send();
  await started.promise;
  await assert.rejects(send(), conflict('COMMENT_DELIVERY_UNCERTAIN'));
  deferred.resolve({ status: 201, body: { id: 'posted' } });
  const receipt = await first;
  assert.deepEqual(await send(), receipt);
  assert.equal(calls(), 1);
  const rejected = comments(n => n === 1 ? { status: 400, body: {}, rateLimit: {} } : { status: 201, body: { id: 'ok' } });
  await assert.rejects(rejected.send(), err => err.getStatus() === 400);
  await rejected.send('corrected');
  assert.equal(rejected.calls(), 2);
});
