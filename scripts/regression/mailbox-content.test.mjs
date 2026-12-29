import assert from 'node:assert/strict';
import { test } from 'node:test';
import { preflightBoundMailbox } from '../../apps/server/dist/outreach/mailbox-binding.js';
import {
  mailboxReadScope,
  requireMailboxRead,
  visibleSenderEvent,
} from '../../apps/server/dist/outreach/mailbox-content.js';
import { OutreachRecipientReviewService } from '../../apps/server/dist/outreach/outreach-recipient-review.service.js';
import { OutreachSendController } from '../../apps/server/dist/outreach/outreach-send.controller.js';
import { OutreachEmailsController } from '../../apps/server/dist/outreach/outreach-emails.controller.js';
import { OutreachSendService } from '../../apps/server/dist/outreach/outreach-send.service.js';
import { receiptEvent, receiptFingerprint } from '../../apps/server/dist/outreach/outreach-handoff.js';

const uuid = (n) => '10000000-0000-4000-8000-' + String(n).padStart(12, '0');
const workspaceId = uuid(1);
const elsewhere = uuid(2);
const config = { NODE_ENV: 'test', OUTREACH_MAILBOX_OWNERSHIP_ENABLED: true };
const denied = (error) =>
  error?.getStatus?.() === 403 && error.getResponse().error.code === 'OUTREACH_MAILBOX_ACCESS_DENIED';
const changed = (error) =>
  error?.getStatus?.() === 409 && error.getResponse().error.code === 'OUTREACH_MAILBOX_CHANGED';

function fixture() {
  const now = Date.now();
  const original = new Date(now - 30_000);
  const issuedAt = new Date(now - 5_000);
  const boundAt = new Date(now - 10_000);
  const expiresAt = new Date(now + 300_000);
  const user = (n, role) => ({
    userId: uuid(n),
    workspaceId,
    role,
    jti: uuid(n + 10),
    exp: Math.floor(+expiresAt / 1000),
  });
  const employee = user(3, 'member');
  const reviewer = user(4, 'admin');
  const membership = (actor, n) => ({
    id: uuid(n),
    userId: actor.userId,
    workspaceId,
    role: actor.role,
    status: 'active',
  });
  const employment = membership(employee, 5);
  const adminEmployment = membership(reviewer, 6);
  const members = [employment, adminEmployment];

  const box = (n, kind, member, attributes = {}) => ({
    id: uuid(n),
    workspaceId,
    kind,
    membershipId: member?.id ?? null,
    ownerUserId: member?.userId ?? null,
    state: 'ACTIVE',
    managementPaused: false,
    ownershipSince: original,
    ownershipVersion: 4,
    address: `mailbox-${n}@example.invalid`,
    ...attributes,
  });
  const personal = box(21, 'personal', employment);
  const assigned = box(22, 'assigned', employment);
  const shared = box(23, 'shared');
  const privateOther = box(24, 'personal', adminEmployment);
  const pending = box(25, null, null, { ownershipVersion: 0, ownershipSince: null });
  const paused = box(26, 'assigned', employment, { state: 'PAUSED' });
  const held = box(27, 'personal', employment, { managementPaused: true });
  const foreign = box(28, 'personal', employment, { workspaceId: elsewhere });
  // One row lost its continuous authority. A different row changes version
  // while the query acquires the read lock.
  const interrupted = box(29, 'personal', employment, { ownershipSince: new Date(now - 45_000) });
  const raced = box(30, 'personal', employment);
  const mailboxes = [personal, assigned, shared, privateOther, pending, paused, held, foreign, interrupted, raced];
  const controls = {
    sessions: new Set([employee.jti, reviewer.jti]),
    watermark: new Map([[employee.userId, new Date(now - 40_000)]]),
    changeAtLock: new Set([raced.id]),
    seen: [],
  };
  const findBox = (workspace, id) =>
    mailboxes.find((mailbox) => mailbox.workspaceId === workspace && mailbox.id === id);
  const findMember = ({ workspaceId: workspace, userId, id, role, status }) =>
    members.find(
      (member) =>
        member.workspaceId === workspace &&
        member.userId === userId &&
        (id === undefined || member.id === id) &&
        (role === undefined || member.role === role) &&
        (status === undefined || member.status === status),
    );
  const canLock = (mailbox, version) =>
    mailbox?.state === 'ACTIVE' &&
    !mailbox.managementPaused &&
    mailbox.ownershipVersion === version &&
    !controls.changeAtLock.has(mailbox.id);

  // These are the transaction responses. The imported code evaluates the
  // session, employment, mailbox authorization and requested version.
  const tx = {
    async $queryRaw(strings, ...params) {
      const sql = strings.join('?');
      if (sql.includes('FROM public.membership')) {
        const [admin, at] = params;
        const [workspace, userId] = params.slice(-2);
        const member = findMember({ workspaceId: workspace, userId, status: 'active' });
        const watermark = controls.watermark.get(userId);
        return [
          { valid: Boolean(member && (!admin || member.role === 'admin') && (!watermark || at > watermark)) },
        ];
      }
      if (sql.includes('FROM public.session')) {
        const [jti, userId, workspace] = params;
        const actor = [employee, reviewer].find((entry) => entry.jti === jti && entry.userId === userId);
        return workspace === workspaceId && actor && controls.sessions.has(jti) ? [{ expiresAt }] : [];
      }
      assert.ok(sql.includes('FROM public.outreach_mailbox'));
      if (sql.includes('(id,ownership_version) IN')) {
        const [workspace, pairs] = params;
        controls.seen.push(pairs.values);
        const locked = [];
        for (let i = 0; i < pairs.values.length; i += 2) {
          const mailbox = findBox(workspace, pairs.values[i]);
          if (canLock(mailbox, pairs.values[i + 1])) {
            locked.push({ id: mailbox.id, address: mailbox.address, version: mailbox.ownershipVersion });
          }
        }
        return locked;
      }
      const [workspace, id, version] = params;
      return canLock(findBox(workspace, id), version) ? [{ id }] : [];
    },
    async $executeRaw(strings, workspace) {
      assert.match(strings.join('?'), /workspace-membership/);
      assert.equal(workspace, workspaceId);
    },
    membership: {
      findUnique: async ({ where }) => findMember(where.userId_workspaceId) ?? null,
      findFirst: async ({ where }) => findMember(where) ?? null,
    },
    outreachMailbox: {
      findFirst: async ({ where }) => findBox(where.workspaceId, where.id) ?? null,
      async findMany({ where, select }) {
        assert.equal(where.workspaceId, workspaceId);
        assert.equal(where.state, 'ACTIVE');
        assert.equal(where.managementPaused, false);
        assert.equal(select.credentialsCiphertext, undefined);
        return mailboxes.filter(
          (mailbox) =>
            mailbox.workspaceId === where.workspaceId &&
            mailbox.state === where.state &&
            mailbox.managementPaused === where.managementPaused &&
            where.OR.some((rule) =>
              typeof rule.kind === 'string'
                ? mailbox.kind === rule.kind
                : rule.kind.in.includes(mailbox.kind) &&
                  mailbox.membershipId === rule.membershipId &&
                  mailbox.ownerUserId === rule.ownerUserId,
            ),
        );
      },
    },
  };
  const binding = {
    workspaceId,
    mailboxId: personal.id,
    mailboxUserId: employee.userId,
    mailboxMembershipId: employment.id,
    mailboxOwnershipVersion: personal.ownershipVersion,
    mailboxBoundAt: boundAt,
  };
  return {
    tx,
    controls,
    employee,
    reviewer,
    employment,
    adminEmployment,
    issuedAt,
    personal,
    assigned,
    shared,
    privateOther,
    paused,
    pending,
    held,
    foreign,
    interrupted,
    raced,
    binding,
  };
}

