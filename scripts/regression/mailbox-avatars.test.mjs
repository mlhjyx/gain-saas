import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ContactAvatarsService } from '../../apps/server/dist/tenant/contact-avatars.service.js';
import { mailboxReadScope } from '../../apps/server/dist/outreach/mailbox-content.js';

const uuid = (n) => '30000000-0000-4000-8000-' + String(n).padStart(12, '0');
const workspaceId = uuid(1),
  boxId = uuid(2),
  companyId = uuid(3),
  threadId = uuid(4),
  messageId = uuid(5);
const draftId = uuid(6),
  replyId = uuid(7),
  reviewId = uuid(8),
  contactId = uuid(9),
  projectId = uuid(10);
const senderEmail = 'rosalie@example.invalid';
const mail = {
  id: uuid(11),
  origin: 'mail',
  kind: 'email',
  threadId: null,
  externalId: messageId,
  summary: 'OFFSITE_FIRST_INQUIRY',
  deliveryBuyerCompanyId: null,
};
const thread = {
  id: threadId,
  isSharedSender: false,
  workspaceSuppressed: false,
  headerRefMismatch: false,
  senderEmail,
  attribution: {
    targetKind: 'purchase_buyer',
    buyerCompanyId: companyId,
    qualifiedLeadId: null,
    purchaseBuyerId: uuid(12),
  },
};
const project = { id: projectId, buyerCanonicalId: companyId, sources: [mail] };
const chat = { ...mail, id: uuid(31), origin: 'chat', kind: 'whatsapp', threadId: uuid(32) };
const chatPhone = '12025550123';
const otherMail = { ...mail, id: uuid(35), externalId: uuid(36) };
const erasedMessageId = uuid(41);
const owner = {
  workspaceId,
  userId: uuid(13),
  role: 'admin',
  jti: uuid(14),
  exp: Math.floor(Date.now() / 1000) + 3600,
};
const peer = { ...owner, userId: uuid(15), jti: uuid(16) };

