import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { evaluateT0Channels } from '../../packages/shared/dist/outreach-t0.js';
import { hashOutreachDrafts } from '../../apps/server/dist/outreach/outreach-content.js';
import { PiiCryptoService } from '../../apps/server/dist/shared/pii-crypto.service.js';
import { FollowupMailLinksService } from '../../apps/server/dist/followup/mail-links.service.js';
import { parseEmail } from '../../apps/server/dist/outreach/outreach-email-ingest.js';
import { manualReplyHeaders } from '../../apps/server/dist/outreach/manual-reply-headers.js';
import { recordMarketingEvidence } from '../../apps/server/dist/outreach/outreach-marketing-evidence.js';
import { allowsEmailOutreach, allowsVerifiedReply, EngineContactEligibilityChecker } from '../../apps/server/dist/outreach/outreach-eligibility.checker.js';
import { evaluateEmailJurisdiction, evaluateVerifiedReplyJurisdiction } from '../../apps/server/dist/outreach/outreach-jurisdiction.js';
import { OutreachSendService } from '../../apps/server/dist/outreach/outreach-send.service.js';

const markets = ['PL', 'CZ', 'DK', 'IT', 'ES', 'CH', 'CA', 'CN'];
const blocked = 'OUTREACH_CONSENT_NOT_VERIFIED';
const email = 'purchasing@example.invalid';
const noop = async () => {};

// In-memory repositories, no SMTP. Exercise the actual batch, approval, retry,
// preflight and locked dispatch decisions, including the worker's claim binding.
function approvedBatch(countryCode, mode) {
  const workspaceId = randomUUID(), userId = randomUUID(), batchId = randomUUID();
  const actor = { kind: 'service', jobCode: 'outreach_send', workspaceId, principalId: randomUUID(), attemptId: randomUUID() };
  const tenant = { workspaceId, userId, role: 'admin' };
  const draft = {
    id: randomUUID(), batchId, contactRef: randomUUID(), contactPointId: randomUUID(), recipientEmail: email,
    status: 'APPROVED', approvedAt: new Date(), approvedBy: userId, countryCode, subject: 'Offer', body: 'Catalogue',
  };
  draft.contentHash = hashOutreachDrafts([draft]);
  const approval = {
    id: randomUUID(), contentHash: draft.contentHash, purpose: 'ORDINARY', decidedBy: userId,
    decidedAt: draft.approvedAt, expiresAt: new Date(Date.now() + 60_000), retryOfSendId: null,
  };
  const grant = { batchId, authorizationId: randomUUID(), campaignId: randomUUID(), action: {}, maxUses: 1 };
  const batch = {
    status: 'QUEUED', contentHash: draft.contentHash, authorizationId: grant.authorizationId,
    drafts: [draft], approvals: [approval], sends: [],
  };
  if (mode === 'retry') {
    const prior = { id: randomUUID(), draftId: draft.id, attempt: 1, deliveryState: 'NOT_SENT', status: 'FAILED' };
    batch.sends.push(prior);
    batch.approvals.push({ ...approval, id: randomUUID(), retryOfSendId: prior.id });
  }
  const approvalId = batch.approvals.at(-1).id;
  const claim = { workspaceId, batchId, draftId: draft.id, id: randomUUID(), purpose: 'ORDINARY',
    claimToken: randomUUID(), attempts: 1 };
  const job = { ...claim, state: 'CLAIMED', approvalId, senderApprovalId: approvalId,
    senderPrincipalId: actor.principalId, senderAuthorityVersion: randomUUID() };
  const events = [], reads = [];
  const tx = {
    async $queryRaw(sql) {
      const query = sql.join(' ');
      if (query.includes('FROM public.followup_service_principal')) {
        return [{ id: actor.principalId, revision: '1', authorityVersion: job.senderAuthorityVersion }];
      }
      if (query.includes('FROM public.outreach_send_job j')) return [job];
      if (query.includes('AS context_ok')) return [{ context_ok: true, blocked: false, pending: false }];
      return [];
    },
    $executeRaw: noop,
    workspace: { findUnique: async () => ({ status: 'ACTIVE', followupClass: { version: 1 } }) },
    followupWorkspaceClass: { findUnique: async () => ({ dataClass: 'sandbox', version: 1 }) },
    outreachBatch: { findFirst: async ({ select }) => select?.drafts ? { drafts: [], sends: [] } : batch },
    outreachDraft: { findFirst: async () => draft },
    outreachBatchEvent: { create: async ({ data }) => events.push(data) },
    outreachSend: { findFirst: async () => batch.sends.at(-1) ?? null, create: () => assert.fail('send reservation') },
    outreachSendJob: { findFirst: async () => mode === 'manual' || mode === 'stale' ? null : job },
    outreachRecipientReview: { findMany: async () => [] },
    outreachConsent: {
      findMany: async () => { reads.push('preflight'); return []; },
      findFirst: async ({ where }) => {
        assert.deepEqual(where, { workspaceId, contactRef: draft.contactRef, channel: 'email' });
        reads.push('handoff');
        return null;
      },
    },
  };
  const service = Object.assign(Object.create(OutreachSendService.prototype), {
    config: { OUTREACH_SEND_BATCH_LIMIT: 1 }, gate: { assertEnabled() {} }, fallbackInFlight: new Set(),
    prisma: { withWorkspace: async (ws, run) => { assert.equal(ws, workspaceId); return run(tx); } },
    controls: { assertHealthy: noop }, health: { assertBatchAllowed: async () => ({}) },
    audit: { record: noop }, persistAuditPackage: noop,
    transport: { ensureConfigured() {}, send: () => assert.fail('SMTP') },
    authorizationIssuer: { issue: async () => ({ authorization: { id: grant.authorizationId } }) },
    authorization: { authorizeBatch: async () => grant },
  });
  return { service, tenant, actor, claim, batchId, draft, grant, approval, events, reads, tx };
}