test('live mailbox reads require the current person and their own session', async () => {
  const f = fixture();
  const read = (box, actor = f.employee, version) =>
    requireMailboxRead(f.tx, workspaceId, box.id, actor, version, false, f.issuedAt);
  for (const box of [f.personal, f.assigned, f.shared]) assert.equal((await read(box)).id, box.id);
  assert.equal((await read(f.shared, f.reviewer)).id, f.shared.id);

  await assert.rejects(read(f.personal, f.reviewer), changed);
  await assert.rejects(read(f.privateOther), changed);
  await assert.rejects(read(f.personal, { ...f.employee, workspaceId: elsewhere }), denied);
  await assert.rejects(read(f.personal, { ...f.employee, role: 'admin' }), denied);
  await assert.rejects(read(f.personal, { ...f.reviewer, userId: f.employee.userId, role: 'member' }), denied);
  await assert.rejects(read(f.personal, { ...f.employee, senderActor: { userId: f.employee.userId } }), denied);
  await assert.rejects(read(f.personal, { ...f.employee, identityOnly: true }), denied);
  await assert.rejects(requireMailboxRead(f.tx, workspaceId, f.personal.id, undefined), denied);

  for (const box of [f.paused, f.held, f.pending, f.interrupted, f.foreign]) {
    await assert.rejects(read(box), changed);
  }
  await assert.rejects(read(f.personal, f.employee, f.personal.ownershipVersion - 1), changed);
  f.controls.sessions.delete(f.employee.jti);
  await assert.rejects(read(f.personal), denied);
});

