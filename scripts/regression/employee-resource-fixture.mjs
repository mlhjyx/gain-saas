// E04-B4. Reuse the private PG18 cluster, actual B3 controller, signed test
// sessions and real organizational decisions. No provider or HTTP listener.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID as id } from 'node:crypto';
import { migration } from './employee-postgres-fixture.mjs';
import { api, command, createSharingFixture } from './employee-sharing-fixture.mjs';

export { api, command };
export const resourceMigration = '20261227090700_employee_resource_approval';
export const resourceRoot = '/api/employees/resource-approvals';
const { EmployeeResourceApprovalController } = api('./dist/tenant/employee-resource-approval.controller.js');
const { EmployeeResourceApprovalService } = api('./dist/tenant/employee-resource-approval.service.js');
const { engineDigest } = api('./dist/bff/discovery-dispatch-state.js');

const { PiiCryptoService } = api('./dist/shared/pii-crypto.service.js');
const { digest } = api('./dist/content-evidence/content-evidence.service.js');
const hash = input => createHash('sha256').update(input).digest('hex');

export const makeQuoteFile = (content = 'Approved offer: 12.50 USD per unit.', fields = {}) => ({
  bytes: Buffer.from(content), filename: 'private-same-name.txt', mime: 'text/plain', ...fields,
});

export function quoteTarget(quote, attachment) {
  return { quoteVersionId: quote.quoteVersionId,
    ...(attachment && { attachmentId: attachment.id, contentHash: attachment.sha256 }) };
}

export function resourceServiceConfig() {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    ENGINE_JWT_PRIVATE_KEY: privateKey.export({ format: 'pem', type: 'pkcs8' }),
    ENGINE_JWT_ISSUER: 'https://issuer.example.invalid', ENGINE_JWT_KEY_ID: id(),
    ENGINE_JWT_AUDIENCE: 'global-backend', ENGINE_ORIGIN: 'https://engine.example.invalid',
    EMPLOYEE_RESOURCE_API_CLIENT_CN: 'synthetic-resources-api', EMPLOYEE_LEAD_API_CLIENT_CN: 'synthetic-lead-api',
    R4_DISCOVERY_CONTACT_WORKER_CN: 'synthetic-discovery-worker',
  };
}

