// Run after the server build. No production mailbox, database or dispatch adapter is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { applySentFollowup, answeredSequenceIds } from '../../apps/server/dist/outreach/sent-followup.js';
import { ManualReplyStore } from '../../apps/server/dist/outreach/manual-reply.store.js';
import { ManualReplyService, manualReplyFreezeDigest } from '../../apps/server/dist/outreach/manual-reply.service.js';
const id = (n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const t = { workspaceId: id(1), userId: id(2), role: 'admin' },
  from = 'test@example.invalid',
  to = 'buyer@example.invalid';
const ws = t.workspaceId;
const now = new Date('2026-12-10T20:00:00.000Z'),
  older = new Date(+now - 1000),
  later = new Date(+now + 1000);
const link = {
  workspaceId: ws,
  mailboxId: id(13),
  threadId: id(12),
  replyId: id(10),
  sourceSendId: id(14),
  sentAt: now,
};
const eq = (row, where) =>
  Object.entries(where).every(([k, v]) => {
    if (k === 'AND') return v.every((c) => eq(row, c));
    if (k === 'OR') return v.some((c) => eq(row, c));
    if (v?.in) return v.in.includes(row[k]);
    if (v?.gt) return row[k] > v.gt;
    if (v?.lte) return row[k] && row[k] <= v.lte;
    if (v?.none) return !row[k].length;
    if (v && typeof v === 'object') return row[k] != null && eq(row[k], v);
    return row[k] === v;
  });
function dbCase() {
  const reply = {
    workspaceId: ws,
    id: link.replyId,
    recipientEmail: to,
    kind: 'REPLY',
    followupMessage: { mailboxId: link.mailboxId, threadId: link.threadId },
    receivedAt: later,
    contactRef: id(16),
  };
  const send = { id: link.sourceSendId, draftId: id(15), workspaceId: ws };
  const batch = { purpose: 'ORDINARY', status: 'QUEUED', campaignId: id(81) },
    followupTouch = { engagementId: id(82) };
  const origin = {
    workspaceId: ws,
    id: id(15),
    batchId: id(20),
    contactRef: reply.contactRef,
    purpose: 'ORDINARY',
    recipientEmail: to,
    contactPointId: id(17),
    batch,
    followupTouch,
    status: 'SENT',
    approvedAt: older,
    createdAt: older,
    contactReplyStopId: null,
  };
  const draft = { ...origin, id: id(55), batchId: id(56), recipientEmail: to.toUpperCase(), status: 'APPROVED' };
  const drafts = [origin, draft];
  const manual = {
    workspaceId: ws,
    id: id(70),
    purpose: 'MANUAL_REPLY',
    manualReplyId: link.replyId,
    status: 'QUEUED',
    sends: [],
    authorizationId: id(71),
  };
  const auth = { workspaceId: ws, id: id(71), purpose: 'MANUAL_REPLY', state: 'ISSUED', uses: 0 };
  const job = { workspaceId: ws, draftId: draft.id, purpose: 'ORDINARY', state: 'PENDING' };
  const manualJob = { workspaceId: ws, batchId: manual.id, purpose: 'MANUAL_REPLY', state: 'PENDING' };
  const calls = [];
  function table(rows) {
    function update({ where, data }) {
      const hits = rows.filter((r) => eq(r, where));
      hits.forEach((x) => Object.assign(x, data));
      return hits;
    }
    return {
      findFirst: async ({ where }) => rows.find((r) => eq(r, where)),
      findMany: async ({ where, select, take = rows.length }) =>
        rows
          .filter((r) => eq(r, where))
          .slice(0, take)
          .map((r) => Object.fromEntries(Object.keys(select).map((k) => [k, r[k]]))),
      updateManyAndReturn: async (a) => update(a),
      updateMany: async (a) => ({ count: update(a).length }),
    };
  }
  const tx = {
    outreachReply: table([reply]),
    outreachSend: table([send]),
    outreachBatch: table([manual]),
    outreachDraft: table(drafts),
    outreachSendJob: table([job, manualJob]),
    campaignExecutionAuthorization: table([auth]),
    $executeRaw: async (s) => calls.push(s),
  };
  const crypto = {
    decryptField: (w, val, p) => {
      assert.equal(ws, w);
      assert.ok(['outreach_draft.recipient_email', 'outreach_reply.recipient_email'].includes(p));
      return val;
    },
  };
  return {
    run: (over) => applySentFollowup(tx, { ...link, ...over }, crypto),
    origin,
    reply,
    draft,
    drafts,
    job,
    manualJob,
    auth,
    manual,
    calls,
  };
}
test('S01 delayed inbound import, exact ordinary follow-up and queued manual reply stop; repeated application is idempotent', async () => {
  const f = dbCase();
  await f.run();
  await f.run();
  assert.equal(f.draft.contactReplyStopId, link.replyId);
  assert.equal(f.job.state, 'CANCELLED');
  assert.equal(f.manualJob.lastError, 'EXTERNAL_REPLY_SENT');
  assert.equal(f.auth.state, 'REVOKED');
  assert.equal(f.origin.status, 'SENT');
  assert.equal(f.origin.contactReplyStopId, null);
});
for (const k of ['replyId', 'mailboxId', 'workspaceId', 'threadId'])
  test('S02 foreign ' + k + ' cannot suppress sends', async () => {
    const f = dbCase();
    await f.run({ [k]: id(99) });
    assert.equal(f.job.state, 'PENDING');
    assert.equal(f.manualJob.state, 'PENDING');
    assert.equal(f.calls.length, 0);
  });
test('S03 no direct reply or no origin prevents ordinary stop', async () => {
  const f = dbCase();
  await f.run({ replyId: null });
  assert.equal(f.manualJob.state, 'PENDING');
  await f.run({ sourceSendId: null });
  assert.equal(f.job.state, 'PENDING');
  assert.equal(f.manualJob.state, 'CANCELLED');
});
for (const [key, patch] of Object.entries({
  otherAddress: { recipientEmail: 'another@example.invalid' },
  otherEngagement: { followupTouch: { engagementId: id(83) } },
  otherPoint: { contactPointId: id(19) },
  otherContact: { contactRef: id(18) },
  otherWorkspace: { workspaceId: id(5) },
  newApproval: { approvedAt: later },
  newDraft: { createdAt: later },
  sent: { status: 'SENT' },
  previousStop: { contactReplyStopId: id(99) },
}))
  test('S04 preserve ' + key, async () => {
    const f = dbCase();
    Object.assign(f.draft, patch);
    await f.run();
    assert.notEqual(f.draft.contactReplyStopId, link.replyId);
    assert.equal(f.job.state, 'PENDING');
  });
test('S05 no campaign fallback across engagements; legacy same-campaign match accepted', async () => {
  const f = dbCase();
  f.origin.followupTouch = null;
  await f.run();
  assert.equal(f.job.state, 'PENDING');
  f.draft.followupTouch = null;
  await f.run();
  assert.equal(f.job.state, 'CANCELLED');
});
test('S06 pending work only, preserve claimed attempts and consumed authorization', async () => {
  const f = dbCase();
  f.job.state = 'CLAIMED';
  f.manualJob.state = 'CLAIMED';
  f.auth.uses = 1;
  await f.run();
  assert.equal(f.job.state, 'CLAIMED');
  assert.equal(f.manualJob.state, 'CLAIMED');
  assert.equal(f.auth.state, 'ISSUED');
  assert.equal(f.draft.contactReplyStopId, link.replyId);
});
test('S07 no cancellation on reserved send or different manual parent', async () => {
  for (const changes of [{ sends: [{ deliveryState: 'UNCONFIRMED' }] }, { manualReplyId: id(9) }]) {
    const f = dbCase();
    Object.assign(f.manual, changes);
    await f.run();
    assert.equal(f.manualJob.state, 'PENDING');
    assert.equal(f.auth.state, 'ISSUED');
  }
});
test('S08 newest matching T1 reviewKey+contact after plan creation only; SQLite SQL adapter', async () => {
  const db = new DatabaseSync(':memory:');
  db.function('clock_timestamp', () => 20);
  db.exec(`
    ATTACH DATABASE ':memory:' AS public;
    CREATE TABLE public.audit_log(id text, workspace_id text, action text, target text, detail text, at integer, realm text);
    CREATE TABLE public.outreach_reply(workspace_id text,id text,contact_ref text,kind text);
    CREATE TABLE public.outreach_sent_record(workspace_id text,reply_id text,recipient_key text,sent_at integer,kind text,anchor_id text);
    CREATE TABLE public.followup_message(workspace_id text,id text,erased_at integer,erasure_hold_at integer,retention_until integer);
  `);
  for (const [uid, key, ref, date] of [
    [1, 'a', 'one', 10],
    [2, 'b', 'one', 10],
    [3, 'a', 'two', 10],
    [4, 'a', 'one', 20],
    [5, 'a', 'one', 10],
  ]) {
    db.prepare('insert into public.audit_log values(?,?,?,?,?,?,?)').run(
      id(uid),
      ws,
      'outreach.t1.sequence',
      ref,
      JSON.stringify({ reviewKey: key }),
      date,
      'tenant',
    );
  }
  db.prepare('insert into public.outreach_reply values(?,?,?,?)').run(ws, 'r', 'one', 'REPLY');
  db.prepare('insert into public.outreach_sent_record values(?,?,?,?,?,?)').run(ws, 'r', 'a', 15, 'reply', 'anchor');
  db.prepare('insert into public.outreach_sent_record values(?,?,?,?,?,?)').run(ws, 'r', 'b', 15, 'outbound', 'anchor');
  db.prepare('insert into public.outreach_sent_record values(?,?,?,?,?,?)').run(id(97), 'r', 'b', 15, 'reply', 'anchor');
  const insertAnchor = db.prepare('insert into public.followup_message values(?,?,?,?,?)');
  insertAnchor.run(id(97), 'anchor', null, null, null);
  insertAnchor.run(ws, 'unrelated', null, null, null);
  insertAnchor.run(ws, 'anchor', null, null, null);
  const matchingPlans = () => answeredSequenceIds(
    {
      $queryRaw: async (parts, w, ids) => {
        const sql = parts
          .join('?')
          .replace('::uuid', '')
          .replace('=ANY(?::uuid[])', ' IN (SELECT value FROM json_each(?))')
          .replace('::text', '')
          .replace(" AT TIME ZONE 'UTC'", '');
        return db.prepare(sql).all(w, JSON.stringify(ids));
      },
    },
    ws,
    [1, 2, 3, 4].map(id),
  );
  assert.deepEqual([...(await matchingPlans())], [id(1)]);
  const setAnchor = db.prepare(
    'update public.followup_message set erased_at=?, erasure_hold_at=?, retention_until=? where workspace_id=? and id=?',
  );
  for (const [erased, hold, until, visible] of [
    [10, null, null, false],
    [null, 10, null, false],
    [null, null, 19, false],
    [null, null, 20, false],
    [null, null, 21, true],
  ]) {
    setAnchor.run(erased, hold, until, ws, 'anchor');
    assert.deepEqual([...(await matchingPlans())], visible ? [id(1)] : []);
  }
  db.close();
});
const src = {
  replyId: id(10),
  messageId: id(11),
  threadId: id(12),
  mailboxId: id(13),
  sendId: id(14),
  draftId: id(15),
  contactRef: id(16),
  contactPointId: id(17),
  countryCode: 'MY',
  from,
  to,
  subject: 'Panels',
  parentMessageId: 'request@example.invalid',
  references: ['prior@example.invalid', 'request@example.invalid'],
  text: 'Please send an offer.',
};
function manualFixture() {
  const policy = {
    enabled: true,
    hold: null,
    preflight: { ok: true },
    source: { ...src },
    queued: [],
    decisions: [],
    receipts: new Map(),
    s: null,
  };
  const tx = {
    outreachSend: { findFirst: async () => null },
    outreachBatch: { findFirst: async () => ({ status: 'QUEUED' }) },
    outreachSendJob: { findFirst: async () => ({ state: 'PENDING' }) },
    campaignExecutionAuthorization: { findFirst: async () => ({ state: 'ISSUED' }) },
  };
  const store = {
    assertActiveAdmin: async () => {},
    run: async (a, id, cb) => cb(tx, policy.s, Infinity, !!policy.hold),
    save: async (tx, ws, s) => {
      policy.s = s;
    },
    receipt: async (tx, ws, id, key) => policy.receipts.get(key),
    record: async (tx, a, id, k, action, v) => policy.receipts.set(k, v),
    clearReason: async () => policy.hold,
    dispatchHeld: async () => false,
  };
  const sources = {
    resolveDetailed: async () => ({ source: policy.source }),
    retainedDetailed: async () => ({ ok: true }),
  };
  const cfg = {
    OUTREACH_MANUAL_REPLY_ENABLED: true,
    OUTREACH_MANUAL_REPLY_FORMAL_WORKSPACES: [t.workspaceId],
    OUTREACH_ENTERPRISE_APPROVAL_REQUIRED: true,
    OUTREACH_APPROVAL_TTL_HOURS: 12,
  };
  const batch = {
    submitManualReplyInTx: async (tx, a, s) => ({
      digest: manualReplyFreezeDigest(t.workspaceId, s),
      approvalId: id(20),
      batchId: id(21),
      draftId: id(22),
    }),
    decideManualReplyInTx: async (_tx, _actor, state, decision) => {
      policy.decisions.push({ approvalId: state.approvalId, decision });
    },
    queueManualReplyInTx: async (tx, a, s, o, p) => {
      policy.queued.push(p);
      return { approvalId: id(20), batchId: id(21), draftId: id(22), authorizationId: id(23), jobId: id(24) };
    },
  };
  const sends = {
    preflightManualReplyConfirm: async () => policy.preflight,
    traceManualReplyOriginTx: async () => ({ companyName: 'Fixture' }),
    isShadowMode: () => false,
  };
  const svc = new ManualReplyService(store, sources, cfg, undefined, undefined, batch, sends, {
    enabled: () => policy.enabled,
  });
  const act = (cmd, a = t) => svc.act(a, src.replyId, cmd);
  const edit = {
      kind: 'edit',
      expectedVersion: 0,
      requestId: id(31),
      subject: 'Re: Panels',
      body: 'Thank you for the details.',
    },
    submit = { kind: 'submit', expectedVersion: 1, requestId: id(32) },
    approve = { kind: 'decide', expectedVersion: 1, requestId: id(33), approvalId: id(20), decision: 'approve' },
    send = { kind: 'send', expectedVersion: 1, requestId: id(34), expectedApprovalId: id(20) };
  return {
    ...{ act, edit, submit, approve, send, policy },
    ready: async () => {
      await act(edit);
      await act(submit);
      await act(approve);
    },
  };
}
test('S09 manual SMTP final gate refuses exact external answer even if settings valid', async () => {
  const service = new ManualReplyStore({}, {});
  const tx = {
    $queryRaw: async (parts, ...args) => {
      assert.ok(parts.join('?').includes('public.outreach_sent_record'));
      assert.deepEqual(args, [src.replyId, src.threadId, ws, src.mailboxId]);
      return [{ address: from, answered: true }];
    },
  };
  assert.equal(await service.clearReason(tx, ws, src, true), 'EXTERNAL_REPLY_SENT');
});
for (const stage of ['submit', 'approve', 'send'])
  test('S10 manual ' + stage + ' after external response is rejected with draft intact', async () => {
    const f = manualFixture();
    await f.act(f.edit);
    if (stage !== 'submit') await f.act(f.submit);
    if (stage === 'send') await f.act(f.approve);
    f.policy.hold = 'EXTERNAL_REPLY_SENT';
    const current = await f.act({ kind: 'read' });
    assert.equal(current.reasonCode, f.policy.hold);
    assert.equal(current.eligibility, false);
    assert.equal(current.draft.body, f.edit.body);
    await assert.rejects(f.act(f[stage]), (e) => e.status === 409 && e.response.error.code === 'EXTERNAL_REPLY_SENT');
    assert.equal(f.policy.queued.length, 0);
  });

test('S11 bounded scan advances even when a whole page has the wrong address', async () => {
  const f = dbCase();
  f.draft.recipientEmail = 'unrelated@example.invalid';
  for (let i = 1; i <= 250; i++)
    f.drafts.push({ ...f.draft, id: id(100 + i), recipientEmail: i === 250 ? to : f.draft.recipientEmail });
  await f.run();
  assert.equal(f.drafts.filter((d) => d.contactReplyStopId).length, 1);
  assert.equal(f.drafts.at(-1).contactReplyStopId, link.replyId);
});

test('S12 external reply keeps pending approval declinable without submitting a delivery', async () => {
  const f = manualFixture();
  await f.act(f.edit);
  await f.act(f.submit);
  f.policy.hold = 'EXTERNAL_REPLY_SENT';
  const pending = await f.act({ kind: 'read' });
  assert.equal(pending.status, 'PENDING_APPROVAL');
  assert.equal(pending.reasonCode, f.policy.hold);
  const declined = await f.act({
    ...f.approve,
    requestId: id(35),
    approvalId: pending.approvalId,
    decision: 'decline',
    reason: 'Already answered in the mailbox.',
  });
  assert.equal(declined.status, 'DRAFT');
  assert.equal(declined.draft.body, f.edit.body);
  assert.equal(declined.approvalId, null);
  assert.deepEqual(f.policy.decisions, [{ approvalId: id(20), decision: 'decline' }]);
  assert.equal(f.policy.queued.length, 0);
});