test('a human opening someone else’s mailbox never takes the owner or mailbox lock', async () => {
  const f = fixture();
  const original = f.tx.$queryRaw;
  const owners = [];
  const locks = [];
  f.tx.$queryRaw = async (strings, ...params) => {
    const sql = strings.join('?');
    if (sql.includes('FROM public.membership')) owners.push(params.at(-1));
    if (sql.includes('FROM public.outreach_mailbox')) locks.push(params[1]);
    return original(strings, ...params);
  };
  for (const id of [f.privateOther.id, f.foreign.id, f.pending.id]) {
    await assert.rejects(requireMailboxRead(f.tx, workspaceId, id, f.employee, undefined, false, f.issuedAt));
  }
  assert.deepEqual(locks, []);
  assert.deepEqual(owners, [f.employee.userId, f.employee.userId, f.employee.userId]);
});

test('a stored operation can read only its original mailbox and appointment', async () => {
  const f = fixture();
  const read = (box = f.personal, binding = f.binding, version) =>
    requireMailboxRead(f.tx, workspaceId, box.id, { binding }, version);
  f.controls.sessions.clear();
  assert.equal((await read()).id, f.personal.id);
  await assert.rejects(read(f.shared), denied);
  await assert.rejects(read(f.personal, f.binding, f.binding.mailboxOwnershipVersion + 1), denied);
  await assert.rejects(read(f.personal, { ...f.binding, workspaceId: elsewhere }), changed);
  await assert.rejects(read(f.personal, { ...f.binding, mailboxMembershipId: f.adminEmployment.id }), changed);
  await assert.rejects(
    read(f.personal, {
      ...f.binding,
      mailboxUserId: f.reviewer.userId,
      mailboxMembershipId: f.adminEmployment.id,
    }),
    changed,
  );

  // A fresh login cannot renew the authority of an operation issued before
  // the interruption, even when the connection itself remains usable.
  const sharedBinding = { ...f.binding, mailboxId: f.shared.id };
  f.controls.watermark.set(f.employee.userId, new Date(+f.issuedAt - 1));
  f.controls.sessions.add(f.employee.jti);
  assert.equal(
    (await requireMailboxRead(f.tx, workspaceId, f.shared.id, f.employee, undefined, false, f.issuedAt)).id,
    f.shared.id,
  );
  await assert.rejects(read(f.shared, sharedBinding), changed);

  const assignment = { ...f.binding, mailboxId: f.assigned.id };
  f.controls.watermark.delete(f.employee.userId);
  assert.equal((await read(f.assigned, assignment)).id, f.assigned.id);
  Object.assign(f.assigned, {
    ownerUserId: f.reviewer.userId,
    membershipId: f.adminEmployment.id,
    ownershipVersion: 5,
  });
  await assert.rejects(read(f.assigned, assignment), changed);
  Object.assign(f.assigned, {
    ownerUserId: f.employee.userId,
    membershipId: f.employment.id,
    ownershipVersion: 6,
    ownershipSince: f.issuedAt,
  });
  await assert.rejects(read(f.assigned, assignment), changed);
  await assert.rejects(read(f.assigned, { ...assignment, mailboxOwnershipVersion: 6 }), changed);
});