for (const countryCode of markets) {
  for (const mode of ['manual', 'worker', 'retry']) {
    test(`JURIS-01 ${countryCode} ${mode}: missing consent defers without reservation`, async () => {
      const f = approvedBatch(countryCode, mode);
      const result = mode === 'manual'
        ? await f.service.sendManually(f.tenant, f.batchId, { draftId: f.draft.id, manualSingle: true })
        : await f.service.sendBatch(f.actor, f.batchId, [f.claim]);
      assert.deepEqual(f.reads, ['preflight', 'handoff']);
      assert.equal(result.sent, 0);
      assert.equal(result.deferred, 1);
      assert.equal(result.results[0].error, blocked);
      assert.ok(f.events.some(e => e.type === 'DRAFT_DEFERRED' && e.detail.code === blocked));
    });
  }
  test(`JURIS-01 ${countryCode} approval cannot reuse a stale positive preflight`, async () => {
    const f = approvedBatch(countryCode, 'stale');
    const result = await f.service.prepareDispatch(f.tenant, f.grant, { draft: f.draft, approval: f.approval },
      { mode: 'memory' }, '', '', 1, null, { marketingEvidence: 'consent', footerLines: [] }, true,
      { execution: { startedAt: new Date() } });
    assert.deepEqual(f.reads, ['handoff']);
    assert.deepEqual(result, { status: 'DEFERRED', code: blocked });
  });
  test(`JURIS-01 ${countryCode} verified consent, portal and reply-only paths`, () => {
    const input = { countryCode: ' ' + countryCode.toLowerCase() + ' ', consentStatus: 'MISSING' };
    for (const consentStatus of ['MISSING', 'UNKNOWN', 'OPT_IN']) {
      assert.equal(evaluateEmailJurisdiction({ ...input, consentStatus, marketingEvidence: 'purpose' }).allowed, false);
    }
    assert.equal(evaluateEmailJurisdiction({ ...input, marketingEvidence: 'consent' }).allowed, false);
    assert.equal(evaluateEmailJurisdiction({ ...input, consentStatus: 'OPT_IN', marketingEvidence: 'consent' }).allowed, true);
    assert.equal(evaluateEmailJurisdiction({ ...input, consentStatus: 'OPT_OUT', marketingEvidence: 'consent' }).allowed, false);
    const portal = evaluateT0Channels({ ...input, formUrl: 'https://purchasing.example.invalid/portal' });
    assert.equal(portal.jurisdictionPolicy, 'CONSENT_REQUIRED');
    assert.equal(portal.channels.form.allowed, true);
    const inbound = body => manualReplyHeaders(parseEmail([
      'From: ' + email, 'Message-ID: <inquiry@example.invalid>', 'In-Reply-To: <parent@example.invalid>', '', body,
    ].join('\r\n')));
    const source = { ...inbound('Please send me a quote.'), countryCode, replyId: randomUUID(),
      threadId: randomUUID(), messageId: randomUUID() };
    assert.equal(inbound('Thanks.')?.requestedQuote, undefined);
    assert.equal(evaluateVerifiedReplyJurisdiction({ ...source, requestedQuote: undefined },
      { consentStatus: 'MISSING' }).allowed, false);
    assert.equal(evaluateVerifiedReplyJurisdiction(source, { consentStatus: 'MISSING' }).allowed, true);
    assert.equal(evaluateVerifiedReplyJurisdiction(source, { consentStatus: 'OPT_OUT' }).allowed, false);
    assert.equal(evaluateVerifiedReplyJurisdiction({ ...source, replyId: null }, { consentStatus: 'MISSING' }).allowed, false);
    const point = randomUUID();
    const outcome = { countryCode, found: true, contactPointId: point, state: 'VALID', allowedActions: ['reply'],
      d3Policy: { emailPolicy: 'CONSENT_REQUIRED', emailAllowedNow: false, complianceTag: portal.complianceTag } };
    assert.equal(allowsVerifiedReply(outcome, point, countryCode), true);
    assert.equal(allowsEmailOutreach(outcome, point), false);
    assert.equal(allowsVerifiedReply(outcome, randomUUID(), countryCode), false);
    assert.equal(allowsVerifiedReply({ ...outcome, state: 'INVALID' }, point, countryCode), false);
  });
}

