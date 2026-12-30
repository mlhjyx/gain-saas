import assert from 'node:assert/strict';
import { randomUUID as id } from 'node:crypto';
import { test } from 'node:test';
import { qualityOutcomes } from '../../apps/server/dist/admin-bridge/quality-outcomes.js';
import { seedQualityOutcomes } from './admin-quality-fixture.mjs';
import { createEmployeeFixture } from './employee-postgres-fixture.mjs';

const none = {
  deliveryRecords: 0, deliveredBuyers: null, smtpAccepted: null, smtpHardRejected: null,
  attributedHardBounces: null, observedHumanReplies: null,
  verifiedDelivered: null, effectiveReplies: null,
};

test('selected-run outcomes use original mail proof and count original sends once', async () => {
  const fixture = createEmployeeFixture({ autoCleanup: false });
  try {
    const { app } = await fixture.prepareDatabase();
    const ws = id(), other = id(), actor = id();
    const { query, scoped } = fixture;
    for (const workspaceId of [ws, other]) {
      await scoped(workspaceId, () => query(
        "INSERT INTO public.workspace(id,name,updated_at) VALUES ($1,'Quality fixture',now())", [workspaceId]));
    }
    const { run, addFeedback, addDelivery, addSend } = await seedQualityOutcomes(fixture, {
      workspaceId: ws, actorId: actor,
    });
    const load = () => qualityOutcomes(app, ws, run);
    await addDelivery(id());
    await addDelivery(id(), { discovery_source_ref: { run_id: id() } });
    await addDelivery(id(), { redacted: true });
    assert.deepEqual(await load(), { ...none, deliveryRecords: 2, deliveredBuyers: 1, smtpAccepted: 1 });
    assert.deepEqual(await qualityOutcomes(app, other, run), none);
    assert.deepEqual(await qualityOutcomes(app, ws, { ...run, planId: id() }), none);

    await addSend(id(), id(), 'fixture-not-sent', 2, 'sales@example.invalid', 550);
    await addSend(id(), id(), 'fixture-sandbox', 3, 'capture@example.invalid', 250);
    await addSend(id(), id(), 'fixture-unknown', 4, 'sales@example.invalid', null);
    const smtpOnly = { ...none, deliveryRecords: 2, deliveredBuyers: 1, smtpAccepted: 1, smtpHardRejected: 1 };
    assert.deepEqual(await load(), smtpOnly);

    await addFeedback({ kind: 'BOUNCE', eventType: 'bounce_invalid_address', firstReference: 'fixture-other-attempt' });
    await addFeedback({ kind: 'REPLY', eventType: 'out_of_office' });
    await addFeedback({ kind: 'REPLY', eventType: 'human_reply', category: 'test_or_demo' });
    await addFeedback({ kind: 'REPLY', eventType: 'human_reply', digest: null });
    await addFeedback({ kind: 'REPLY', eventType: 'human_reply', verifiedRecipient: 'fixture-unrelated' });
    assert.deepEqual(await load(), smtpOnly);

    await addFeedback({ kind: 'BOUNCE', eventType: 'bounce_invalid_address' });
    await addFeedback({ kind: 'BOUNCE', eventType: 'bounce_policy' });
    const firstReply = await addFeedback({ kind: 'REPLY', eventType: 'human_reply' });
    const secondReply = await addFeedback({ kind: 'REPLY', eventType: 'human_reply' });
    const withFeedback = { ...smtpOnly, attributedHardBounces: 1, observedHumanReplies: 1 };
    assert.deepEqual(await load(), withFeedback);
    assert.deepEqual(await load(), withFeedback);
    await scoped(ws, async () => {
      await query(`UPDATE public.followup_message SET erased_at=now(),thread_id=NULL,reply_id=NULL,
        in_reply_to_key=NULL,reference_keys=ARRAY[]::text[] WHERE workspace_id=$1 AND id=$2`, [ws, firstReply.message]);
      await query(`INSERT INTO public.followup_outcome_event(workspace_id,event_id,origin_kind,origin_id,
        origin_fingerprint,origin_revision,event_type,occurred_at,actor_kind,observed_or_confirmed,
        producer_code,change_kind,corrects_event_id,correction_reason)
        VALUES ($1,$2,'inbound_message',$3,repeat('f',64),2,'human_reply',now(),'user',
          'seller_confirmed','seller_record','retract',$4,'fixture correction')`,
      [ws, id(), secondReply.message, secondReply.event]);
    });
    assert.deepEqual(await load(), { ...withFeedback, observedHumanReplies: null });
    await scoped(ws, () => query(`INSERT INTO public.audit_log(id,workspace_id,realm,actor_id,action,target)
      VALUES ($1,$2,'service','saas-discovery-reconciler','discovery.dispatch.late_rejected',$3)`,
    [id(), ws, run.taskRunId]));
    assert.deepEqual(await load(), none);
  } finally {
    await fixture.close();
  }
});