test('mailbox query scope keeps manual records and discards rows invalidated before the lock', async () => {
  const f = fixture();
  const scope = await mailboxReadScope(f.tx, f.employee, config, f.issuedAt);
  assert.deepEqual(scope.ids, [f.personal.id, f.assigned.id, f.shared.id]);
  assert.deepEqual(
    [...scope.versions],
    scope.ids.map((id) => [id, f.personal.ownershipVersion]),
  );
  assert.deepEqual(f.controls.seen, [[f.personal.id, 4, f.assigned.id, 4, f.shared.id, 4, f.raced.id, 4]]);
  const mailboxId = { in: scope.ids };
  const sources = [{ mailboxId }, { mailboxId: null, mailboxScope: 'manual' }];
  assert.deepEqual(scope.thread, { workspaceId, OR: sources });
  const {
    AND: [source, retention],
    ...visibility
  } = scope.message;
  assert.deepEqual(visibility, { workspaceId, erasedAt: null, erasureHoldAt: null });
  assert.deepEqual(source, { OR: sources });
  assert.deepEqual(retention.OR[0], { retentionUntil: null });
  assert.ok(+retention.OR[1].retentionUntil.gt >= +f.issuedAt);
  const addresses = { in: [f.personal.address, f.assigned.address, f.shared.address], mode: 'insensitive' };
  assert.deepEqual(scope.reply.OR, [
    { followupMessage: { is: scope.message }, OR: [{ sourceMailbox: null }, { sourceMailbox: addresses }] },
    { sourceMailbox: null, followupMessage: { is: null } },
  ]);
  assert.deepEqual(scope.send, {
    workspaceId,
    followupMessage: { is: { ...scope.message, mailboxId } },
    mailboxAddress: addresses,
  });
  assert.deepEqual(scope.sent, {
    workspaceId,
    mailboxId,
    anchor: { is: scope.message },
    thread: { is: scope.thread },
    AND: [
      { OR: [{ replyId: null }, { reply: { is: scope.reply } }] },
      { OR: [{ sourceSendId: null }, { sourceSend: { is: scope.send } }] },
    ],
  });
  assert.equal(scope.addressesById.get(f.personal.id), f.personal.address);
  assert.equal(scope.addressesById.has(f.privateOther.id), false);
  assert.deepEqual(scope.reply.recipientReviews.every, {
    workspaceId,
    send: {
      is: {
        workspaceId,
        mailboxAddress: addresses,
        batch: { is: { workspaceId, OR: [{ mailboxId }, { mailboxId: null }] } },
        OR: [{ followupMessage: { is: null } }, { followupMessage: { is: { ...scope.message, mailboxId } } }],
      },
    },
  });
  assert.deepEqual(scope.review, {
    workspaceId,
    reply: { is: scope.reply },
    OR: [
      { mailboxId, inboundMessage: { is: scope.message } },
      { mailboxId: null, inboundMessage: { is: { ...scope.message, mailboxScope: 'manual' } } },
      {
        mailboxId: null,
        inboundMessageId: null,
        reply: { is: { sourceMailbox: null, followupMessage: { is: null } } },
      },
    ],
  });
  await assert.rejects(mailboxReadScope(f.tx, { ...f.employee, identityOnly: true }, config), denied);
  f.controls.seen.length = 0;
  for (const mailbox of [f.personal, f.assigned, f.shared, f.raced]) mailbox.state = 'PAUSED';
  const noMailbox = await mailboxReadScope(f.tx, f.employee, config, f.issuedAt);
  assert.deepEqual(noMailbox.ids, []);
  assert.deepEqual(f.controls.seen, []);
  assert.deepEqual(noMailbox.message.AND[0], {
    OR: [{ mailboxId: { in: [] } }, { mailboxId: null, mailboxScope: 'manual' }],
  });
});

test('recipient review scopes cursor, page and pending count before reading any results', async () => {
  const f = fixture();
  const calls = [];
  const visibleCursor = uuid(40);
  const hiddenCursor = uuid(41);
  const cursorAt = new Date(+f.issuedAt - 1000);
  function verifyScope(where) {
    assert.equal(where.workspaceId, workspaceId);
    const [review] = where.AND;
    assert.equal(review.workspaceId, workspaceId);
    assert.deepEqual(review.OR[0].mailboxId, { in: [f.shared.id, f.privateOther.id] });
    assert.equal(review.OR[1].inboundMessage.is.mailboxScope, 'manual');
    assert.equal(review.reply.is.OR[0].followupMessage.is.erasureHoldAt, null);
  }
  f.tx.outreachRecipientReview = {
    async findFirst({ where }) {
      verifyScope(where);
      calls.push('cursor');
      return where.id === visibleCursor ? { id: visibleCursor, createdAt: cursorAt } : null;
    },
    async findMany({ where, take }) {
      verifyScope(where);
      assert.equal(where.status, 'CONFIRMED');
      assert.equal(take, 2);
      assert.deepEqual(where.OR, [
        { createdAt: { lt: cursorAt } },
        { createdAt: cursorAt, id: { lt: visibleCursor } },
      ]);
      calls.push('page');
      return [];
    },
    async count({ where }) {
      verifyScope(where);
      assert.equal(where.status, 'PENDING');
      calls.push('pending count');
      return 0;
    },
  };
  const prisma = {
    withWorkspace: (id, action) => {
      assert.equal(id, workspaceId);
      return action(f.tx);
    },
  };
  const service = new OutreachRecipientReviewService(
    prisma,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    config,
  );
  await assert.rejects(
    service.list(f.reviewer, { cursor: hiddenCursor }),
    (error) => error?.getStatus?.() === 400 && error.getResponse().error.code === 'VALIDATION_ERROR',
  );
  assert.deepEqual(calls.splice(0), ['cursor']);
  const page = await service.list(f.reviewer, { cursor: visibleCursor, status: 'CONFIRMED', limit: 1 });
  assert.deepEqual(calls, ['cursor', 'page', 'pending count']);
  assert.deepEqual(page, { items: [], nextCursor: null, pendingCount: 0, pilot: true });
});

