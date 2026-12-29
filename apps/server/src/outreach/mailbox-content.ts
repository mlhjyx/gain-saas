import { Prisma, type OutreachMailbox } from '@prisma/client';
import type { AppConfig } from '../config/configuration.js';
import type { OutreachTenant } from './outreach-consent.service.js';
import { mayUseMailbox, requireBoundMailbox, type MailboxBinding } from './mailbox-binding.js';
import {
  mailboxDenied, mailboxOwnershipEnabled, mailboxUseScope, ownerContinuous, requireMailboxActor,
  requireMailboxRuntime, verifyMailboxDeadline,
} from './mailbox-ownership.js';

type Tx = Prisma.TransactionClient;
export type MailboxReader = OutreachTenant | {binding:MailboxBinding};
export type MailboxContentScope = {
  ids: string[];
  versions: Map<string,number>;
  issuedAt: Date;
  reply: Prisma.OutreachReplyWhereInput;
  message: Prisma.FollowupMessageWhereInput;
  thread: Prisma.FollowupThreadWhereInput;
  sent: Prisma.OutreachSentRecordWhereInput;
  review: Prisma.OutreachRecipientReviewWhereInput;
  send: Prisma.OutreachSendWhereInput;
};

/** This only limits mailbox content. The calling service still applies its
 * original session, workflow, workspace, object, retention and role checks. */
export async function requireMailboxRead(tx: Tx, workspaceId:string, mailboxId:string,
  reader:MailboxReader | undefined, expectedVersion?:number, lockForWrite=false, issuedAt=new Date()):Promise<OutreachMailbox>{
  if(!reader)throw mailboxDenied();
  if('binding' in reader) {
    const {binding}=reader;
    if(!binding||binding.mailboxId!==mailboxId||
      (expectedVersion!==undefined&&binding.mailboxOwnershipVersion!==expectedVersion))throw mailboxDenied();
    return requireBoundMailbox(tx,workspaceId,binding,lockForWrite);
  }
  if(reader.workspaceId!==workspaceId || reader.identityOnly)throw mailboxDenied();
  const {member,deadline}=await requireMailboxActor(tx,reader,issuedAt);
  const box=await requireMailboxRuntime(tx,workspaceId,mailboxId,expectedVersion,lockForWrite);
  verifyMailboxDeadline(deadline);
  if(!mayUseMailbox(box,member))throw mailboxDenied();
  return box;
}

/** Filter before cursor, count and hydration. A missing mailbox ID with a
 * retained mailbox scope is never the same as a manually entered record. */
export async function mailboxReadScope(tx:Tx,actor:OutreachTenant,config?:AppConfig,issuedAt=new Date()):Promise<MailboxContentScope|null>{
  if(!mailboxOwnershipEnabled(config))return null;
  if(actor.identityOnly)throw mailboxDenied();
  const {workspaceId}=actor;
  const {member,deadline}=await requireMailboxActor(tx,actor,issuedAt);
  const possible=await tx.outreachMailbox.findMany({
    where:{workspaceId,...mailboxUseScope(member)},
    select:{id:true,workspaceId:true,kind:true,membershipId:true,ownerUserId:true,ownershipSince:true,ownershipVersion:true},
    orderBy:{id:'asc'},
  });
  const visible=[];
  for(const box of possible) if(await ownerContinuous(tx,box))visible.push(box);
  // The calling operation may use raw SQL or several consecutive reads.
  // Keep the exact set stable without fetching any credentials.
  const locked = visible.length ? await tx.$queryRaw<{id:string;address:string;version:number}[]>`SELECT id,lower(address) AS address,ownership_version AS version FROM public.outreach_mailbox
    WHERE workspace_id=${workspaceId}::uuid AND state='ACTIVE' AND NOT management_paused
    AND (id,ownership_version) IN (${Prisma.join(visible.map(b=>Prisma.sql`(${b.id}::uuid,${b.ownershipVersion}::int)`))})
    ORDER BY id FOR SHARE` : [];
  verifyMailboxDeadline(deadline);
  const ids=locked.map(row=>row.id);
  const scoped={mailboxId:{in:ids}};
  const sources=[scoped,{mailboxId:null,mailboxScope:'manual'}];
  const message:Prisma.FollowupMessageWhereInput={workspaceId,erasedAt:null,erasureHoldAt:null,
    AND:[{OR:sources},{OR:[{retentionUntil:null},{retentionUntil:{gt:new Date()}}]}]};
  const thread:Prisma.FollowupThreadWhereInput={workspaceId,OR:sources};
  // A mailbox-scoped reply needs a real inbound link. Its visible source
  // address must belong to a visible mailbox too, including for manual imports.
  const addresses=locked.map(row=>row.address);
  const reply:Prisma.OutreachReplyWhereInput={workspaceId,OR:[
    {followupMessage:{is:message},OR:[{sourceMailbox:null},{sourceMailbox:{in:addresses,mode:'insensitive'}}]},
    {sourceMailbox:null,followupMessage:{is:null}},
  ]};
  const send:Prisma.OutreachSendWhereInput={workspaceId,followupMessage:{is:{...message,...scoped}},
    mailboxAddress:{in:addresses,mode:'insensitive'}};
  const sent:Prisma.OutreachSentRecordWhereInput={workspaceId,...scoped,anchor:{is:message},thread:{is:thread},
    AND:[{OR:[{replyId:null},{reply:{is:reply}}]},{OR:[{sourceSendId:null},{sourceSend:{is:send}}]}]};
  const review:Prisma.OutreachRecipientReviewWhereInput={workspaceId,reply:{is:reply},OR:[
    {...scoped,inboundMessage:{is:message}},
    {mailboxId:null,inboundMessage:{is:{...message,mailboxScope:'manual'}}},
    {mailboxId:null,inboundMessageId:null,reply:{is:{sourceMailbox:null,followupMessage:{is:null}}}},
  ]};
  return {ids,issuedAt,versions:new Map(locked.map(b=>[b.id,b.version])),reply,message,thread,sent,review,send};
}
