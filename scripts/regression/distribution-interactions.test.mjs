import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { PostCommentsService } from '../../apps/server/dist/channels/engagement/post-comments.service.js';
import { UploadPostEngagementClient } from '../../apps/server/dist/channels/engagement/upload-post-engagement.client.js';
import { PostEngagementController } from '../../apps/server/dist/channels/engagement/post-engagement.controller.js';
import { IdempotencyInterceptor } from '../../apps/server/dist/shared/idempotency.interceptor.js';

const actor = { workspaceId: randomUUID(), userId: randomUUID() };
const taskId = randomUUID();
const commentId = randomUUID();
const unconfirmed = 'COMMENT_WRITE_UNCONFIRMED';

function fixture(provider = 'instagram') {
  const postId = provider === 'facebook' ? '11_22' : '22';
  const externalCommentId = provider === 'facebook' ? '22_33' : '33';
  const target = {
    workspaceId: actor.workspaceId, taskId, provider, channelAccountId: randomUUID(), accountStatus: 'connected',
    accountCapabilities: ['comments'], upstreamProfileUsername: 'test-profile', upstreamRequestId: 'req',
    upstreamPostId: postId, bindingRevision: 'rev', publication: { linkPostId: '22', conflict: false },
    facebookPageId: provider === 'facebook' ? '11' : null, isDeleted: false,
  };
  const comment = {
    taskId, provider, id: commentId, externalCommentId, parentExternalId: null, privateRepliedAt: null,
    isOwnComment: false, commentedAt: new Date(Date.now() - 120_000),
  };
  const calls = [];
  const access = [];
  const saved = [];
  const audits = [];
  const changes = [];
  const reserved = [];
  const settled = [];
  const locks = [];
  const entries = new Map();
  const key = randomUUID();
  const query = async (sql, params) => {
    const index = JSON.stringify(params.slice(0, 3));
    const row = entries.get(index);
    if (sql.includes('INSERT INTO channels.idempotency_records')) {
      if (row && (!params[5] || !row.expired)) return { rowCount: 0 };
      entries.set(index, { request_hash: params[3], result_summary: {} });
      return { rowCount: 1 };
    }
    if (sql.includes('SELECT request_hash, result_summary')) return { rows: row ? [row] : [] };
    if (row?.request_hash !== params[3] || row.result_summary.kind) return { rowCount: 0 };
    if (sql.includes('UPDATE channels.idempotency_records')) row.result_summary = JSON.parse(params[5]);
    else if (sql.includes('DELETE FROM channels.idempotency_records')) entries.delete(index);
    else assert.fail('unexpected query');
    return { rowCount: 1 };
  };
  let db;
  const run = async (_, fn, options) => {
    access.push(options.requireAdmin);
    db = { tx: access.length, query };
    const before = structuredClone(entries);
    try { return await fn(db); } catch (err) {
      entries.clear();
      for (const item of before) entries.set(...item);
      throw err;
    } finally { db = null; }
  };
  const repo = {
    getSyncTarget: async (_, __, tx, lock) => {
      locks.push([db === tx, lock]);
      return structuredClone(target);
    },
    getCommentById: async (_, __, ___, tx, lock) => {
      locks.push([db === tx, lock]);
      return structuredClone(comment);
    },
    reserveQuota: async (scope, units, limit, tx) => {
      assert.equal(tx, db);
      reserved.push({ scope, units, limit });
      return true;
    },
    settleQuota: async (...args) => { settled.push(args); },
    getAccountDisplayName: async () => 'Owner',
    insertLocalComment: async row => {
      const result = { ...row, id: randomUUID(), isOwnComment: true };
      saved.push(result);
      return result;
    },
    getStoredCommentById: async (_, __, id) => saved.find(c => c.id === id),
    markPrivateReplied: async () => {
      saved.push('dm');
      comment.privateRepliedAt = '2026-01-01T00:00:00Z';
      return comment.privateRepliedAt;
    },
    applyCommentActionLocal: async (_, __, ___, verb) => { saved.push(verb); return comment; },
    updatePostCommentsEnabledLocal: async (_, __, enabled) => { saved.push(enabled); return true; },
    softDeleteCommentLocal: async () => { saved.push('deleted'); return true; },
    writeAudit: async (...args) => audits.push(args),
  };
  const wire = { respond: () => Response.json({ success: true, id: '44' }) };
  const client = new UploadPostEngagementClient('https://mock.invalid', 'test-only', async (url, init) => {
    calls.push({ inTransaction: !!db, path: url.pathname, method: init.method, signal: init.signal, body: JSON.parse(init.body) });
    return wire.respond();
  });
  const service = new PostCommentsService(repo, client, { run }, { task: (...args) => changes.push(args) });
  return {
    target, comment, repo, wire, calls, access, locks, saved, audits, changes, reserved, settled,
    key, entries, service,
    create: () => service.createComment(actor, taskId, { message: 'test' }, key),
    reply: () => service.createComment(actor, taskId, { message: 'test', parentCommentId: commentId }, key),
    dm: () => service.sendPrivateReply(actor, taskId, commentId, { message: 'test' }, key),
    hide: () => service.actOnComment(actor, taskId, commentId, { action: 'hide' }),
    like: () => service.actOnComment(actor, taskId, commentId, { action: 'like' }),
    settings: () => service.updateCommentSettings(actor, taskId, { enabled: false }),
    delete: () => service.deleteComment(actor, taskId, commentId),
  };
}