test('audit export checks the mailbox on the batch being assembled, including between successive reads', async () => {
  const f = fixture();
  const id = uuid(68);
  let current = f.personal;
  f.shared.address = 'Mailbox-23@Example.Invalid';
  const tx = {
    ...f.tx,
    outreachBatch: {
      async findFirst({ where, select }) {
        assert.equal(where.workspaceId, workspaceId);
        assert.equal(where.id, id);
        // A prior view showed a shared mailbox. It cannot authorize an export of the next version.
        if (select?.mailboxId) return { mailboxId: f.shared.id };
        const [visible, legacy] = where.AND[0].OR;
        assert.deepEqual(legacy, { mailboxId: null });
        if (current && !visible.mailboxId.in.includes(current.id)) return null;
        const events = [
          {
            type: 'BATCH_CREATED',
            createdAt: f.issuedAt,
            detail: {
              name: 'Visible business order',
              mailboxId: f.personal.id,
              mailboxAddress: f.personal.address,
              mailboxDomain: 'private.invalid',
              messageId: 'first@private.invalid',
            },
          },
          {
            type: 'SEND_HARD_REJECTED',
            createdAt: f.issuedAt,
            detail: {
              code: 'OUTREACH_SMTP_HARD_REJECT',
              smtpStatusCode: 550,
              response: '550 5.7.1 Rejected ' + f.personal.address,
            },
          },
          {
            type: 'BATCH_REJECTED',
            createdAt: f.issuedAt,
            detail: { code: 'OUTREACH_MAILBOX_PAUSED', message: 'Held ' + f.personal.address },
          },
        ];
        const draft = {
          id: uuid(69),
          contactRef: uuid(70),
          recipientEmail: 'buyer@example.invalid',
          countryCode: 'NL',
          subject: 'Order',
          body: 'Synthetic details',
        };
        const sends = [f.shared, f.personal].map((box) => ({
          id: uuid(box === f.shared ? 71 : 72),
          draftId: draft.id,
          createdAt: f.issuedAt,
          mailboxAddress: box.address.toUpperCase(),
          messageId: 'history-' + box.address,
          status: 'FAILED',
          deliveryState: 'NOT_SENT',
          error: '550 ' + box.address,
        }));
        return { id, mailboxId: current?.id ?? null, drafts: [draft], approvals: [], events, sends };
      },
    },
    outreachConsent: { findMany: async () => [] },
    outreachDomain: {
      async findFirst({ where }) {
        assert.equal(where.domain, 'example.invalid');
        return null;
      },
    },
    outreachBreaker: {
      async findMany({ where }) {
        const permitted = current
          ? [
              { scope: 'domain', scopeRef: 'example.invalid' },
              { scope: 'mailbox', scopeRef: current.address.toLowerCase() },
            ]
          : [];
        assert.deepEqual(where.OR, [{ scope: 'workspace' }, ...permitted]);
        return [];
      },
    },
    outreachAuditPackage: { findFirst: async () => null },
  };
  const prisma = {
    withWorkspace: async (workspace, fn) => {
      assert.equal(workspace, workspaceId);
      return fn(tx);
    },
  };
  const service = new OutreachSendService(null, prisma, null, null, null, null, null, null, null, config);
  const read = () => service.getAuditPackage(f.reviewer, id);
  await assert.rejects(read, (error) => error?.getStatus?.() === 404);
  for (current of [f.shared, f.privateOther, null]) {
    const pack = (await read()).package;
    if (current) assert.equal(pack.mailbox.address, current.address);
    else assert.equal(pack.mailbox, null);
    assert.deepEqual(
      pack.drafts[0].sends.map((s) => s.messageId),
      [current === f.shared ? 'history-' + f.shared.address : null, null],
    );
    assert.ok(pack.drafts[0].sends.every((s) => s.error === 'OUTREACH_SEND_FAILED'));
    assert.deepEqual(
      pack.events.map((event) => event.detail),
      [
        { name: 'Visible business order' },
        { code: 'OUTREACH_SMTP_HARD_REJECT', smtpStatusCode: 550 },
        { code: 'OUTREACH_MAILBOX_PAUSED' },
      ],
    );
  }
  current = f.paused;
  await assert.rejects(read, (error) => error?.getStatus?.() === 404);
});

