import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AdminEvidenceController } from '../../apps/server/dist/admin/evidence.controller.js';
import { AdminEvidenceService } from '../../apps/server/dist/admin/evidence.service.js';
import { api, createEmployeeFixture } from './employee-postgres-fixture.mjs';

const { ForbiddenException } = api('@nestjs/common');
const id = (n) => 'abcd0000-0000-4000-8000-' + String(n).padStart(12, '0');
const denied = (status) => (error) => error.getStatus?.() === status;

test('workspace audit accepts the existing query and validates exact filters', () => {
  const request = { admin: { opsUserId: id(1) } };
  let calls = 0;
  const controller = new AdminEvidenceController({
    audit(actor, workspace, q, filters) {
      calls++;
      assert.strictEqual(actor, request.admin);
      assert.equal(workspace, id(2));
      assert.equal(q, 'Inspect');
      assert.deepEqual(filters, { actorId: id(1), originalId: id(3), cursor: '' });
    },
  });
  controller.audit(request, id(2).toUpperCase(), ' Inspect ', id(1).toUpperCase(), ` ${id(3)} `);
  assert.throws(() => controller.audit(request, id(2), '', 'partial-id'), denied(400));
  assert.throws(() => controller.audit(request, id(2), '', id(1), [id(3), id(4)]), denied(400));
  assert.throws(() => controller.audit(request, id(2), '', '', '', 'x'.repeat(129)), denied(400));
  assert.equal(calls, 1);
});