function fixture(enabled = true, boxKind = 'personal') {
  const counters = { opens: 0, lookups: 0, unscopedReads: 0, touches: 0 };
  const sourceAccounts = new Map([
    [mail.id, boxId],
    [otherMail.id, boxId],
  ]);
  const config = {
    CONTACT_AVATAR_ENABLED: true,
    CONTACT_AVATAR_WORKSPACES: [workspaceId],
    OUTREACH_MAILBOX_OWNERSHIP_ENABLED: enabled,
  };
  const engine = {
    call: async (actor, method, path) => {
      counters.lookups++;
      assert.equal(actor.workspaceId, workspaceId);
      assert.equal(method, 'GET');
      assert.equal(path, '/canonical-companies/' + companyId);
      return {
        status: 200,
        body: {
          data: {
            company: {
              id: companyId,
              status: 'ENRICHED',
              contacts: [
                {
                  id: contactId,
                  fullName: 'Fixture Contact',
                  affiliationStatus: 'CURRENT',
                  nameDerivedPendingReview: false,
                  avatarUrl: '/api/contact-avatars/' + contactId + '/' + uuid(17),
                  contactPoints: [
                    {
                      id: uuid(18),
                      type: 'email',
                      value: senderEmail,
                      status: 'VALID',
                      verificationState: 'VALID',
                    },
                    { id: uuid(37), type: 'whatsapp', value: '+' + chatPhone, status: 'VALID' },
                  ],
                },
              ],
            },
          },
        },
      };
    },
  };
  const service = new ContactAvatarsService(
    {},
    engine,
    undefined,
    {
      configured: true,
      query: async (sql) => ({
        rows: sql.includes('FROM channels.chat_conversations')
          ? [{ id: chat.threadId, primary_pn_jid: chatPhone + '@s.whatsapp.net' }]
          : [],
      }),
    },
    {
      decryptSecret: () => {
        counters.opens++;
        return JSON.stringify({ from: [senderEmail], kind: 'REPLY' });
      },
    },
    config,
  );
  const tx = {
    outreachMailbox: {
      findFirst: async () => ({ id: boxId }),
      findMany: async ({ where }) => {
        if (boxKind === 'shared' && where.OR.some((rule) => rule.kind === 'shared')) {
          return [{ id: boxId, workspaceId, kind: 'shared', ownershipVersion: 1 }];
        }
        if (!where.OR.some((rule) => rule.ownerUserId === owner.userId)) return [];
        return [
          {
            id: boxId,
            workspaceId,
            kind: 'personal',
            membershipId: uuid(19),
            ownerUserId: owner.userId,
            ownershipVersion: 1,
            ownershipSince: new Date(Date.now() - 10000),
          },
        ];
      },
    },
    outreachBatch: { findFirst: async () => null },
    purchaseSource: {
      findMany: async ({ where, select }) => {
        assert.equal(where.workspaceId, workspaceId);
        assert.equal(where.origin, 'mail');
        assert.deepEqual(select, { id: true });
        return where.id.in
          .filter((id) => sourceAccounts.has(id) && !where.account.notIn.includes(sourceAccounts.get(id)))
          .map((id) => ({ id }));
      },
    },
    membership: {
      findUnique: async ({ where }) => {
        const userId = where.userId_workspaceId.userId;
        return { id: userId === owner.userId ? uuid(19) : uuid(20), userId, role: 'admin', status: 'active' };
      },
      findFirst: async () => ({ id: uuid(19) }),
    },
    $queryRaw: async (strings) => {
      const query = strings.join('?');
      if (query.includes('FROM public.session')) return [{ expiresAt: new Date(owner.exp * 1000) }];
      if (query.includes('FROM public.membership')) return [{ valid: true }];
      return [{ id: boxId, version: 1, address: 'employee@example.invalid' }];
    },
    followupMessage: {
      findMany: async ({ where, select }) => {
        const message = where.AND?.[0]?.AND?.[0]?.workspaceId ? where.AND[0].AND[0] : where.AND?.[0];
        if (!message?.workspaceId) counters.unscopedReads++;
        if (where.replyId) return [];
        if (enabled && message) {
          assert.equal(message.erasureHoldAt, null);
          assert(select.thread.select.messages.where.AND[0].AND.includes(message));
        }
        const messages = [
          { id: messageId, erasedAt: null, account: boxId },
          { id: otherMail.externalId, erasedAt: null, account: sourceAccounts.get(otherMail.id) },
          { id: erasedMessageId, erasedAt: new Date(), account: boxId },
        ];
        return messages
          .filter((row) => where.id.in.includes(row.id) && (where.erasedAt !== null || !row.erasedAt))
          .filter(
            (row) =>
              !message || row.account === 'shared' || message.AND[0].OR[0].mailboxId.in.includes(row.account),
          )
          .map(({ id }) => ({ id, thread: null, reply: null, encryptedPendingContent: 'synthetic', subjects: [] }));
      },
    },
    followupThread: {
      findMany: async ({ where }) =>
        where.AND[0].OR[0].mailboxId.in.includes(boxId) && where.messages.some && where.messages.none
          ? [{ id: threadId }]
          : [],
    },
    outreachRecipientReview: {
      findMany: async ({ where }) =>
        where.AND[0].OR[0].mailboxId.in.includes(boxId) && where.send.is.mailboxAddress.in.length
          ? [{ id: reviewId, draftId }]
          : [],
    },
    followupTouch: {
      findMany: async () => {
        counters.touches++;
        return [];
      },
    },
  };
  return { service, tx, counters, config, sourceAccounts };
}

test('a purchase without a thread id never uses another administrator’s personal mail to identify a sender', async () => {
  const { tx, service, counters } = fixture();
  assert.deepEqual(await service.preparePurchaseProjectTargetsTx(tx, peer, [project]), []);
  assert.equal(counters.opens, 0);
  const targets = await service.preparePurchaseProjectTargetsTx(tx, owner, [project]);
  assert.equal(targets[0]?.mailSources[0].senderEmail, senderEmail);
  const avatars = await service.hydratePurchaseProjectAvatars(owner, targets);
  assert.equal(avatars.get(projectId)?.contactId, contactId);
  assert.equal(counters.opens, 1);
  assert.equal(counters.lookups, 1);
  assert.equal(counters.unscopedReads, 0);
});

test('a pending sender and an outbound review need readable sources from the same actor', async () => {
  const { tx, service, counters, config } = fixture();
  const scope = await mailboxReadScope(tx, owner, config);
  assert.deepEqual(await service.prepareInboundThreadTargetsTx(tx, peer, [thread]), []);
  assert.deepEqual(await service.prepareInboundThreadTargetsTx(tx, peer, [thread], scope), []);
  assert.equal(
    (await service.prepareInboundThreadTargetsTx(tx, owner, [thread], scope))[0]?.senderEmail,
    senderEmail,
  );
  const review = {
    id: reviewId,
    draftId,
    contactRef: companyId,
    contactPointId: null,
    recipientEmail: senderEmail,
  };
  await service.prepareRecipientReviewTargetsTx(tx, peer, [review]);
  await service.prepareRecipientReviewTargetsTx(tx, owner, [{ ...review, draftId: uuid(30) }]);
  assert.equal(counters.touches, 0);
  await service.prepareRecipientReviewTargetsTx(tx, owner, [review]);
  assert.equal(counters.touches, 1);
  await service.prepareOutreachReplyTargetsTx(tx, peer, [
    { id: replyId, contactRef: companyId, kind: 'REPLY', recipientEmail: senderEmail },
  ]);
  assert.equal(counters.unscopedReads, 0);
  assert.equal(counters.lookups, 0);
});