test('a valid handoff result remains reviewable without disclosing the private sender', async () => {
  const f = fixture();
  const batchId = uuid(71);
  const row = {
    workspaceId,
    batchId,
    id: uuid(72),
    draftId: uuid(73),
    approvalId: uuid(74),
    authorizationId: uuid(75),
    authorizationUse: 1,
    attempt: 1,
    createdAt: f.issuedAt,
    unsubscribeTokenId: uuid(76),
    recipientEmail: 'synthetic',
    subjectHash: 'subject',
    bodyHash: 'body',
    deliveryState: 'UNCONFIRMED',
    mailboxAddress: f.personal.address,
    messageId: 'synthetic@private.invalid',
  };
  const permit = {
    sendId: row.id,
    draftId: row.draftId,
    approvalId: row.approvalId,
    authorizationId: row.authorizationId,
    authorizationUse: row.authorizationUse,
    attempt: row.attempt,
  };
  const observedAt = f.issuedAt.toISOString();
  const receipt = {
    sendId: row.id,
    draftId: row.draftId,
    observedAt,
    statusCode: 250,
    fingerprint: receiptFingerprint(row, 250, observedAt),
  };
  const events = [
    { type: 'SEND_PERMITTED', actor: f.employee.userId, detail: permit },
    { type: receiptEvent, actor: f.employee.userId, detail: receipt },
  ];
  const batch = { mailboxId: f.personal.id, legacyHandoffUnconfirmed: false };
  const tx = {
    ...f.tx,
    outreachBatch: { findFirst: async () => batch },
    outreachSend: { findMany: async () => [row] },
    outreachBatchEvent: { findMany: async () => events },
  };
  const prisma = {
    withWorkspace: async (workspace, fn) => {
      assert.equal(workspace, workspaceId);
      return fn(tx);
    },
  };
  const service = new OutreachSendService(null, prisma, null, null, null, null, null, null, null, config);
  const read = async () => (await service.listHandoffs(f.reviewer, batchId))[0];
  const hidden = await read();
  assert.equal(hidden.mailboxDomain, null);
  assert.equal(hidden.messageId, null);
  assert.equal(hidden.known, true);
  assert.equal(hidden.proof, 'ACCEPTED');
  assert.equal(hidden.statusCode, 250);
  receipt.fingerprint = '0'.repeat(64);
  assert.equal((await read()).proof, null);
  assert.equal((await read()).statusCode, null);
  batch.mailboxId = f.shared.id;
  assert.equal((await read()).messageId, null);
  row.mailboxAddress = f.shared.address;
  row.messageId = 'synthetic@example.invalid';
  assert.equal((await read()).messageId, row.messageId);
  await assert.rejects(service.listHandoffs(f.employee, batchId), (error) => error?.getStatus?.() === 403);
});

function submittedSelection() {
  const f = fixture();
  const digest = 'b'.repeat(64);
  const order = { id: uuid(79), status: 'QUEUED', mailboxId: f.personal.id };
  const approval = { requestedBy: f.employee.userId, contentHash: digest };
  const current = {
    ...f.binding,
    submittedAt: f.binding.mailboxBoundAt,
    contentHash: digest,
    approvals: [approval],
  };
  Object.assign(f.personal, { credentialsCiphertext: 'fixture', smtpHost: 'smtp.example.invalid' });
  f.tx.outreachBatch = {
    async findFirst({ where, select }) {
      assert.deepEqual(where, { workspaceId, ...order });
      assert.deepEqual(select.approvals.where, {
        workspaceId,
        retryOfSendId: null,
        state: { in: ['PENDING', 'APPROVED'] },
      });
      return current;
    },
  };
  return { ...f, order, approval, current };
}

test('preflight checks the original grant and exposes sender details only to an eligible viewer', async () => {
  const f = submittedSelection();
  const verify = (actor = f.reviewer, mailbox = f.order.mailboxId) =>
    preflightBoundMailbox(f.tx, actor, f.order, mailbox, new Date());
  assert.equal((await verify(f.employee)).reveal, true);
  const reviewed = await verify();
  assert.equal(reviewed.reveal, false);
  assert.equal(reviewed.box.id, f.personal.id);
  await assert.rejects(verify(f.reviewer, f.privateOther.id), changed);
  f.approval.requestedBy = f.reviewer.userId;
  await assert.rejects(verify(), changed);
  f.approval.requestedBy = f.employee.userId;
  f.approval.contentHash = 'c'.repeat(64);
  await assert.rejects(verify(), changed);
  f.approval.contentHash = f.current.contentHash;
  f.current.submittedAt = new Date(+f.binding.mailboxBoundAt + 1);
  await assert.rejects(verify(), changed);
  f.current.submittedAt = f.binding.mailboxBoundAt;
  f.personal.ownershipVersion++;
  await assert.rejects(verify(), changed);
  f.controls.sessions.delete(f.reviewer.jti);
  await assert.rejects(verify(), denied);
});