function errorCode(code) {
  return e => e.getResponse?.().error?.code === code && e.getStatus() >= 400;
}

function noCommit(f, calls = 1) {
  assert.equal(f.calls.length, calls);
  assert.deepEqual(f.saved, []);
  assert.deepEqual(f.audits, []);
  assert.deepEqual(f.changes, []);
}

const receipts = {
  create: { success: true, id: '44' },
  reply: { success: true, id: '44' },
  dm: { success: true, recipient_id: '55', message_id: 'msg' },
  hide: { success: true, platform: 'instagram', action: 'hide', comment_id: '33' },
  settings: { success: true, action: 'disable_comments', post_id: '22' },
  delete: { success: true, message: 'Comment deleted successfully' },
};

test('each interaction uses two short locked transactions and one external call, preserving role checks', async () => {
  for (const [op, body] of Object.entries(receipts)) {
    const f = fixture();
    f.wire.respond = () => Response.json(body);
    const result = await f[op]();
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].inTransaction, false);
    assert.ok(f.calls[0].signal instanceof AbortSignal);
    const admin = ['settings', 'delete', 'hide'].includes(op);
    assert.deepEqual(f.access, [admin, admin]);
    assert.equal(f.locks.length, ['create', 'settings'].includes(op) ? 2 : 4);
    assert.ok(f.locks.every(([tx, lock]) => tx && lock));
    assert.equal(f.saved.length, 1);
    assert.equal(f.audits[0][4], 'OK');
    assert.deepEqual(f.changes, [[actor.workspaceId, taskId]]);
    assert.equal(f.reserved.length, ['reply', 'dm'].includes(op) ? 1 : 0);
    if (op === 'dm') assert.equal(result.messageId, 'msg');
    if (op === 'settings') assert.equal(result.commentsEnabled, false);
    if (op === 'delete') assert.equal(f.calls[0].method, 'DELETE');
  }
});

test('TikTok uses both IDs, keeps its nested ID as a string and signals delayed indexing', async () => {
  const f = fixture('tiktok');
  const id = '7401234567890777111';
  f.wire.respond = () => Response.json({ success: true, platform: 'tiktok', result: { comment_id: id } });
  const { comment, delayedIndexHint } = await f.reply();
  assert.equal(comment.externalCommentId, id);
  assert.equal(delayedIndexHint, true);
  assert.deepEqual(f.calls[0].body, { platform: 'tiktok', user: 'test-profile', message: 'test', post_id: '22', comment_id: '33' });
});

