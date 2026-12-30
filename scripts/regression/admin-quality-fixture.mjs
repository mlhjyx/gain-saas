import { randomUUID as id } from 'node:crypto';

const timestamp = (date) => date.toISOString().slice(0, -1).replace('T', ' ');

// Writes synthetic records only. Caller owns the isolated database and workspace.
export async function seedQualityOutcomes(
  { query, scoped },
  { workspaceId: ws, actorId: actor, date: at = new Date(Date.now() - 60_000) },
) {
  const buyer = id(), icp = id(), engagement = id(), delivery = id(), send = id();
  const run = { taskId: id(), taskRunId: id(), engineRunId: id(), planId: id() };
  const attemptId = id();
  const date = timestamp(at);
  const candidateBatchRef = `qualify:${run.engineRunId}:1`;
  const dispatch = {
    workspaceId: ws, requestedBy: actor, planId: run.planId,
    body: { attemptId, taskRef: { taskId: run.taskId, taskRunId: run.taskRunId } },
  };
  await scoped(ws, async () => {
    await query(`INSERT INTO public.followup_workspace_class(workspace_id,class,version,basis_code)
      VALUES ($1,'live',1,'registration_review') ON CONFLICT (workspace_id) DO NOTHING`, [ws]);
    const [classification] = await query(
      'SELECT class,version FROM public.followup_workspace_class WHERE workspace_id=$1', [ws]);
    if (classification?.class !== 'live') throw new Error('Quality fixture requires a live synthetic workspace');
    await query(`INSERT INTO public.acquisition_task(id,workspace_id,name,created_by,icp_id,updated_at)
      VALUES ($1,$2,'Fixture acquisition',$3,$4,now())`, [run.taskId, ws, actor, icp]);
    await query(`INSERT INTO public.task_run(id,workspace_id,task_id,plan_id,engine_run_id,requested_by,
      dispatch_state,status,started_at,finished_at,attempt_key,engine_request_sha256,dispatch_snapshot)
      VALUES ($1,$2,$3,$4,$5,$6,'CONFIRMED','DONE',$7,$7,$8,repeat('a',64),$9)`,
    [run.taskRunId, ws, run.taskId, run.planId, run.engineRunId, actor, date, attemptId, dispatch]);
    await query(`INSERT INTO public.followup_engagement(id,workspace_id,buyer_company_id,product_line_id,updated_at)
      VALUES ($1,$2,$3,$4,now())`, [engagement, ws, buyer, icp]);
  });

  const addDelivery = (delivery, snapshotOverride = {}) => scoped(ws, async () => {
    const lead = id(), qualified = id(), event = id();
    const snapshot = {
      company_ref: { canonical_company_id: buyer }, workspace_id: ws, lead_id: lead, icp_id: icp,
      candidate_batch_ref: candidateBatchRef, snapshot_version: 1, ...snapshotOverride,
    };
    await query(`INSERT INTO public.qualified_lead(id,event_id,workspace_id,lead_id,icp_id,snapshot)
      VALUES ($1,$2,$3,$4,$5,$6)`, [qualified, event, ws, lead, icp, snapshot]);
    await query(`INSERT INTO public.followup_delivery(id,workspace_id,engagement_id,qualified_lead_id,
      qualification_event_id,lead_id,icp_id,snapshot_version,candidate_batch_ref)
      VALUES ($1,$2,$3,$4,$5,$6,$7,1,$8)`,
    [delivery, ws, engagement, qualified, event, lead, icp, candidateBatchRef]);
  });
  await addDelivery(delivery);
  const batch = id(), draft = id(), contact = id(), touch = id(), thread = id();
  const outMessage = id();
  const outgoingKey = 'fixture-original-' + send;
  const recipientKey = 'fixture-recipient-' + send;
  await scoped(ws, async () => {
    await query(`INSERT INTO public.outreach_batch(id,workspace_id,name,created_by,updated_at)
      VALUES ($1,$2,'Batch','fixture',now())`, [batch, ws]);
    await query(`INSERT INTO public.outreach_draft(id,workspace_id,batch_id,contact_ref,recipient_email,
      subject,body,updated_at) VALUES ($1,$2,$3,$4,'fixture@example.invalid','Fixture','Fixture',now())`,
    [draft, ws, batch, contact]);
    await query(`INSERT INTO public.followup_touch(id,workspace_id,engagement_id,delivery_id,draft_id,
      contact_id,contact_point_id,operation_key) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [touch, ws, engagement, delivery, draft, contact, id(), id()]);
    await query(`INSERT INTO public.followup_thread(id,workspace_id,engagement_id,touch_id,mailbox_scope,
      claim_state) VALUES ($1,$2,$3,$4,'legacy','linked')`, [thread, ws, engagement, touch]);
  });

  const addSend = (send, message, key, attempt, mailbox, smtpCode) => scoped(ws, async () => {
    await query(`INSERT INTO public.outreach_send(id,workspace_id,batch_id,draft_id,attempt,recipient_email,
      subject_hash,body_hash,mailbox_address,created_at,status,delivery_state)
      VALUES ($1,$2,$3,$4,$5,'fixture@example.invalid',repeat('a',64),repeat('b',64),$6,$7,'FAILED','UNCONFIRMED')`,
    [send, ws, batch, draft, attempt, mailbox, date]);
    await query(`INSERT INTO public.followup_message(id,workspace_id,thread_id,mailbox_scope,direction,
      message_key,send_id) VALUES ($1,$2,$3,'legacy','outbound',$4,$5)`, [message, ws, thread, key, send]);
    await query(`INSERT INTO public.followup_message_subject(workspace_id,message_id,subject_kind,subject_id,role)
      VALUES ($1,$2,'address',$3,'recipient')`, [ws, message, recipientKey]);
    if (smtpCode === 250) {
      await query(`UPDATE public.outreach_send SET status='SENT',delivery_state='ACCEPTED',sent_at=$2,
        smtp_status_code=250 WHERE id=$1`, [send, date]);
    } else if (smtpCode === 550) {
      await query(`UPDATE public.outreach_send SET status='FAILED',delivery_state='NOT_SENT',bounce_type='HARD',
        smtp_status_code=550 WHERE id=$1`, [send]);
    }
  });
  await addSend(send, outMessage, outgoingKey, 1, 'sales@example.invalid', 250);

  const [classification] = await scoped(ws, () => query(
    'SELECT version FROM public.followup_workspace_class WHERE workspace_id=$1', [ws]));

  const addFeedback = ({
    kind, eventType, firstReference = outgoingKey, replyTo = outgoingKey,
    category = 'system_observed', verifiedRecipient = recipientKey, digest = 'a'.repeat(64),
    receivedAt = timestamp(new Date()),
  }) => scoped(ws, async () => {
    const reply = id(), message = id(), event = id();
    await query(`INSERT INTO public.outreach_reply(id,workspace_id,contact_ref,kind,bounce_type,received_at)
      VALUES ($1,$2,$3,$4,$5,$6)`, [reply, ws, contact, kind, kind === 'BOUNCE' ? 'HARD' : null, receivedAt]);
    await query(`INSERT INTO public.followup_message(id,workspace_id,thread_id,mailbox_scope,direction,
      message_key,reply_id,reference_keys,in_reply_to_key) VALUES ($1,$2,$3,'legacy','inbound',$4,$5,$6,$7)`,
    [message, ws, thread, message, reply, [firstReference, outgoingKey], replyTo]);
    await query(`INSERT INTO public.followup_message_subject(workspace_id,message_id,subject_kind,subject_id,role)
      VALUES ($1,$2,'address',$3,'sender')`, [ws, message, verifiedRecipient]);
    await query(`INSERT INTO public.followup_outcome_event(workspace_id,event_id,origin_kind,origin_id,
      origin_fingerprint,origin_revision,event_type,occurred_at,actor_kind,observed_or_confirmed,producer_code,
      source_category,workspace_class_version,engagement_id,delivery_id,buyer_company_id,context,
      evidence_refs,details,payload_digest)
      VALUES ($1,$2,'inbound_message',$3,$4,1,$5,$6::timestamp AT TIME ZONE 'UTC','service','system_observed',
        'imap_ingest',$7,$13,$8,$9,$10,'{}',$11,'{}',$12)`,
    [ws, event, message, event.replaceAll('-', '').repeat(2), eventType, receivedAt, category, engagement, delivery, buyer,
      JSON.stringify([{ kind: 'inbound_message', id: message }]), digest, classification.version]);
    return { event, message };
  });

  return { run, icp, buyer, date: at, delivery, send, addFeedback, addDelivery, addSend };
}