for (const revokeBeforeBody of [false, true]) {
  test(`JURIS-01 draft-bound proof and exact eligibility through sandbox transport, revoke=${revokeBeforeBody}`, async () => {
    const { service, tenant, draft, tx, events, batchId, approval } = approvedBatch('PL', 'manual');
    const { workspaceId } = tenant;
    const crypto = new PiiCryptoService({ PII_ENCRYPTION_KEY: randomBytes(32).toString('hex') });
    const sender = new FollowupMailLinksService(crypto).addressKeys(workspaceId, email)[0];
    const buyerCompanyId = randomUUID(), deliveryId = randomUUID(), touchId = randomUUID();
    const replyId = randomUUID(), consentQuote = 'I agree to receive marketing emails.';
    const consent = { id: randomUUID(), status: 'OPT_IN', contactRef: draft.contactRef };
    draft.followupTouch = { id: touchId, deliveryId, delivery: { engagement: { buyerCompanyId } } };
    Object.assign(tenant, { jti: randomUUID(), exp: Math.floor(+approval.expiresAt / 1000) });
    let current = consent, checks = 0, bodies = 0;
    const raw = tx.$queryRaw;
    tx.$queryRaw = async sql => {
      const query = sql.join(' ');
      if (query.includes('FROM public.membership')) return [{ valid: true }];
      if (query.includes('FROM public.session') || query.includes('FROM public.outreach_send s')) {
        return [{ expiresAt: approval.expiresAt }];
      }
      return raw(sql);
    };
    tx.outreachConsent.findFirst = async () => current;
    tx.outreachConsent.findMany = async () => [current];
    tx.outreachBatch.update = noop;
    tx.outreachBatchEvent.findFirst = async ({ where }) => events.findLast(e => e.type === where.type);
    tx.followupTouch = { findUnique: async () => draft.followupTouch };
    tx.outreachReply = { findFirst: async ({ where }) => {
      assert.equal(where.id, replyId);
      assert.equal(where.contactRef, draft.contactRef);
      assert.equal(where.followupMessage.thread.touch.deliveryId, deliveryId);
      return { recipientEmail: email, snippet: consentQuote, receivedAt: new Date(),
        followupMessage: { subjects: [{ subjectId: sender }] } };
    } };
    tx.outreachSend.findMany = async () => [];
    tx.outreachSend.create = async () => ({ id: randomUUID() });
    await recordMarketingEvidence(tx, tenant, draft.id, {
      purpose: 'marketing', basis: 'consent', sourceRef: replyId, consentReplyId: replyId, consentQuote,
      recipientEmail: email, subject: draft.subject, body: draft.body,
    }, crypto);
    service.config.OUTREACH_ENGINE_ELIGIBILITY_ENABLED = true;
    service.config.OUTREACH_UNSUBSCRIBE_BASE_URL = 'https://sender.example.invalid';
    service.authorization.consumeForDraft = async () => 1;
    const eligibility = new EngineContactEligibilityChecker({ call: async (_tenant, method, path, { body }) => {
      assert.equal(method, 'POST');
      assert.equal(path, '/outreach/contact-eligibility');
      assert.deepEqual(body, { workspaceId, emails: [email], buyerCompanyId,
        contactPointId: draft.contactPointId, hasExplicitConsent: true });
      checks++;
      const results = [{ emailHash: createHash('sha256').update(email).digest('hex'), countryCode: draft.countryCode,
        buyerCompanyId, contactPointId: draft.contactPointId, diffusionCommerciale: null, found: true,
        state: 'VALID', allowedActions: ['display', 'match', 'outreach', 'reply'],
        d3Policy: { emailPolicy: 'CONSENT_REQUIRED', emailAllowedNow: true, complianceTag: 'PL:CONSENT_REQUIRED' } }];
      return { status: 200, body: { data: { results } } };
    } }, {});
    Object.assign(service, {
      crypto, eligibility, checkCapacity: async () => ({ action: 'ALLOW' }),
      dnc: { check: async () => new Map() }, followupMail: { recordOutbound: noop },
      followupDraft: { verifySend: async () => ({ touchId, deliveryId, source: {} }), requireCurrentLink() {}, recheckDraft: noop },
      evidence: { verifyEmail: async () => ({ fingerprint: 'proof', validUntil: +approval.expiresAt }), recheckEmail: noop },
      unsubscribe: { issue: async () => ({ token: randomUUID(), tokenId: randomUUID() }) },
      finishDispatch: noop, journalReceipt: noop,
    });
    service.transport.send = async (message, _credentials, sandbox) => {
      assert.equal(sandbox, true);
      if (revokeBeforeBody) current = null;
      await message.beforeBodySubmit();
      bodies++;
      return { messageId: message.messageId };
    };
    const result = await service.sendManually(tenant, batchId, { draftId: draft.id, manualSingle: true });
    assert.equal(checks, 2);
    assert.equal(bodies, revokeBeforeBody ? 0 : 1);
    assert.equal(result.sent, bodies);
    assert.equal(result.results[0].error, revokeBeforeBody ? blocked : undefined);
  });
}