test('Facebook replies select only the comment, hide and delete retain the Page-qualified post', async () => {
  const f = fixture('facebook');
  f.wire.respond = () => Response.json({ success: true, id: '22_44' }, { status: 201 });
  await f.reply();
  assert.equal(f.calls[0].body.comment_id, '22_33');
  assert.equal('post_id' in f.calls[0].body, false);
  f.wire.respond = () => Response.json({ success: true, action: 'hide', comment_id: '22_33' });
  await f.hide();
  f.wire.respond = () => new Response(null, { status: 204 });
  await f.delete();
  assert.deepEqual(f.calls.slice(1).map(c => c.body.post_id), ['11_22', '11_22']);
});

test('empty, malformed, negative, cached and contradictory responses never commit or retry', async () => {
  for (const [op, receipt] of Object.entries(receipts)) {
    for (const [expected, respond] of [
      [unconfirmed, () => new Response(null)],
      [unconfirmed, () => new Response('broken', { status: 201 })],
      [unconfirmed, () => Response.json({ ...receipt, success: 'true' })],
      ['UPSTREAM_REQUEST_FAILED', () => Response.json({ success: false, error: 'refused' })],
      [unconfirmed, () => Response.json({ ...receipt, error: 'conflict' })],
      [unconfirmed, () => Response.json({ ...receipt, data: { success: false } })],
      [unconfirmed, () => Response.json({ ...receipt, status: 'failed' })],
      [unconfirmed, () => Response.json({ ...receipt, success: false, user: 'other' })],
      [unconfirmed, () => Response.json(receipt, { status: 400 })],
      [unconfirmed, () => Response.json({ ...receipt, post_id: '99' })],
      [unconfirmed, () => Response.json({ ...receipt, platform: 'x' })],
      [unconfirmed, () => Response.json({ ...receipt, result: { user: 'other' } })],
      [unconfirmed, () => Response.json(receipt, { headers: { age: '10' } })],
      [unconfirmed, () => Response.json(receipt, { status: 202 })],
      [unconfirmed, () => Response.json({}, { status: 503 })],
      [unconfirmed, () => { throw new DOMException('aborted', 'AbortError'); }],
    ]) {
      const f = fixture();
      f.wire.respond = respond;
      await assert.rejects(f[op](), errorCode(expected));
      noCommit(f);
      if (expected === unconfirmed) assert.equal(f.settled.length, 0);
    }
  }
});

test('a positive flag alone cannot mint a comment ID, message ID or action acknowledgement', async () => {
  for (const [op, extra] of [
    ['create', {}], ['create', { id: 'local:fake' }], ['create', { id: Number.MAX_SAFE_INTEGER + 1 }],
    ['reply', { id: '33' }], ['reply', { id: '44', result: { comment_id: '45' } }],
    ['reply', { id: '44', parent_comment_id: '45' }], ['dm', {}], ['dm', { message_id: 'msg', comment_id: '99' }],
    ['hide', {}], ['hide', { action: 'unhide', comment_id: '33' }], ['hide', { action: 'hide', comment_id: '99' }],
    ['settings', {}], ['settings', { action: 'disable_comments', comments_enabled: true }],
    ['settings', { action: 'enable_comments' }], ['delete', { deleted_id: '99' }], ['delete', { deleted: false }],
  ]) {
    const f = fixture();
    f.wire.respond = () => Response.json({ success: true, ...extra });
    await assert.rejects(f[op](), errorCode(unconfirmed));
    noCommit(f);
  }
});

