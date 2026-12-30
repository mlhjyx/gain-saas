/** Run after web-next build. All requests are fulfilled in memory from dist or synthetic fixtures. */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const dist = process.env.AVATAR_TEST_DIST || fileURLToPath(new URL('../dist/', import.meta.url));
const origin = 'https://avatar-fixture.invalid';
const uuid = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const companyId = uuid(1);
const user = { id: uuid(2), email: 'admin@example.invalid' };
const workspace = { id: uuid(3), role: 'admin', name: 'Test workspace' };
const path = (id, version = 1) => '/api/contact-avatars/' + uuid(id) + '/' + uuid(version);
const contacts = [
  { id: uuid(4), fullName: 'Test Person', avatarUrl: path(4) },
  { id: uuid(5), fullName: 'Missing Person', avatarUrl: null },
  { id: uuid(6), fullName: 'Wrong Binding', avatarUrl: path(99) },
  { id: uuid(7), fullName: 'Denied Photo', avatarUrl: path(7) },
  { id: uuid(8), fullName: 'External Address', avatarUrl: 'https://thirdparty.invalid/photo' },
  { id: uuid(9), fullName: 'Bad Path', avatarUrl: path(9) + '?redirect=1' },
  { id: uuid(10), fullName: 'Old Identity', avatarUrl: path(10), nameDerivedPendingReview: true },
  { id: uuid(12), fullName: 'Former Contact', avatarUrl: path(12), affiliationStatus: 'FORMER' },
  { id: uuid(13), fullName: 'Inactive Contact', avatarUrl: path(13), status: 'INACTIVE' },
  { id: uuid(14), fullName: 'Unverified Contact', avatarUrl: path(14), verificationStatus: 'unverified' },
  { id: uuid(11), fullName: 'Former Staff', avatarUrl: path(11), affiliationStatus: 'FORMER_SUSPECTED' },
];
const contactAvatar = { contactId: uuid(4), fullName: 'Test Person', avatarUrl: path(4, 2) };
const verified = { buyerVerification: { status: 'verified' }, buyerRevision: 'v7', buyerContactEligible: true };
const lead = { fitVerdict: 'match', fitReasons: verified, id: uuid(26), canonicalCompanyId: companyId, canonical_company_id: companyId, company: { name: 'Example' }, status: 'QUALIFIED' };
const employeeBase = '/api/employees/customers/' + lead.id;
const employeeList = employeeBase + '/contact-avatars';
const employeePhoto = employeeBase + '/deliveries/' + uuid(70) + '/contact-avatars/' + uuid(71) + '/' + uuid(72) + '/' + uuid(73);
const employeeContact = {
  qualifiedLeadId: uuid(70), contactId: uuid(71), contactPointId: uuid(72),
  fullName: 'Assigned Customer Person', avatarUrl: employeePhoto,
};
let employeeStatus = 404;
let employeeRows = [];
let employeeReadCount = 0;
let canAccessLead = true;
let assigned = true;
let employeeImageCount = 0;
const deniedEmployeePhoto = employeePhoto.replace(uuid(73), uuid(76));
const project = {
  id: uuid(50), sellerCompanyId: uuid(20), state: 'accepted', title: 'Test Inquiry', buyerId: uuid(51), buyerName: 'Example',
  products: [], participants: [], sourceIds: [], deliveryIds: [], events: [], contactAvatar,
};
const browser = await chromium.launch({ chromiumSandbox: true, executablePath: process.env.CHROMIUM_PATH, headless: true });
const context = await browser.newContext({ serviceWorkers: 'block', locale: 'zh-CN' });
const page = await context.newPage();
page.setDefaultTimeout(6000);
const errors = [];
const reads = [];
const writes = [];
let detailCount = 0;
let secondRecipient = false;
let rejectFailed = false;
const pixel = Buffer.from(await page.evaluate(() => document.createElement('canvas').toDataURL('image/webp').split(',')[1]), 'base64');
await context.addCookies([{ name: 'fixture', value: 'active', url: origin, httpOnly: true }]);
page.on('pageerror', e => errors.push(e.message));
await context.route('**/*', async route => {
  const req = route.request();
  const url = new URL(req.url());
  const p = url.pathname;
  const data = body => route.fulfill({ json: { data: body }, headers: { 'Cache-Control': 'no-store' } });
  if (url.origin !== origin) {
    errors.push('Off-origin request');
    return route.abort();
  }
  if (p === employeeList) {
    employeeReadCount++;
    if (workspace.role !== 'member') errors.push('Administrator used employee avatar endpoint');
    if (employeeStatus !== 200) return route.fulfill({ status: employeeStatus, json: { error: { code: 'NOT_AVAILABLE' } } });
    return data({ leadId: lead.id, contacts: employeeRows });
  }
  if (p.startsWith(employeeBase + '/deliveries/')) {
    employeeImageCount++;
    if (![employeePhoto, deniedEmployeePhoto].includes(p) || url.search || workspace.role !== 'member' || req.method() !== 'GET' ||
        !(await req.allHeaders()).cookie?.includes('fixture=active')) errors.push('Unexpected employee image request');
    if (p === deniedEmployeePhoto) return route.fulfill({ status: 403, body: '' });
    if (employeeStatus !== 200) return route.fulfill({ status: employeeStatus, body: '' });
    return route.fulfill({ contentType: 'image/webp', body: pixel, headers: { 'Cache-Control': 'private, no-store' } });
  }
  if (p.startsWith('/api/contact-avatars/')) {
    if (!(await req.allHeaders()).cookie?.includes('fixture=active')) errors.push('Missing same-origin cookie');
    if (req.method() === 'POST') {
      if (rejectFailed) {
        assert.equal(p, path(4) + '/reject');
        return route.fulfill({ status: 403, json: { error: { code: 'NOT_AVAILABLE' } } });
      }
      writes.push([p, req.postDataJSON()]);
      return data({ changed: true });
    }
    reads.push(p + url.search);
    if (p === path(7)) return route.fulfill({ status: 403, body: '' });
    return route.fulfill({ contentType: 'image/webp', body: pixel, headers: { 'Cache-Control': 'private, no-store' } });
  }
  if (p === '/api/auth/session') return data({ user, workspace, workspaces: [workspace] });
  if (p === '/api/workspace/context') return data({ user, workspace, onboarding: { complete: true, companyId: uuid(20) }, allowedActions: [] });
  if (p === '/api/canonical-companies/' + companyId) {
    detailCount++;
    return data({ company: { id: companyId, name: 'Example', contacts }, evidence: [] });
  }
  if (p === '/api/icps') return data([{ id: uuid(25), status: 'active', name: 'Synthetic Profile', targetMarkets: [] }]);
  if (p === '/api/leads') return data([lead]);
  if (p === '/api/leads/' + uuid(26) + '/package') return data({
    company: { canonical_company_id: companyId, name: 'Example' }, status: 'QUALIFIED', lead_id: uuid(26),
    fit: { ...verified, verdict: 'match' },
    memberContactAccess: { canAccessLead, assigned, channelsRestrictedByAssignment: false },
  });
  if (p === '/api/followup/leads/' + lead.id + '/member-contacts') return data({
    leadId: lead.id, canonicalCompanyId: companyId, canAccessLead, assigned, roles: [], restricted: !canAccessLead,
  });
  if (p === '/api/outreach/replies') return data([4, 99].map(n => ({
    id: uuid(n + 30), recipientEmail: 'test' + n + '@example.invalid', contactRef: companyId,
    // A company-level reference can have a server-resolved person. Reject a misbound photo regardless of it.
    contactAvatar: n === 4 ? contactAvatar : { ...contactAvatar, avatarUrl: path(99) },
    kind: 'REPLY', classification: 'NEUTRAL', receivedAt: '2026-03-02T10:10:10.000Z',
  })));
  if (p === '/api/outreach/inbound-threads') return data({ items: [{
    id: uuid(36), senderEmail: 'procurement@example.invalid', attribution: { targetKind: 'qualified_lead' }, contactAvatar,
  }] });
  if (p === '/api/outreach/recipient-reviews') return data({ items: [{
    id: uuid(37), status: 'PENDING', companyScope: false, personalSuppressed: false, personalRefused: false,
    origin: { contactRef: companyId, companyName: 'Nordic Valve GmbH', contactAvatar },
  }] });
  if (p === '/api/channels/chat/conversations') return data({ items: [false, true].map(unverified => ({
    id: uuid(unverified ? 41 : 42), channelAccountId: uuid(43), status: 'open',
    peer: { title: unverified ? 'Unknown' : 'Nordic Valve GmbH', unverified, titleSource: unverified ? 'push_name_unverified' : 'confirmed_buyer', contactAvatar },
  })) });
  if (p === '/api/purchases') return data({
    mode: 'active', membershipId: uuid(60), canManage: true,
    members: [], deliveries: [], sources: [], projects: [project], legacy: [],
  });
  if (p === '/api/purchases/quotes') {
    const quote = {
      id: uuid(61), sellerCompanyId: uuid(20), quoteId: uuid(62), projectId: project.id, projectTitle: project.title,
      buyerName: project.buyerName, buyerId: project.buyerId, contactAvatar, status: 'draft',
      priceTerms: {}, createdAt: '2026-01-01', validUntil: '2026-12-30', attachments: [], dispatches: [],
      pendingFields: [], modelOrOfferingRefs: [], conversationId: uuid(42), revision: 1,
    };
    const another = { ...quote, id: uuid(63), revision: 2, modelOrOfferingRefs: ['Second version'],
      contactAvatar: { ...contactAvatar, contactId: uuid(64), avatarUrl: path(64) } };
    return data({ quotes: secondRecipient ? [quote, another] : [quote] });
  }
  if (p.startsWith('/api/')) {
    if (!['GET', 'HEAD'].includes(req.method())) errors.push('Unexpected write ' + req.method() + ' ' + p);
    return data([]);
  }
  if (req.resourceType() === 'document') return route.fulfill({ path: join(dist, 'index.html') });
  return route.fulfill({ path: join(dist, p) });
});
try {
  await page.goto(origin + '/customers/company/' + companyId);
  const panel = page.locator('[data-gs=detail-contacts-card]');
  const card = panel.getByRole('button', { name: /Test Person/ });
  const photos = panel.locator('img[src^="/api/contact-avatars/"]');
  await card.click();
  const report = page.locator('[data-gs=report-contact-avatar]');
  const reject = page.locator('[data-gs=reject-contact-avatar]');
  await report.waitFor();
  await page.waitForFunction(() => document.querySelectorAll('img[src^="/api/contact-avatars/"]').length === 2);
  assert.deepEqual([...new Set(reads)].sort(), [path(4), path(7)]);
  assert.equal(await panel.getByRole('img', { name: 'Denied Photo' }).innerText(), 'DP');
  await report.click();
  await reject.waitFor();
  await page.keyboard.press('Escape');
  await reject.waitFor({ state: 'detached' });
  assert.equal(writes.length, 0);
  rejectFailed = true;
  await report.click();
  await reject.click();
  await reject.waitFor({ state: 'detached' });
  assert.equal(await card.locator('img').getAttribute('src'), path(4));
  rejectFailed = false;
  await report.click();
  await reject.click();
  await photos.first().waitFor({ state: 'detached' });
  assert.deepEqual(writes, [[path(4) + '/reject', {}]]);
  assert.equal(await card.getByRole('img', { name: 'Test Person' }).innerText(), 'TP');
  const refresh = page.locator('[data-gs=customer-detail-view] header button[title]').first();
  contacts[0].avatarUrl = path(4, 2);
  await refresh.click();
  await report.waitFor();
  assert.equal(await card.locator('img').getAttribute('src'), path(4, 2));
  contacts[0].avatarUrl = null;
  await refresh.click();
  await photos.first().waitFor({ state: 'detached' });
  assert.equal(await report.count(), 0);
  assert.equal(detailCount, 3);
  contacts[0].avatarUrl = path(4, 2);
  const currentPhoto = page.locator('img[src="' + path(4, 2) + '"]');
  for (const route of ['/inbox?tab=email', '/inbox?tab=whatsapp', '/sourcing/leads', '/purchases', '/purchases/' + project.id + '/quotes']) {
    await page.goto(origin + route);
    if (route === '/sourcing/leads') await page.locator('[data-gs="sourcing-lead-row-' + uuid(26) + '"]').click();
    if (route === '/purchases') await page.getByText(project.title, { exact: true }).first().click();
    await currentPhoto.first().scrollIntoViewIfNeeded();
    await page.waitForFunction(selector => document.querySelector(selector)?.naturalWidth > 0, 'img[src="' + path(4, 2) + '"]');
    assert.ok(await currentPhoto.count() >= 1, route);
    assert.equal(await page.locator('img[src^="/api/contact-avatars/"]:not([src="' + path(4, 2) + '"]):not([src="' + path(7) + '"])').count(), 0, route);
  }
  assert.equal(detailCount, 4);
  assert.deepEqual([...new Set(reads)].sort(), [path(4), path(4, 2), path(7)].sort());
  assert.equal(writes.length, 1);
  // Two people with the same name. The selected version owns its own recipient.
  secondRecipient = true;
  const versions = page.locator('[data-gs=quote-version]');
  const sheet = page.locator('[data-gs=quote-sheet]');
  for (const [target, other] of [[path(64), path(4, 2)], [path(4, 2), path(64)]]) {
    await page.goto(origin + '/purchases/' + project.id + '/quotes');
    const targetPhoto = 'img[src="' + target + '"]';
    await versions.filter({ has: page.locator(targetPhoto) }).click();
    await sheet.locator(targetPhoto).first().evaluate(img => img.decode());
    assert.equal(await sheet.locator('img[src="' + other + '"]').count(), 0);
  }
  secondRecipient = false;
  console.log('PASS: same-name quote recipients and version-specific photos');

  // The first Escape belongs to the dialog. Returning to the same SPA session
  // after rejecting the photo must carry initials, not the stale picture.
  const drawer = page.locator('[data-gs=customer-detail-drawer]');
  await page.goto(origin + '/customers?drawer=' + lead.id);
  await drawer.getByRole('button', { name: /Test Person/ }).first().click();
  await report.click();
  await reject.waitFor();
  await page.keyboard.press('Escape');
  await reject.waitFor({ state: 'detached' });
  assert.equal(await drawer.isVisible(), true);
  assert.equal(new URL(page.url()).searchParams.get('drawer'), lead.id);
  assert.equal(writes.length, 1);
  await report.click();
  await reject.click();
  await report.waitFor({ state: 'detached' });
  assert.deepEqual(writes[1], [path(4, 2) + '/reject', {}]);
  const afterHideReads = reads.length;
  await page.evaluate(() => {
    history.pushState({ ...history.state, current: '/inbox' }, '', '/inbox');
    dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
  });
  const whatsapp = page.locator('[data-gs=inbox-conversation-list]');
  const initials = (scope, channel) => scope.getByRole('img', { name: 'Test Person · ' + channel, exact: true });
  assert.equal(await initials(whatsapp, 'whatsapp').innerText(), 'TP');
  assert.equal(reads.length, afterHideReads);
  contactAvatar.avatarUrl = null;
  await page.goto(origin + '/inbox?tab=email');
  const replies = page.locator('[data-gs=email-pane-replies]');
  assert.equal(await initials(replies, 'email').innerText(), 'TP');
  assert.equal(await replies.getByRole('img', { name: 'test99@example.invalid · email' }).innerText(), 'TI');
  for (const tab of ['inbound', 'reviews']) {
    await page.locator('[data-gs=email-subtab-' + tab + ']').click();
    assert.equal(await initials(page.locator('[data-gs=email-pane-' + tab + ']'), 'email').innerText(), 'TP');
  }
  await page.goto(origin + '/inbox');
  assert.equal(await initials(whatsapp, 'whatsapp').innerText(), 'TP');
  assert.equal(await whatsapp.getByRole('img', { name: '身份待确认', exact: true }).count(), 1);
  console.log('PASS: company-addressed mail resolved to a person, misbound image blocked');
  const beforeConflict = detailCount;
  lead.canonical_company_id = uuid(90);
  await page.goto(origin + '/sourcing/leads');
  await page.locator('[data-gs=sourcing-lead-row-' + lead.id + ']').click();
  await page.locator('[data-gs=sourcing-drawer-overview]').waitFor();
  await page.waitForLoadState('networkidle');
  assert.equal(detailCount, beforeConflict);
  assert.equal(await page.getByText('Test Person').count(), 0);
  // A malformed identity may not supply text, labels or initials to purchase rows.
  for (const malformed of [false, true]) {
    contactAvatar.avatarUrl = malformed ? path(91) : null;
    contactAvatar.fullName = malformed ? 'Wrong Recipient' : 'Test Person';
    for (const route of ['/purchases', '/purchases/' + project.id + '/quotes']) {
      await page.goto(origin + route);
      if (route === '/purchases') await page.getByText(project.title, { exact: true }).first().click();
      await page.getByText(project.title, { exact: true }).last().waitFor();
      await page.waitForLoadState('networkidle');
      if (malformed) {
        assert.equal(await page.getByText('Wrong Recipient', { exact: false }).count(), 0);
        assert.equal(await page.getByRole('img', { name: 'Wrong Recipient' }).count(), 0);
      } else {
        assert.equal(await page.getByRole('img', { name: 'Test Person' }).first().innerText(), 'TP');
      }
    }
  }
  assert.equal(await page.locator('img[src^="/api/contact-avatars/"]').count(), 0);
  assert.equal(employeeReadCount, 0);
  workspace.role = 'member';
  contactAvatar.fullName = 'Restricted Person';
  contactAvatar.avatarUrl = null;
  await page.goto(origin + '/inbox');
  assert.equal(await whatsapp.getByRole('img', { name: 'Nordic Valve GmbH · whatsapp' }).innerText(), 'NV');
  assert.equal(await page.getByRole('img', { name: /Restricted Person/ }).count(), 0);
  await page.goto(origin + '/customers/company/' + companyId);
  await page.waitForURL(url => !url.pathname.startsWith('/customers/company/'));
  assert.equal(detailCount, beforeConflict);
  await page.goto(origin + '/customers/lead/' + lead.id);
  await page.locator('[data-gs=detail-contacts-card]').waitFor();
  assert.equal(await page.locator('[data-gs=employee-contact-avatars]').count(), 0);
  const good = { ...employeeContact };
  const misbound = ['qualifiedLeadId', 'contactId', 'contactPointId'].map((field, i) => ({
    ...employeeContact, [field]: uuid(81 + i), fullName: 'Wrong Employee Contact ' + i,
  }));
  const wrongVersion = {
    ...employeeContact, contactId: uuid(74), fullName: 'Invalid Photo Version',
    avatarUrl: employeePhoto.replace(uuid(71), uuid(74)) + '?wrong=1',
  };
  const withInitials = {
    ...employeeContact, contactId: uuid(75), fullName: 'Contact Without Photo', avatarUrl: null,
  };
  // Each invalid row is tested separately, including rows that conflict with a valid contact ID.
  employeeRows = [...misbound, wrongVersion];
  employeeStatus = 200;
  const refreshEmployee = async () => {
    const settled = page.waitForResponse(r => new URL(r.url()).pathname === employeeList);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    const response = await settled;
    await response.finished();
  };
  await refreshEmployee();
  assert.equal(await page.locator('[data-gs=employee-contact-avatars]').count(), 0);
  assert.equal(employeeImageCount, 0);

  employeeRows = [good, withInitials];
  await refreshEmployee();
  const employeePanel = page.locator('[data-gs=employee-contact-avatars]');
  const employeeImg = employeePanel.locator('img[src="' + employeePhoto + '"]');
  const verifyEmployeePanel = async () => {
    await employeeImg.waitFor();
    await employeeImg.evaluate(image => image.decode());
    assert.equal(await employeePanel.getByRole('img', { name: 'Contact Without Photo' }).innerText(), 'CP');
    assert.equal(await employeePanel.getByRole('button').count(), 0);
  };
  await verifyEmployeePanel();
  // Use a fresh version so even a browser reusing a decoded image exercises the failed read.
  employeeRows = [{ ...good, avatarUrl: deniedEmployeePhoto }];
  const failedImage = page.waitForResponse(r => new URL(r.url()).pathname === deniedEmployeePhoto && r.status() === 403);
  await refreshEmployee();
  await failedImage;
  await employeePanel.locator('img').waitFor({ state: 'detached' });
  assert.equal(await employeePanel.getByRole('img', { name: employeeContact.fullName }).innerText(), 'AP');
  employeeRows = [good, { ...good, fullName: 'Conflicting Name' }];
  await refreshEmployee();
  await employeePanel.waitFor({ state: 'detached' });
  employeeRows = [good, withInitials];
  await refreshEmployee();
  await verifyEmployeePanel();

  employeeStatus = 403;
  await refreshEmployee();
  await employeePanel.waitFor({ state: 'detached' });

  employeeStatus = 200;
  await page.goto(origin + '/customers?drawer=' + lead.id);
  await drawer.getByRole('tab', { name: '联系人', exact: true }).click();
  await verifyEmployeePanel();
  employeeStatus = 404;
  await refreshEmployee();
  await employeePanel.waitFor({ state: 'detached' });
  assert.equal(await page.getByText(employeeContact.fullName).count(), 0);

  // The sourcing drawer may only use the same assigned-lead endpoint as Customers.
  const openLead = async () => {
    await page.goto(origin + '/sourcing/leads');
    await page.locator('[data-gs=sourcing-lead-row-' + lead.id + ']').click();
    await page.locator('[data-gs=sourcing-drawer-overview]').waitFor();
    await page.waitForLoadState('networkidle');
  };
  employeeStatus = 200;
  const beforeMemberLead = employeeReadCount;
  await openLead(); // the company IDs still conflict
  assert.equal(employeeReadCount, beforeMemberLead);
  lead.canonical_company_id = companyId;
  canAccessLead = false;
  await openLead();
  assert.equal(employeeReadCount, beforeMemberLead);
  canAccessLead = true;
  assigned = false;
  await openLead();
  assert.equal(employeeReadCount, beforeMemberLead);
  assigned = true;
  await openLead();
  await verifyEmployeePanel();
  assert.equal(detailCount, beforeConflict);
  employeeStatus = 403;
  await refreshEmployee();
  await employeePanel.waitFor({ state: 'detached' });
  assert.equal(await page.getByText(employeeContact.fullName).count(), 0);
  assert.equal(reads.length, afterHideReads);
  assert.deepEqual(errors, []);
  console.log('PASS: employee image denial and duplicate identities, failed rejection preserves photo');
  console.log('PASS: customer, sourcing, email, chat, inquiry and quote avatars; cookie, binding, uncertain/unsafe source, 403, cancellation, rejection, replacement, revocation, drawer Escape, hidden/null initials, malformed and conflicting identity, member access');
} catch (e) {
  console.error({ errors, reads, writes, detailCount, path: new URL(page.url()).pathname, text: (await page.locator('body').innerText()).slice(-400) });
  throw e;
} finally {
  await browser.close();
}
