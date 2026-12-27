// Run after the server build. Ephemeral identities and a transaction double only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID as uuid } from 'node:crypto';
import { PiiCryptoService } from '../../apps/server/dist/shared/pii-crypto.service.js';
import { FollowupMailLinksService } from '../../apps/server/dist/followup/mail-links.service.js';
import { importSentMessage } from '../../apps/server/dist/outreach/sent-import.js';
import { OutreachMailboxService } from '../../apps/server/dist/outreach/outreach-mailbox.service.js';
import { OutreachMailboxController } from '../../apps/server/dist/outreach/outreach-mailbox.controller.js';

const workspaceId = uuid(), mailboxId = uuid(), address = 'team@example.invalid', folder = 'Sent';
const tenant = { workspaceId, userId: uuid(), role: 'admin' };
function settings() {
  const box = { id: mailboxId, workspaceId, address, state: 'ACTIVE', imapHost: 'imap.example.invalid',
    imapMailbox: 'Orders', credentialsCiphertext: 'test-only', credentialsUpdatedAt: new Date(),
    imapLastUid: 700n, sentFolder: null, sentScope: 'threads', imapLeaseToken: uuid() };
  const tx = { $queryRaw: async () => [{ id: mailboxId }], outreachMailbox: {
    findFirst: async ({where}) => where.id === mailboxId && where.workspaceId === workspaceId ? box : null,
    update: async ({data}) => Object.assign(box, data),
  }};
  const calls = [];
  const svc = new OutreachMailboxService({ withWorkspace: async (_, fn) => fn(tx) }, { record: async event => calls.push(event) });
  const api = new OutreachMailboxController(svc);
  const version = { credentialsUpdatedAt: box.credentialsUpdatedAt.toISOString() };
  const save = (change = {}, user = tenant) => api.sentSync({tenant:user}, mailboxId, { folder, scope:'threads', ...version, ...change });
  const repair = () => api.repairSent({tenant}, mailboxId, version);
  return {box, save, repair, calls};
}
test('S01 default off; enable then re-scan without losing either live cursor; revoke on disable', async () => {
  const {box, save, repair, calls} = settings();
  await assert.rejects(repair());
  const result = await save();
  assert.equal(result.data.sentSync.folder, folder);
  assert.equal(result.data.inboxSync.lastUid,'700');
  assert.equal(box.imapLeaseToken, null);
  assert.ok(!JSON.stringify(result).includes('test-only'));
  box.sentLastUid = 88n;
  const first = await repair();
  assert.equal((await repair()).data.sentSync.repairAt, first.data.sentSync.repairAt);
  assert.equal(box.sentLastUid,88n);
  await save({folder:null});
  assert.equal(box.sentFolder,null);assert.equal(box.sentLastUid,null);assert.equal(box.sentRepairAt,null);
  assert.equal(box.imapLastUid,700n);assert.ok(calls.length);
});
for (const folder of ['inBOX','orders','Orders ','','  ','A\nB','a'.repeat(129)]) {
  test('S02 reject invalid or inbound folder '+JSON.stringify(folder.slice(0,15)),async()=>{
    const {save,box}=settings();await assert.rejects(save({folder}));assert.equal(box.sentFolder,null);
  });
}
test('S03 stale binding, member, foreign workspace, paused, and unknown scope fail closed',async()=>{
  const {save,box}=settings();
  await assert.rejects(save({credentialsUpdatedAt:null}));
  await assert.rejects(save({},{...tenant,role:'member'}));
  await assert.rejects(save({},{...tenant,workspaceId:uuid()}));
  await assert.rejects(save({scope:'everything'}));
  box.state='PAUSED';await assert.rejects(save());assert.equal(box.sentFolder,null);
});
const crypto = new PiiCryptoService({PII_KEYRING_JSON:JSON.stringify({activeKeyId:'temp',keys:{temp:randomBytes(32).toString('hex')}})});
const mailLinks = new FollowupMailLinksService(crypto);
const base = {workspaceId, mailboxId, address, folder, uidValidity:5n, crypto, mailLinks};
const headers = ['From: Demo <team@example.invalid>','To: Test <buyer@example.invalid>','Message-ID: <sent@example.invalid>',
  'Date: Fri, 25 Dec 2026 03:00:00 GMT','Subject: secret subject'];
function msg(lines) {return {folder,uidValidity:5n,uid:1, raw:Buffer.from([...lines,'',''].join('\r\n'))}}
const run=(tx,lines,scope='threads')=>importSentMessage(tx,{...base,scope,message:msg(lines)});
const nothing={findFirst:async()=>null};
for (const line of ['Cc: x@example.invalid','Bcc: x@example.invalid','Auto-Submitted: auto-replied','Sender: other@example.invalid',
 'From: team@example.invalid','To: buyer@example.invalid','Resent-To: x@example.invalid','List-Id: abc','Message-ID: <other@example.invalid>',
 'In-Reply-To: <a@example.invalid> <b@example.invalid>']) {
 test('S04 skip ambiguous or automatic '+line.split(':')[0],async()=>assert.equal(await run({},[...headers,line]),'skipped'));
}
test('S05 unreferenced sent items require explicit contacts scope + one provable business thread',async()=>{
  let data;
  const a = {id:uuid(),threadId:uuid(),direction:'outbound',sendId:uuid(),thread:{claimState:'linked'}};
  const candidates=[a];
  const tx={outreachSend:nothing,outreachSentRecord:{...nothing,createMany:async opts=>{data=opts.data;return {count:1}}},
    followupMessage:{...nothing,findMany:async({where})=>{assert.equal(where.workspaceId,workspaceId);
      assert.equal(where.mailboxId,mailboxId);assert.ok(where.AND[0].OR[1].subjects.some.subjectId.in.length);return candidates}},
    $queryRaw:async()=>[{id:a.id}]};
  assert.equal(await run(tx,headers),'skipped');
  assert.equal(await run(tx,headers,'contacts'),'imported');
  assert.equal(data[0].replyId,null);
  assert.equal(data[0].kind,'outbound');
  assert.ok(!JSON.stringify(data,(_,v)=>typeof v==='bigint'?String(v):v).includes('example.invalid'));
  assert.ok(!Object.values(data[0]).includes('secret subject'));
  candidates.push({...a,id:uuid(),threadId:uuid()});
  assert.equal(await run(tx,headers,'contacts'),'skipped');
  candidates.length=0;
  assert.equal(await run(tx,headers,'contacts'),'skipped');
});