test('reject invalid targets before reserving quota or contacting Upload-Post', async () => {
  for (const op of Object.keys(receipts)) {
    const f = fixture();
    f.target.upstreamPostId = null;
    await assert.rejects(f[op](), errorCode('UPSTREAM_POST_ID_MISSING'));
    noCommit(f, 0);
    assert.equal(f.reserved.length, 0);
    if (op === 'create' || op === 'settings') continue;
    f.target.upstreamPostId = '22';
    f.comment.externalCommentId = 'local:' + randomUUID();
    await assert.rejects(f[op](), errorCode('COMMENT_NOT_SYNCED'));
    noCommit(f, 0);
    assert.equal(f.reserved.length, 0);
  }
  for (const [provider, op, details, code] of [
    ['instagram', 'dm', { privateRepliedAt: new Date().toISOString() }, 'PRIVATE_REPLY_ALREADY_SENT'],
    ['instagram', 'dm', { isOwnComment: true }, 'PRIVATE_REPLY_UNSUPPORTED'],
    ['instagram', 'dm', { commentedAt: new Date(Date.now() - 7 * 86400000) }, 'PRIVATE_REPLY_WINDOW_EXPIRED'],
    ['instagram', 'dm', { commentedAt: new Date(Date.now() + 86400000) }, 'PRIVATE_REPLY_WINDOW_EXPIRED'],
    ['instagram', 'dm', { provider: 'facebook' }, 'COMMENT_NOT_FOUND'],
    ['tiktok', 'delete', {}, 'COMMENT_ACTION_UNSUPPORTED'],
    ['x', 'delete', {}, 'COMMENT_ACTION_UNSUPPORTED'],
  ]) {
    const f = fixture(provider);
    Object.assign(f.comment, details);
    await assert.rejects(f[op](), errorCode(code));
    noCommit(f, 0);
    assert.equal(f.reserved.length, 0);
  }
});

test('binding, post or comment changes during the outbound call cancel all writebacks', async () => {
  for (const [op, receipt] of Object.entries(receipts)) {
    const changes = [
      f => { f.target.bindingRevision = 'changed'; }, f => { f.target.channelAccountId = randomUUID(); },
      f => { f.target.isDeleted = true; }, f => { f.target.accountStatus = 'disabled'; },
      f => { f.target.upstreamPostId = '99'; }, f => { f.target.upstreamRequestId = 'different'; },
      f => { f.target.upstreamProfileUsername = 'other'; }, f => { f.target.publication.linkPostId = 'changed'; },
      f => { f.repo.getSyncTarget = async () => null; },
    ];
    if (!['create', 'settings'].includes(op)) {
      changes.push(f => { f.comment.externalCommentId = '99'; }, f => { f.repo.getCommentById = async () => null; });
    }
    for (const change of changes) {
      const f = fixture();
      f.wire.respond = () => { change(f); return Response.json(receipt); };
      await assert.rejects(f[op](), errorCode(unconfirmed));
      noCommit(f);
      assert.equal(f.access.length, 2);
      assert.equal(f.settled.length, 0);
    }
  }
});

test('failed local persistence does not fabricate acknowledgement, timestamp or OK audit', async () => {
  for (const [op, method] of [
    ['dm', 'markPrivateReplied'], ['hide', 'applyCommentActionLocal'], ['settings', 'updatePostCommentsEnabledLocal'],
    ['delete', 'softDeleteCommentLocal'], ['reply', 'insertLocalComment'],
  ]) {
    const f = fixture();
    f.wire.respond = () => Response.json(receipts[op]);
    f.repo[method] = async () => null;
    await assert.rejects(f[op](), errorCode(unconfirmed));
    noCommit(f);
  }
});

