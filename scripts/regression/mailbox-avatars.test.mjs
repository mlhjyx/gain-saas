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
const owner = {
  workspaceId,
  userId: uuid(13),
  role: 'admin',
  jti: uuid(14),
  exp: Math.floor(Date.now() / 1000) + 3600,
};
const peer = { ...owner, userId: uuid(15), jti: uuid(16) };

function fixture(enabled = true) {
  const counters = { opens: 0, lookups: 0, unscopedReads: 0, touches: 0 };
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
    undefined,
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
        if (message && !message.AND[0].OR[0].mailboxId.in.includes(boxId)) return [];
        if (enabled && message) {
          assert.equal(message.erasureHoldAt, null);
          assert(select.thread.select.messages.where.AND[0].AND.includes(message));
        }
        return [{ id: messageId, thread: null, reply: null, encryptedPendingContent: 'synthetic', subjects: [] }];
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
  return { service, tx, counters, config };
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
  const chat = { ...mail, id: uuid(31), origin: 'chat', kind: 'whatsapp', threadId: uuid(32) };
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
  assert.deepEqual(await service.preparePurchaseProjectTargetsTx(tx, { ...owner, role: 'member' }, [project]), []);
  assert.equal(counters.opens, 1);
});