test('workspace audit merges tied rows without gaps and resolves exact references under workspace RLS', async () => {
  const db = createEmployeeFixture({ autoCleanup: false });
  try {
    const { admin } = await db.prepareDatabase();
    const workspace = id(1),
      foreignWorkspace = id(2),
      viewer = id(3),
      operator = id(4),
      otherOperator = id(5);
    const docOperation = id(10),
      originalRequest = id(11),
      caseId = id(12),
      taskRun = id(13);
    const foreignRequest = id(14),
      foreignCase = id(15),
      foreignAudit = id(16),
      danglingAudit = id(17);
    const timestamp = (micros) => `2026-01-01T00:00:00.${micros}Z`;
    const access = {
      async require(tx, actor, ws, action) {
        assert.equal(action, 'audit.read');
        if (actor.opsUserId !== viewer || ws !== workspace) throw new ForbiddenException();
        await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${ws}, true)`;
        return { actions: ['audit.read', 'cost.read'] };
      },
    };
    const controller = new AdminEvidenceController(new AdminEvidenceService(admin, access));
    const request = { admin: { opsUserId: viewer } };
    const read = (q = '', actorId = '', originalId = '', cursor = '') =>
      controller.audit(request, workspace, q, actorId, originalId, cursor);

    const insertDocument = (auditId, actor, at, action = 'TRACE inspect') =>
      db.query(
        `INSERT INTO public.admin_document_audit(id, workspace_id, actor, operation_id, action, detail, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [
          auditId,
          workspace,
          actor,
          docOperation,
          action,
          { requestId: originalRequest.toUpperCase(), reason: 'PRIVATE-FIXTURE' },
          at,
        ],
      );
    const insertSupport = (auditId, actor, at, supportCase = caseId, ws = workspace) =>
      db.query(
        `INSERT INTO public.admin_support_audit(id, workspace_id, case_id, actor_id, action, detail, at)
       VALUES ($1,$2,$3,$4,'TRACE transfer',$5,$6)`,
        [auditId, ws, supportCase, actor, { after: 'reviewed', proof: 'PRIVATE-FIXTURE' }, at],
      );
    await db.scoped(foreignWorkspace, async () => {
      await db.query(`INSERT INTO public.workspace(id,name,updated_at) VALUES ($1,'Foreign fixture',now())`, [
        foreignWorkspace,
      ]);
      await db.query(
        `INSERT INTO public.admin_support_case(workspace_id,id,request_id,owner_id,reason,state,next_step)
        VALUES ($1,$2,$3,$4,'unknown','closed','fixture')`,
        [foreignWorkspace, foreignCase, foreignRequest, operator],
      );
      await insertSupport(foreignAudit, operator, timestamp(123900), foreignCase, foreignWorkspace);
    });
    const expected = [];
    await db.scoped(workspace, async () => {
      await db.query(`INSERT INTO public.workspace(id,name,updated_at) VALUES ($1,'Audit fixture',now())`, [
        workspace,
      ]);
      await db.query(
        `INSERT INTO public.acquisition_task(workspace_id,id,name,status,created_by,updated_at)
        VALUES ($1,$2,'Fixture task','active',$3,now())`,
        [workspace, id(20), operator],
      );
      await db.query(
        `INSERT INTO public.task_run(id,workspace_id,task_id,requested_by,status)
        VALUES ($1,$2,$3,$4,'DONE')`,
        [taskRun, workspace, id(20), operator],
      );
      await db.query(
        `INSERT INTO public.admin_support_case(workspace_id,id,request_id,task_run_id,owner_id,reason,state,next_step)
        VALUES ($1,$2,$3,$4,$5,'unknown','closed','fixture')`,
        [workspace, caseId, originalRequest, taskRun, operator],
      );
      for (let n = 124; n > 100; n--) {
        const auditId = id(n);
        await insertDocument(auditId, operator, timestamp(123900));
        await insertSupport(auditId, operator, timestamp(123900));
        expected.push(`support:${auditId}`, `document:${auditId}`);
      }
      await insertSupport(id(99), operator, timestamp(123800));
      await insertSupport(id(98), operator, timestamp(123700));
      await insertDocument(id(98), operator, timestamp(123700));
      await insertDocument(id(97), otherOperator, timestamp(123699));
      await insertSupport(danglingAudit, operator, timestamp(123600), foreignCase);
      expected.push(
        `support:${id(99)}`,
        `support:${id(98)}`,
        `document:${id(98)}`,
        `document:${id(97)}`,
        `support:${danglingAudit}`,
      );
    });

    const key = (item) => `${item.source}:${item.id}`;
    const first = await read('TrAcE');
    assert.equal(first.readOnly, true);
    assert.equal(first.canEmergency, false);
    assert.equal(first.previewLimit, 50);
    assert.equal(first.truncated, true);
    assert.deepEqual(first.items.map(key), expected.slice(0, 50));
    assert.ok(first.nextCursor);
    await db.scoped(workspace, () => insertDocument(id(96), operator, new Date(), 'TRACE late'));
    const next = await read('TrAcE', '', '', first.nextCursor);
    assert.equal(next.asOf, first.asOf);
    assert.deepEqual(next.items.map(key), expected.slice(50));
    assert.equal(next.items.at(-1).requestId, null);
    assert.equal(next.items.at(-1).taskRunId, null);
    assert.equal(next.truncated, false);
    assert.equal(next.nextCursor, null);
    assert.equal((await read('TrAcE')).items[0].id, id(96));

    assert.deepEqual((await read(id(98))).items.map(key), [`support:${id(98)}`, `document:${id(98)}`]);
    assert.equal((await read('', otherOperator, originalRequest)).items.length, 1);
    const both = await read('TRACE', operator, originalRequest);
    assert.ok(both.items.some((item) => item.source === 'document' && item.reference === docOperation));
    assert.ok(both.items.some((item) => item.source === 'support' && item.requestId === originalRequest));
    assert.ok(both.items.every((item) => item.actorId === operator && item.requestId === originalRequest));
    assert.ok(!JSON.stringify(both).includes('PRIVATE-FIXTURE'));
    for (const [original, source] of [
      [docOperation, 'document'],
      [caseId, 'support'],
      [taskRun, 'support'],
    ]) {
      const { items } = await read('', operator, original);
      assert.ok(items.length > 0 && items.every((item) => item.source === source));
      if (source === 'support') assert.ok(items.every((item) => item.taskRunId === taskRun));
    }
    assert.deepEqual((await read('', operator, foreignRequest)).items, []);
    await assert.rejects(read('', '', '', 'not-a-cursor'), denied(400));
    await assert.rejects(controller.audit(request, foreignWorkspace, ''), denied(403));
    await assert.rejects(controller.audit({ admin: { opsUserId: operator } }, workspace, ''), denied(403));
    const receipts = await db.scoped(workspace, () =>
      db.query(`SELECT actor,detail FROM public.admin_document_audit
      WHERE action = 'audit.read'`),
    );
    assert.equal(receipts.length, 10);
    assert.ok(
      receipts.every(
        (row) =>
          row.actor === viewer &&
          row.detail.filtered &&
          Object.keys(row.detail).sort().join('|') === 'filtered|returned|truncated',
      ),
    );
  } finally {
    await db.close();
  }
});