test('Instagram attempts count, explicit X refusal refunds, uncertainty retains the reservation', async () => {
  const ig = fixture();
  ig.wire.respond = () => Response.json({ success: false, daily_dm_limit: 100 }, { status: 429 });
  await assert.rejects(ig.dm(), errorCode('INSTAGRAM_DAILY_WRITE_LIMIT'));
  assert.equal(ig.settled[0][2], 1);
  assert.ok(ig.settled[0][4] instanceof Date);
  noCommit(ig);
  const x = fixture('x');
  x.wire.respond = () => Response.json({ success: false, error_code: 'x_daily_write_limit' }, { status: 429 });
  await assert.rejects(x.reply(), errorCode('X_DAILY_WRITE_LIMIT'));
  assert.equal(x.settled[0][2], 0);
  assert.ok(x.settled[0][4] instanceof Date);
  noCommit(x);
  const like = fixture('x');
  like.wire.respond = () => Response.json({ success: true, action: 'like', comment_id: '33' });
  await like.like();
  assert.deepEqual(like.access, [false, false]);
  assert.equal(like.reserved.length, 0);
  const blocked = fixture();
  blocked.repo.reserveQuota = async () => false;
  await assert.rejects(blocked.dm(), errorCode('INSTAGRAM_DAILY_WRITE_LIMIT'));
  noCommit(blocked, 0);
});

test('controller requires client keys, bypasses global body caching and replays successful sends', async () => {
  for (const op of ['create', 'dm']) {
    const f = fixture();
    f.wire.respond = () => Response.json(receipts[op]);
    const controller = new PostEngagementController(null, f.service);
    const req = { tenant: actor, get: () => undefined };
    const handler = op === 'create' ? controller.createComment : controller.sendPrivateReply;
    const invoke = (key, message = 'test') => op === 'create'
      ? controller.createComment(req, taskId, { message }, key)
      : controller.sendPrivateReply(req, taskId, commentId, { message }, key);
    const interceptor = new IdempotencyInterceptor({}, { get: Reflect.getMetadata }, {});
    assert.equal(interceptor.intercept({ getHandler: () => handler }, { handle: () => 'route' }), 'route');
    await assert.rejects(invoke(undefined), errorCode('IDEMPOTENCY_KEY_REQUIRED'));
    await assert.rejects(invoke('bad'), errorCode('IDEMPOTENCY_KEY_INVALID'));
    noCommit(f, 0);
    const first = await invoke(f.key);
    assert.deepEqual(await invoke(f.key), first);
    await assert.rejects(invoke(f.key, 'changed'), errorCode(op === 'create' ? 'IDEMPOTENCY_KEY_REUSED' : 'PRIVATE_REPLY_ALREADY_SENT'));
    assert.equal(f.calls.length, 1);
    assert.equal(f.saved.length, 1);
    assert.equal(f.changes.length, 1);
    assert.equal(f.audits.length, 1);
    assert.equal(f.reserved.length, op === 'create' ? 0 : 1);
    const stored = JSON.stringify([...f.entries]);
    assert.equal(stored.includes('test'), false);
    assert.equal(stored.includes(f.key), false);
  }
});

test('a pending send blocks concurrent submissions, even another member replying privately', async () => {
  for (const op of ['create', 'reply', 'dm']) {
    const f = fixture();
    const started = Promise.withResolvers();
    const pending = Promise.withResolvers();
    f.wire.respond = () => { started.resolve(); return pending.promise; };
    const first = f[op]();
    await started.promise;
    await assert.rejects(f[op](), errorCode(unconfirmed));
    if (op === 'dm') {
      const member = { ...actor, userId: randomUUID() };
      await assert.rejects(f.service.sendPrivateReply(member, taskId, commentId, { message: 'other' }, randomUUID()), errorCode(unconfirmed));
    }
    assert.equal(f.calls.length, 1);
    pending.resolve(Response.json(receipts[op]));
    const result = await first;
    assert.deepEqual(await f[op](), result);
    assert.equal(f.calls.length, 1);
    assert.equal(f.saved.length, 1);
  }
});