test('test and demo transports do not make an invalid original mailbox ready', async () => {
  for (const dataClass of ['test', 'demo']) {
    const f = submittedSelection();
    const draft = {
      id: uuid(80),
      status: 'APPROVED',
      batch: f.order,
      countryCode: 'NL',
      recipientEmail: 'buyer@example.invalid',
    };
    const rows = [draft, { ...draft, id: uuid(81) }];
    const checked = [];
    const original = f.tx.outreachBatch.findFirst;
    f.tx.outreachBatch.findFirst = async (args) => {
      checked.push(args.where.id);
      if (args.where.id === uuid(82))
        return { ...f.current, mailboxOwnershipVersion: f.personal.ownershipVersion - 1 };
      return original(args);
    };
    Object.assign(f.tx, {
      outreachDraft: { findMany: async () => rows },
      outreachSend: { findMany: async () => [] },
      followupWorkspaceClass: { findUnique: async () => ({ dataClass }) },
    });
    let checks = 0;
    let available = true;
    const choices = [];
    Object.assign(f.privateOther, { smtpHost: 'smtp.example.invalid', credentialsCiphertext: 'fixture' });
    const service = new OutreachSendService(
      null,
      { withWorkspace: async (_, fn) => fn(f.tx) },
      null,
      { enabled: () => true },
      {
        ensureConfigured: (credentials, sandbox) => {
          assert.equal(credentials, undefined);
          assert.equal(sandbox, true);
          checks++;
        },
      },
      null,
      null,
      null,
      null,
      config,
      { assertHealthy: async () => {} },
      null,
      null,
      {
        async findActiveByoMailbox(workspace, preferred, actor) {
          assert.equal(workspace, workspaceId);
          assert.equal(actor, f.reviewer);
          choices.push(preferred);
          return available && (preferred === null || preferred === f.privateOther.id) ? f.privateOther : null;
        },
      },
      { assertBatchAllowed: async () => ({}) },
    );
    const verify = () =>
      service.preflightDraftSelection(
        f.reviewer,
        rows.map((row) => row.id),
      );
    const before = await verify();
    assert.equal(before.mailbox.source, 'sandbox');
    assert.equal(before.mailbox.ready, true);
    assert.notEqual(before.mailbox.address, f.personal.address);
    assert.deepEqual(checked, [f.order.id]);

    // A second order can point to the same box under a previous assignment.
    rows.push({ ...draft, id: uuid(83), batch: { ...f.order, id: uuid(82) } });
    await assert.rejects(verify(), changed);
    assert.deepEqual(checked, [f.order.id, f.order.id, uuid(82)]);
    rows.pop();
    f.personal.state = 'PAUSED';
    await assert.rejects(verify(), changed);
    assert.equal(checks, 1);

    // A draft has no frozen grant. Resolve the current confirmer's mailbox, then use only the local transport.
    rows.splice(0, rows.length, {
      ...draft,
      status: 'DRAFT',
      batch: { ...f.order, status: 'DRAFT', mailboxId: null },
    });
    assert.deepEqual(choices, []);
    const selected = new Map();
    const inspect = (mailboxId) => service.preflightDraftSelection(f.reviewer, [draft.id], { mailboxId }, selected);
    const pending = await inspect();
    assert.equal(pending.mailbox.source, 'sandbox');
    assert.equal(pending.mailbox.ready, true);
    assert.notEqual(pending.mailbox.address, f.privateOther.address);
    const expected = { id: f.privateOther.id, version: f.privateOther.ownershipVersion };
    assert.deepEqual(selected.get(null), expected);
    await inspect(f.privateOther.id);
    assert.deepEqual(selected.get(f.privateOther.id), expected);
    assert.deepEqual(choices, [null, f.privateOther.id]);
    await assert.rejects(inspect(f.personal.id), changed);
    available = false;
    await assert.rejects(inspect(), changed);
    assert.equal(checks, 3);
    assert.equal(checked.length, 4);

    // Legacy test workspaces do not acquire an ownership requirement.
    service.config = { ...config, OUTREACH_MAILBOX_OWNERSHIP_ENABLED: false };
    const legacy = await inspect();
    assert.equal(legacy.mailbox.source, 'sandbox');
    assert.equal(legacy.mailbox.ready, true);
    assert.equal(checks, 4);
    assert.equal(choices.length, 4);
  }
});

test('older dispatch receipts show business codes without replaying a sender diagnostic', async () => {
  for (const controller of [OutreachSendController, OutreachEmailsController]) {
    const f = fixture();
    const req = {
      headers: { 'idempotency-key': 'synthetic-claim' },
      method: 'POST',
      tenant: { ...f.reviewer, mailboxOwnership: true },
      route: { path: Reflect.getMetadata('path', controller.prototype.send) },
      params: controller === OutreachSendController ? { batchId: uuid(84) } : {},
    };
    const handler = controller.prototype.send;
    const key = Reflect.getMetadataKeys(handler).find((key) => key.description === 'CHECK_STORED_RESPONSE');
    assert(key);
    const check = Reflect.getMetadata(key, handler);
    let original = true;
    f.tx.idempotencyRecord = { findUnique: async () => ({ id: uuid(85), createdAt: f.issuedAt }) };
    f.tx.auditLog = {
      async findFirst({ where }) {
        assert.equal(where.actorId, f.reviewer.userId);
        assert.equal(where.detail.equals, f.adminEmployment.id);
        assert.equal(where.target, uuid(85));
        return original ? { id: uuid(86) } : null;
      },
    };
    const stored = {
      data: {
        sent: 0,
        failed: 3,
        results: [
          { draftId: uuid(87), status: 'FAILED', error: '550 5.7.1 Sender ' + f.personal.address },
          { draftId: uuid(88), status: 'FAILED', error: 'OUTREACH_HANDOFF_UNCONFIRMED' },
          { draftId: uuid(89), status: 'FAILED', error: 'OUTREACH_REAPPROVAL_REQUIRED' },
        ],
      },
    };
    const body = structuredClone(stored);
    await check(f.tx, req, body);
    const expected = structuredClone(stored);
    expected.data.results[0].error = 'OUTREACH_SMTP_REJECTED';
    assert.deepEqual(body, expected);
    assert.ok(stored.data.results[0].error.includes(f.personal.address));
    await assert.rejects(
      check(f.tx, req, { data: { results: [{ error: { message: f.personal.address } }] } }),
      changed,
    );
    original = false;
    await assert.rejects(check(f.tx, req, stored), denied);
    assert.ok(stored.data.results[0].error.includes(f.personal.address));
  }
});