export function createResourceFixture() {
  const sharing = createSharingFixture();
  const quoteCrypto = new PiiCryptoService({ PII_ENCRYPTION_KEY: randomBytes(32).toString('hex') });
  const { scoped, query, request, memberVersion } = sharing;
  let app, serviceConfig;

  async function prepare({ migrate = true } = {}) {
    const clients = await sharing.prepare();
    app = clients.app;
    if (migrate) await clients.owner.query(migration(resourceMigration));
    serviceConfig = resourceServiceConfig();
    return clients;
  }

  function withConfig(f, patch) {
    const config = { ...f.config, ...patch };
    return { ...f, config,
      resourceApproval: new EmployeeResourceApprovalController(new EmployeeResourceApprovalService(app, config)) };
  }

  async function workplace() {
    const f = await sharing.workplace();
    return withConfig(f, { ...serviceConfig, EMPLOYEE_RESOURCE_ENABLED: true, EMPLOYEE_RESOURCE_WORKSPACES: [f.ws] });
  }

  // A B3 authority and a specific current read grant are separate. Set
  // share=false to exercise an existing direct reader or a missing grant.
  async function resources(f, { responsible = f.wang, recipient = f.li, share = true, departmentId = null,
    withBuyer = false } = {}) {
    const refs = await sharing.resources(f, responsible);
    // Establish the commercial relationship before B3 captures project responsibility.
    if (withBuyer) {
      refs.buyerId = id();
      await app.withWorkspace(f.ws, async tx => {
        await tx.purchaseBuyer.create({ data: { workspaceId: f.ws, sellerCompanyId: refs.sellerCompanyId,
          id: refs.buyerId, name: 'Synthetic buyer' } });
        await tx.purchaseProject.update({ where: { id: refs.projectId }, data: { buyerId: refs.buyerId } });
      });
    }
    const scope = departmentId ? { scope: 'department', departmentId } : {};
    const projectAuthorityId = await sharing.authority(f, 'project.read', refs.projectId, scope);
    const projectGrantId = share ? await sharing.grant(f, projectAuthorityId, recipient) : null;
    return { ...refs, projectAuthorityId, projectGrantId };
  }

  async function addQuote(f, s, {
    projectId = s.projectId, quoteId = id(), revision = 1, status = 'confirmed', files = [makeQuoteFile()],
    override = {}, fields = {}, validUntil = new Date(Date.now() + 3600000),
  } = {}) {
    const { buyerId, sellerCompanyId } = s;
    assert.ok(buyerId, 'bind the buyer before creating the project authority');
    const workspaceId = f.ws, sourceId = id(), conversationId = id(), quoteVersionId = id();
    const attachments = files.map((entry, ordinal) => ({
      id: id(), workspaceId, quoteVersionId, ordinal, originalFilename: entry.filename, verifiedMimeType: entry.mime,
      byteLength: entry.size ?? entry.bytes.length, sha256: entry.hash ?? hash(entry.bytes),
      contentCiphertext: quoteCrypto.encryptSecret(entry.encryptedFor ?? workspaceId,
        entry.base64 ?? entry.bytes.toString('base64'), 'purchase_quote_attachment').ciphertext,
    }));
    const terms = {
      modelOrOfferingRefs: ['Private product designation'], quantityTerms: { min: '1', max: '200', unit: 'units' },
      currency: 'USD', priceTerms: { unitPrice: '12.50', totalPrice: '25.00', note: 'Private sales note' },
      incoterm: 'FCA', namedPlace: 'Private dock', leadTimeTerms: { value: 15, unit: 'days', startEvent: 'Order' },
      paymentTerms: 'Deposit', specialDiscount: status === 'approved' || status === 'pending_approval',
      pendingFields: [], renderedSummary: 'Private summary', ...fields,
    };
    const manifest = attachments.map(a => ({
      ordinal: a.ordinal, filename: a.originalFilename, mime: a.verifiedMimeType, sha256: a.sha256,
    }));
    const data = {
      id: quoteVersionId, workspaceId, projectId, sellerCompanyId, buyerId, quoteId, revision, conversationId, status,
      recipientBindingHash: hash(id()), createdByMembershipId: f.wang.membershipId, ...terms, validUntil,
      termsDigest: digest({ ...terms, validUntil: validUntil.toISOString() }), attachmentManifestDigest: digest(manifest),
      ...(status === 'confirmed' && { confirmedByMembershipId: f.wang.membershipId, confirmedAt: new Date() }),
      ...(status === 'approved' && { approvedByMembershipId: f.chen.membershipId, approvedAt: new Date(),
        specialDiscountReason: 'Confidential cost exception' }),
      ...(status === 'revoked' && { revokedByMembershipId: f.chen.membershipId, revokedAt: new Date() }),
      ...override,
    };
    await app.withWorkspace(workspaceId, async tx => {
      await tx.purchaseSource.create({ data: {
        id: sourceId, workspaceId, sellerCompanyId, kind: 'whatsapp', origin: 'chat', threadId: conversationId,
        account: 'synthetic', externalId: id(), digest: hash(id()), summary: 'Private conversation', occurredAt: new Date(),
      } });
      await tx.purchaseLink.create({ data: { workspaceId, projectId, sourceId } });
      await tx.purchaseQuoteVersion.create({ data });
      if (attachments.length) await tx.purchaseQuoteAttachment.createMany({ data: attachments });
    });
    return { quoteVersionId, quoteId, revision, attachments, sourceId, status, validUntil: validUntil.toISOString() };
  }

  // Keep the immutable request snapshot and attempt digest consistent with
  // taskRunProjection. The test database never dispatches the synthetic row.
  async function attempt(f, taskId, { requestedBy = f.wang.userId, createdAt = new Date(), attempt = 1,
    confirmed = true, engineRunId = confirmed ? id() : null, status = confirmed ? 'DONE' : 'RUNNING' } = {}) {
    const taskRunId = id(), planId = id(), attemptKey = id();
    const body = { attemptId: attemptKey, taskRef: { taskId, taskRunId } };
    const dispatchSnapshot = { workspaceId: f.ws, requestedBy, planId, body };
    const engineRequestSha256 = engineDigest(f.ws, requestedBy, planId, body);
    await app.withWorkspace(f.ws, tx => tx.taskRun.create({ data: {
      id: taskRunId, workspaceId: f.ws, taskId, requestedBy, engineRunId, planId, attemptKey,
      status, attempt, createdAt, startedAt: createdAt, finishedAt: status === 'DONE' ? createdAt : null,
      dispatchState: confirmed ? 'CONFIRMED' : 'VERIFYING', dispatchVersion: 3, dispatchSnapshot, engineRequestSha256,
    } }));
    return { taskId, taskRunId, engineRunId, planId, attemptKey, engineRequestSha256, createdAt };
  }

  async function run(f, refs, { recipient = f.li, share = true, departmentId = null, historyFrom = null,
    ...attemptOptions } = {}) {
    const { taskId } = refs;
    const scope = departmentId ? { scope: 'department', departmentId } : {};
    const taskAuthorityId = await sharing.authority(f, 'task.read', taskId, scope);
    const taskGrantId = share ? await sharing.grant(f, taskAuthorityId, recipient) : null;
    const runAuthorityId = await sharing.authority(f, 'run.read', taskId, { ...scope, historyFrom });
    const grantOptions = historyFrom ? { historyFrom: historyFrom.toISOString() } : {};
    const runGrantId = share ? await sharing.grant(f, runAuthorityId, recipient, grantOptions) : null;
    return { taskAuthorityId, taskGrantId, runAuthorityId, runGrantId, ...await attempt(f, taskId, attemptOptions) };
  }

  async function authority(f, parentId, action, {
    purpose = action.startsWith('document.') ? 'email' : action === 'run.result' ? 'run' : 'project',
    fieldScope = null, quoteVersionId = null, attachmentId = null, companyId = null, documentId = null,
    contentHash = null, parseRevision = null, taskRunId = null, decisionRef = id(),
    expiresAt = new Date(Date.now() + 2700000),
  } = {}) {
    const [row] = await scoped(f.ws, () => query(`INSERT INTO employee_resource_authority
      (workspace_id,authority_id,action,purpose,field_scope,quote_version_id,attachment_id,company_id,
        document_id,content_hash,parse_revision,task_run_id,decision_ref,expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
    [f.ws, parentId, action, purpose, fieldScope, quoteVersionId, attachmentId, companyId,
      documentId, contentHash, parseRevision, taskRunId, decisionRef, expiresAt]));
    return row?.id;
  }

  async function retire(f, authorityId) {
    const rows = await scoped(f.ws, () => query(`UPDATE employee_resource_authority SET revoked_at=clock_timestamp()
      WHERE id=$1 AND revoked_at IS NULL RETURNING id`, [authorityId]));
    assert.deepEqual(rows, [{ id: authorityId }]);
  }

  async function catalog(f, who = f.leader) {
    return (await f.resourceApproval.list(await request(f, who, resourceRoot))).data;
  }

  async function approval(f, authorityId, person = f.li, patch = {}) {
    const row = (await catalog(f)).authorities.find(a => a.id === authorityId);
    assert.ok(row, 'expected a current resource authority');
    return command({ authorityId, membershipId: person.membershipId, version: row.version,
      memberVersion: await memberVersion(f, person), expiresAt: new Date(Date.now() + 1200000).toISOString(), ...patch });
  }

  async function approve(f, body, who = f.leader) {
    const req = await request(f, who, resourceRoot + '/grants', 'POST', body);
    return (await f.resourceApproval.approve(req, body)).data;
  }

  // The isolated registrar cannot inspect quote data. Obtain its exact live
  // version through the app role, then exercise the guarded approval endpoint.
  async function assertQuoteDenied(f, authorityId, input) {
    const entries = await app.withWorkspace(f.ws, tx => tx.$queryRaw`
      SELECT version,grant_id FROM public.app_employee_resource_catalog(
        ${f.chen.userId}::uuid,${f.leader.claims.jti}::text) WHERE authority_id=${authorityId}::uuid`);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].grant_id, null);
    assert.match(entries[0].version, /^[0-9a-f]{64}$/u);
    const member = await memberVersion(f, f.li);
    const body = input ?? command({ authorityId, membershipId: f.li.membershipId, memberVersion: member,
      version: entries[0].version, expiresAt: new Date(Date.now() + 1200000).toISOString() });
    assert.equal(body.authorityId, authorityId);
    assert.equal(body.version, entries[0].version);
    assert.equal(body.memberVersion, member);
    const view = await catalog(f);
    assert(!view.authorities.some(item => item.id === authorityId));
    assert(!view.grants.some(item => item.authorityId === authorityId));
    await assert.rejects(approve(f, body), error =>
      error.getStatus?.() === 409 && error.getResponse().error.code === 'RESOURCE_CHANGED');
    const rows = await scoped(f.ws, () => query(`SELECT
      (SELECT count(*)::int FROM employee_resource_grant WHERE authority_id=$1) AS grants,
      (SELECT count(*)::int FROM employee_resource_decision WHERE request_id=$2) AS decisions,
      (SELECT count(*)::int FROM audit_log WHERE workspace_id=$3 AND action='enterprise.resource.approve'
        AND (detail->>'authorityId'=$1::uuid::text OR detail->>'requestId'=$2::uuid::text)) AS audits`,
    [authorityId, body.requestId, f.ws]));
    assert.deepEqual(rows, [{ grants: 0, decisions: 0, audits: 0 }]);
  }

  async function grant(f, authorityId, person = f.li, patch = {}) {
    const result = await approve(f, await approval(f, authorityId, person, patch));
    assert.equal(result.replayed, false);
    return result.id;
  }

  async function revoke(f, grantId, body, who = f.leader) {
    if (!body) {
      const grant = (await catalog(f)).grants.find(row => row.id === grantId);
      assert.ok(grant, 'expected a current resource approval');
      body = command({ version: grant.version });
    }
    const req = await request(f, who, resourceRoot + '/grants/' + grantId + '/revoke', 'POST', body);
    return (await f.resourceApproval.revoke(req, grantId, body)).data;
  }

  function visible(f, person = f.li) {
    return app.withWorkspace(f.ws, tx => tx.$queryRaw`SELECT * FROM public.app_employee_resources(
      ${person.membershipId}::uuid) ORDER BY action,purpose,grant_id`);
  }

  return { ...sharing, sharing, prepare, withConfig, workplace, resources, run, attempt, authority, retire,
    addQuote, quoteCrypto, assertQuoteDenied, catalog, approval, approve, grant, revoke, visible };
}