test('lost responses and failed commits keep the reservation, definitive refusals allow a retry', async () => {
  for (const op of ['create', 'reply', 'dm']) {
    for (const failure of ['transport', 'empty', 'contradiction', 'persistence']) {
      const f = fixture();
      f.wire.respond = () => {
        if (failure === 'transport') throw new Error('connection lost');
        if (failure === 'empty') return new Response(null);
        if (failure === 'contradiction') return Response.json({ ...receipts[op], success: false });
        f.repo.writeAudit = async () => { throw new Error('commit failed'); };
        return Response.json(receipts[op]);
      };
      await assert.rejects(f[op](), errorCode(unconfirmed));
      await assert.rejects(f[op](), errorCode(unconfirmed));
      assert.equal(f.calls.length, 1);
      assert.equal(f.changes.length, 0);
      assert.equal(f.entries.size, op === 'dm' ? 1 : 2);
      assert.deepEqual([...f.entries.values()][0].result_summary, {});
    }
    const f = fixture();
    f.wire.respond = () => Response.json({ success: false }, { status: 400 });
    await assert.rejects(f[op](), errorCode('UPSTREAM_REQUEST_FAILED'));
    assert.equal(f.entries.size, 0);
    f.wire.respond = () => Response.json(receipts[op]);
    await f[op]();
    assert.equal(f.calls.length, 2);
    assert.equal(f.saved.length, 1);
  }
});

test('denied quota releases the transaction, while a completed comment cannot replay against another target', async () => {
  const f = fixture();
  f.repo.reserveQuota = async () => false;
  await assert.rejects(f.reply(), errorCode('INSTAGRAM_DAILY_WRITE_LIMIT'));
  assert.equal(f.entries.size, 0);
  f.repo.reserveQuota = async () => true;
  await f.reply();
  f.target.upstreamPostId = '999';
  await assert.rejects(f.reply(), errorCode('IDEMPOTENCY_KEY_REUSED'));
  f.target.upstreamPostId = '22';
  f.repo.getStoredCommentById = async () => null;
  await assert.rejects(f.reply(), errorCode(unconfirmed));
  assert.equal(f.calls.length, 1);
});

test('accepted, pending and nested positive evidence never release a refused send', async () => {
  for (const [op, body] of [
    ['create', { status: 'pending' }],
    ['create', { result: { comment: { id: '44', success: true } } }],
    ['create', { data: { results: [{ state: 'accepted' }] } }],
    ['create', { result: { request_id: 'remote' } }],
    ['create', { metadata: { payload: [{ accepted: true }] } }],
    ['create', { ok: true }],
    ['create', { status: ' completed ' }],
    ['dm', { status: 'processing' }],
    ['dm', { accepted: true }],
    ['dm', { result: { data: { message_id: 'received' } } }],
  ]) {
    const f = fixture();
    f.wire.respond = () => Response.json({ success: false, ...body });
    await assert.rejects(f[op](), errorCode(unconfirmed));
    await assert.rejects(f[op](), errorCode(unconfirmed));
    noCommit(f);
    assert.equal(f.settled.length, 0);
  }
});

test('contradictory action state, nested target, and incomplete success cannot write locally', async () => {
  for (const [op, extra] of [
    ['hide', { is_hidden: false }],
    ['hide', { data: { comment: { hidden: false } } }],
    ['create', { status: 'processing' }],
    ['create', { status: 'deleted' }],
    ['delete', { comment: { id: '77' } }],
    ['delete', { data: { result: { comment: { id: '77' } } } }],
    ['delete', { result: { deleted: false } }],
    ['settings', { data: { comments_enabled: true } }],
    ['dm', { state: 'queued' }],
  ]) {
    const f = fixture();
    f.wire.respond = () => Response.json({ ...receipts[op], ...extra });
    await assert.rejects(f[op](), errorCode(unconfirmed));
    noCommit(f);
  }
  const x = fixture('x');
  x.wire.respond = () => Response.json({ success: true, action: 'like', comment_id: '33', is_liked_by_account: false });
  await assert.rejects(x.like(), errorCode(unconfirmed));
  noCommit(x);
});