test('quick confirmation rechecks its owner before exposing a stored send result', async () => {
  const f = fixture();
  const actor = { ...f.reviewer, mailboxOwnership: true };
  const batchId = uuid(91),
    approvalId = uuid(92);
  const box = f.privateOther;
  const binding = {
    ...f.binding,
    mailboxId: box.id,
    mailboxUserId: actor.userId,
    mailboxMembershipId: f.adminEmployment.id,
    mailboxOwnershipVersion: box.ownershipVersion,
    submittedAt: f.binding.mailboxBoundAt,
  };
  const handler = OutreachSendController.prototype.quickConfirm;
  const key = Reflect.getMetadataKeys(handler).find((input) => input.description === 'CHECK_STORED_RESPONSE');
  assert(key);
  const check = Reflect.getMetadata(key, handler);
  const req = { tenant: actor, params: { batchId } };
  f.tx.outreachBatch = {
    async findFirst({ where }) {
      assert.equal(where.id, batchId);
      assert.equal(where.workspaceId, workspaceId);
      assert.deepEqual(where.approvals.some, {
        id: approvalId,
        requestedBy: actor.userId,
        decidedBy: actor.userId,
        state: 'APPROVED',
      });
      return binding;
    },
  };
  const confirmed = {
    confirmation: { batchId, approvalId },
    preflight: { mailbox: { source: 'byo', address: box.address } },
  };
  const original = {
    data: {
      ...confirmed,
      sendResult: {
        failed: 2,
        results: [
          { draftId: uuid(93), status: 'FAILED', error: '550 5.7.1 ' + box.address },
          { draftId: uuid(94), status: 'FAILED', error: 'OUTREACH_HANDOFF_UNCONFIRMED' },
        ],
      },
    },
  };
  await check(f.tx, req, { data: confirmed });
  const reply = structuredClone(original);
  await check(f.tx, req, reply);
  const expected = structuredClone(original);
  expected.data.sendResult.results[0].error = 'OUTREACH_SMTP_REJECTED';
  assert.deepEqual(reply, expected);
  assert.ok(original.data.sendResult.results[0].error.includes(box.address));
  await assert.rejects(check(f.tx, req, { data: { ...confirmed, sendResult: { results: [null] } } }), changed);
  box.state = 'PAUSED';
  await assert.rejects(check(f.tx, req, original), changed);
  assert.ok(original.data.sendResult.results[0].error.includes(box.address));
});

test('historical sender fields tolerate case only for the same visible identity', () => {
  const id = 'beeceeca-aaaa-4bde-8aba-1234567890ab';
  const sender = 'seller@team.example.invalid';
  const event = {
    type: 'SEND_HARD_REJECTED',
    detail: {
      code: 'OUTREACH_SMTP_HARD_REJECT',
      smtpStatusCode: 550,
      mailboxId: id.toUpperCase(),
      mailboxAddress: sender.toUpperCase(),
      mailboxDomain: 'TEAM.EXAMPLE.INVALID',
      messageId: 'record@Team.Example.Invalid',
      response: '550 Original rejection ' + sender,
    },
  };
  const hidden = { code: 'OUTREACH_SMTP_HARD_REJECT', smtpStatusCode: 550 };
  const { response, ...visible } = event.detail;
  assert.deepEqual(visibleSenderEvent(event, id, sender).detail, visible);
  assert.deepEqual(visibleSenderEvent(event, id, null).detail, hidden);
  assert.deepEqual(visibleSenderEvent(event, null, null).detail, hidden);
  assert.deepEqual(visibleSenderEvent(event, uuid(98), 'different@other.invalid').detail, hidden);
  assert.deepEqual(visibleSenderEvent(event, uuid(98), 'different@team.example.invalid').detail, hidden);
  assert.equal(event.detail.response, response);
});