test('a disabled flag hides classified mail and preserves independent chat and pure legacy evidence', async () => {
  const { tx, service, counters } = fixture(false);
  const mixed = { ...project, sources: [chat, { ...mail, deliveryBuyerCompanyId: uuid(33) }] };
  const targets = await service.preparePurchaseProjectTargetsTx(tx, peer, [mixed], null);
  assert.deepEqual(targets, [{ projectId, companyId, chatThreadIds: [chat.threadId], mailSources: [] }]);
  assert.deepEqual(await service.prepareInboundThreadTargetsTx(tx, peer, [thread], null), []);
  tx.outreachMailbox.findFirst = async () => null;
  tx.outreachBatch.findFirst = async () => ({ id: uuid(34) });
  assert.deepEqual(await service.preparePurchaseProjectTargetsTx(tx, peer, [project]), []);
  assert.equal(counters.opens, 0);
  tx.outreachBatch.findFirst = async () => null;
  assert.equal((await service.preparePurchaseProjectTargetsTx(tx, peer, [project]))[0]?.mailSources.length, 1);
  assert.equal(counters.opens, 1);
  const legacyPending = { ...project, sources: [chat, { ...mail, summary: 'PENDING_SENDER_VERIFICATION' }] };
  assert.deepEqual(await service.preparePurchaseProjectTargetsTx(tx, peer, [legacyPending]), []);
  assert.deepEqual(await service.preparePurchaseProjectTargetsTx(tx, { ...owner, role: 'member' }, [project]), []);
  assert.equal(counters.opens, 1);
});

for (const [label, changes, account, enabled, expected, boxKind] of [
  ['pending sender', { summary: 'PENDING_SENDER_VERIFICATION' }, boxId, true, null],
  ['pending link in a shared mailbox', { summary: 'PENDING_OUTBOUND_LINK' }, boxId, true, null, 'shared'],
  ['pasted mail', { summary: 'MANUAL_MAIL_REVIEW' }, 'shared', true, null],
  ['pasted mail after rollback', { summary: 'MANUAL_MAIL_REVIEW' }, 'shared', false, null],
  ['erased inbound', { summary: 'INBOUND_MESSAGE', externalId: erasedMessageId }, boxId, true, null],
  ['missing original', { externalId: uuid(38) }, boxId, true, null],
  ['malformed reference', { externalId: 'invalid' }, boxId, true, null],
  ['hidden pending sender', { summary: 'PENDING_SENDER_VERIFICATION' }, uuid(39), true, contactId],
  ['hidden verified mail', { deliveryBuyerCompanyId: uuid(42) }, uuid(39), true, contactId],
  ['hidden mail after rollback', { summary: 'PENDING_OUTBOUND_LINK' }, boxId, false, contactId],
]) {
  test(`purchase WhatsApp avatar stays consistent alone and beside a verified inquiry: ${label}`, async () => {
    const { service, tx, counters, config, sourceAccounts } = fixture(enabled, boxKind);
    sourceAccounts.set(otherMail.id, account);
    const mixed = { ...project, id: uuid(40), sources: [chat, { ...otherMail, ...changes }] };
    const scope = enabled ? await mailboxReadScope(tx, owner, config) : null;
    const seen = [];
    for (const page of [[mixed], [mixed, project]]) {
      const targets = await service.preparePurchaseProjectTargetsTx(tx, owner, page, scope);
      const avatars = await service.hydratePurchaseProjectAvatars(owner, targets);
      seen.push(avatars.get(mixed.id)?.contactId ?? null);
      if (page.length === 2 && enabled) assert.equal(avatars.get(projectId)?.contactId, contactId);
    }
    assert.deepEqual(seen, [expected, expected]);
    assert.equal(counters.opens, enabled ? 1 : 0);
    assert.equal(counters.unscopedReads, 0);
  });
}