test('overlapping settings, opposite actions and delete cannot overtake one another', async () => {
  for (const op of ['settings', 'hide']) {
    const f = fixture();
    const started = Promise.withResolvers();
    const pending = Promise.withResolvers();
    f.wire.respond = () => { started.resolve(); return pending.promise; };
    const first = f[op]();
    await started.promise;
    const next = op === 'settings' ? () => f.service.updateCommentSettings(actor, taskId, { enabled: true })
      : () => f.service.actOnComment(actor, taskId, commentId, { action: 'unhide' });
    await assert.rejects(next(), errorCode('COMMENT_WRITE_IN_PROGRESS'));
    if (op === 'hide') await assert.rejects(f.delete(), errorCode('COMMENT_WRITE_IN_PROGRESS'));
    noCommit(f);
    pending.resolve(Response.json(receipts[op]));
    await first;
    f.wire.respond = () => Response.json({ ...receipts[op], action: op === 'settings' ? 'enable_comments' : 'unhide' });
    await next();
    assert.deepEqual(f.saved, op === 'settings' ? [false, true] : ['hide', 'unhide']);
    assert.equal(f.calls.length, 2);
    assert.equal(f.audits.length, 2);
    assert.equal(f.entries.size, 0);
  }
});

test('an expired action can be taken over, and its late receipt cannot overwrite the newer state', async () => {
  const f = fixture();
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  f.wire.respond = () => { started.resolve(); return pending.promise; };
  const first = f.settings();
  await started.promise;
  for (const row of f.entries.values()) row.expired = true;
  f.wire.respond = () => Response.json({ success: true, action: 'enable_comments', post_id: '22' });
  await f.service.updateCommentSettings(actor, taskId, { enabled: true });
  pending.resolve(Response.json(receipts.settings));
  await assert.rejects(first, errorCode(unconfirmed));
  assert.deepEqual(f.saved, [true]);
  assert.equal(f.audits.length, 1);
});

test('same actor and content stay protected across key changes until confirmation or the content window expires', async () => {
  for (const op of ['reply', 'create']) {
    const f = fixture();
    const send = (message, key = randomUUID()) => f.service.createComment(actor, taskId,
      { message, ...(op === 'reply' ? { parentCommentId: commentId } : {}) }, key);
    f.wire.respond = () => new Response(null);
    await assert.rejects(f[op](), errorCode(unconfirmed));
    await assert.rejects(send('  test  '), errorCode('COMMENT_DUPLICATE_UNCONFIRMED'));
    noCommit(f);
    f.wire.respond = () => Response.json(receipts[op]);
    await send('different');
    for (const [index, row] of f.entries) {
      if (index.includes('pending_comment')) row.expired = true;
    }
    await assert.rejects(f[op](), errorCode(unconfirmed));
    await send('test');
    await send('test');
    await assert.rejects(f[op](), errorCode(unconfirmed));
    assert.equal(f.calls.length, 4);
    assert.equal(f.saved.length, 3);
  }
});

test('reply receipts check nested Facebook parents, X reply references and private recipients', async () => {
  for (const [provider, op, receipt] of [
    ['facebook', 'reply', wrong => ({ comment: { id: '22_44', parent: { id: wrong ? '22_77' : '22_33' } } })],
    ['x', 'reply', wrong => ({ id: '44', in_reply_to_status_id: wrong ? '77' : '33' })],
    ['instagram', 'dm', wrong => ({ message_id: 'msg', recipient_id: '55', result: { recipient_id: wrong ? '99' : '55' } })],
  ]) {
    for (const wrong of [true, false]) {
      const f = fixture(provider);
      f.wire.respond = () => Response.json({ success: true, ...receipt(wrong) });
      if (wrong) {
        await assert.rejects(f[op](), errorCode(unconfirmed));
        noCommit(f);
      } else {
        await f[op]();
        assert.equal(f.audits.length, 1);
      }
    }
  }
});
