import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { OutreachSendControls, resolveRecipientTimezone } =
  require('../../apps/server/dist/outreach/outreach-send-controls.js');
const { buildReplyCopilotDraft, detectReplyLanguage } =
  require('../../apps/server/dist/outreach/outreach-reply-copilot.js');

describe('BUG-05 — recipient timezone and dispatch', () => {
  const now = new Date('2026-06-15T15:30:00Z');
  const controls = new OutreachSendControls({}, {
    OUTREACH_SEND_WINDOW_START: '09:00',
    OUTREACH_SEND_WINDOW_END: '17:00',
    OUTREACH_SEND_WEEKDAYS: '1,2,3,4,5',
  });
  for (const city of ['San José', 'San Jose']) {
    test('CR + ' + city, () => {
      assert.equal(resolveRecipientTimezone({ countryCode: 'CR', city }).timezone, 'America/Costa_Rica');
      assert.equal(controls.checkSendWindow('CR', now, { city }).allowed, true);
    });
  }
  test('US city, scoped unknowns and explicit timezone', () => {
    assert.deepEqual(resolveRecipientTimezone({ countryCode: 'US', city: 'San Jose' }),
      { timezone: 'America/Los_Angeles', source: 'city' });
    assert.equal(controls.checkSendWindow('US', now, { city: 'San Jose' }).allowed, false);
    assert.equal(resolveRecipientTimezone({ countryCode: 'CA', city: 'Chicago' }).timezone, 'America/Toronto');
    assert.equal(resolveRecipientTimezone({ city: 'Novosibirsk' }).timezone, 'Asia/Novosibirsk');
    for (const countryCode of ['ZZ', 'INVALID', 123]) {
      assert.equal(resolveRecipientTimezone({ countryCode, city: 'Novosibirsk' }).timezone, null);
    }
    assert.equal(resolveRecipientTimezone({ countryCode: 'EC', city: 'Puerto Ayora' }).timezone, 'Pacific/Galapagos');
    assert.equal(resolveRecipientTimezone({ countryCode: 'ZZ', timeZone: 'Asia/Tokyo' }).source, 'explicit');
  });
  test('ambiguous city without a country stays unknown', () => {
    for (const city of ['San José', 'Santiago', 'London', 'Paris', 'Córdoba', 'Valencia', 'Tripoli', 'Victoria', 'Portland', 'Sydney']) {
      assert.equal(resolveRecipientTimezone({ countryCode: ' ', city }).timezone, null, city);
    }
  });
  test('country zones belong to the market according to Node ICU', () => {
    const supported = new Set(Intl.supportedValuesOf('timeZone'));
    for (const cc of 'CR PA GT EC UY PY BO DO PR EE LV LT RS IS CY MT LK NP KH LA MM UZ KZ GH TZ ET TN DZ JO LB'.split(' ')) {
      const { timezone } = resolveRecipientTimezone({ countryCode: cc });
      assert.ok(supported.has(timezone) && new Intl.Locale('und-' + cc).timeZones.includes(timezone), cc);
    }
  });
  test('unknown timezone blocks automatic dispatch by default', () => {
    for (const options of [undefined, { manualTimezoneOverrideConfirmed: false }, { manualTimezoneOverrideConfirmed: 'true' }]) {
      const win = controls.checkSendWindow('ZZ', now, options);
      assert.equal(win.allowed, false);
      assert.equal(win.timezoneUnknown, true);
      assert.equal(win.reasonKind, 'unknown_timezone');
      assert.ok(win.reason);
      assert.equal(win.localTime, undefined);
    }
  });
  test('explicit confirmation allows unknown timezone with a warning only', () => {
    const opts = { manualTimezoneOverrideConfirmed: true };
    const win = controls.checkSendWindow('ZZ', now, opts);
    assert.equal(win.allowed, true);
    assert.equal(win.timezoneUnknown, true);
    assert.ok(win.warning);
    assert.equal(controls.checkSendWindow('JP', now, opts).allowed, false);
  });
  test('service preflight reports an unknown timezone for both single and batch selection', () => {
    const { OutreachSendService } = require('../../apps/server/dist/outreach/outreach-send.service.js');
    const service = Object.assign(Object.create(OutreachSendService.prototype), { controls });
    for (const single of [true, false]) {
      const verdict = service.buildPreflightDraftVerdict(
        { id: 'draft', countryCode: 'ZZ' }, { footerLines: [] }, undefined, now, single,
      );
      assert.equal(verdict.windowBlocked, true);
      assert.equal(verdict.windowReasonKind, 'unknown_timezone');
      assert.ok(verdict.timezoneWarning);
      assert.equal(verdict.windowLocalTime, undefined);
    }
  });
  test('batch status preserves the unknown timezone from a deferred draft event', () => {
    const { OutreachBatchService } = require('../../apps/server/dist/outreach/outreach-batch.service.js');
    const win = controls.checkSendWindow('ZZ', now);
    const { drafts } = OutreachBatchService.prototype.attachDraftDispatchMeta({
      status: 'QUEUED', approvals: [], drafts: [{ id: 'draft', status: 'APPROVED' }],
      events: [{ type: 'DRAFT_DEFERRED', createdAt: now, detail: {
        draftId: 'draft', code: 'OUTREACH_WINDOW_CLOSED', windowReasonKind: win.reasonKind, reason: win.reason,
      } }],
    }, []);
    assert.equal(drafts[0].displayStatus, 'DEFERRED');
    assert.equal(drafts[0].statusReasonDetail, win.reason);
    assert.deepEqual(drafts[0].statusReasonMeta, { windowReasonKind: 'unknown_timezone' });
  });
  test('draft dispatch requires an explicit override even for one draft', () => {
    const state = { dailySent: 0, weeklySent: 0, dailyCap: 1, weeklyCap: 2, hourlyByDomain: new Map(),
      domainHourlyCap: 1, catchAllDailySent: 1, catchAllMailboxDailyCap: 1 };
    const input = { now, countryCode: 'ZZ', recipientEmail: 'buyer@example.test' };
    for (const manualSingle of [false, true]) {
      assert.deepEqual(controls.checkDraft(state, { ...input, manualSingle }),
        { action: 'DEFER', code: 'OUTREACH_WINDOW_CLOSED' });
    }
    assert.equal(controls.checkDraft(state, { ...input, overrideSendWindow: true }).action, 'SEND');
    assert.equal(controls.checkDraft(state, { ...input, overrideSendWindow: true, isCatchAll: true }).action, 'DEFER');
    assert.equal(controls.checkDraft(state, { ...input, countryCode: 'JP', manualSingle: true }).action, 'SEND');
  });
});

describe('BUG-07 — body language and native templates', () => {
  const originals = [
    ['見積書をお願いします。', 'JP', 'ja'],
    ['¿Podrían enviar el catálogo bilingüe?', 'ES', 'es'],
    ['Kunt u ons de offerte sturen?', 'BE', 'nl'],
    ['Could you quote 20 sets?', 'CH', 'en'],
    ['བཀྲ་ཤིས་བདེ་ལེགས།', 'CN', 'bo'],
  ];
  const draft = (snippet, countryCode, extra = {}) => buildReplyCopilotDraft({
    replyId: 'reply', kind: 'REPLY', classification: 'POSITIVE', recipientEmail: null,
    subject: 'Re: 產品 Angebot', snippet, countryCode, ...extra,
  });
  for (const [snippet, cc, expected] of originals) {
    test(snippet, () => {
      assert.equal(detectReplyLanguage(snippet, cc), expected);
      const result = draft(snippet, cc);
      assert.equal(result.language, expected);
      assert.equal(result.detectedLanguage, expected);
      if (expected === 'en') assert.equal(result.marketDefaultLanguage, 'de');
      if (expected === 'nl') assert.equal(result.marketDefaultLanguage, 'fr');
    });
  }
  test('unsupported languages and weak signals never borrow another template', () => {
    for (const [text, cc, expected] of [...originals.filter(([, , lang]) => lang !== 'en'),
      ['qxzzyy', 'CH', 'unknown'], ['xyzzzy ü', 'BE', 'unknown'], ['123 !!!', 'DE', 'unknown'],
      ['de la', 'CH', 'unknown'], ['quote angebot', 'DE', 'unknown']]) {
      const result = draft(text, cc);
      assert.equal(result.detectedLanguage, expected, text);
      assert.equal(result.recommendedAction, 'MANUAL_REVIEW');
      assert.equal(result.templateSupported, false);
      assert.equal(result.manualLanguageReviewRequired, true);
      assert.equal(result.suggestedSubject, null);
      assert.equal(result.suggestedBody, null);
      assert.match(result.checklist.join(' '), /语言|翻译/);
    }
  });
  test('supported templates follow the body even when the subject and market disagree', () => {
    for (const [text, expected, opening] of [
      ['Could you please send our team the price and specs for 20 sets?', 'en', 'Hello'],
      ['您好，能否提供贵公司的产品规格书以及大批量采购报价？', 'zh', '您好'],
      ['Vielen Dank für Ihre Nachricht. Könnten Sie uns bitte das Angebot und das Datenblatt senden?', 'de', 'Guten Tag'],
    ]) {
      const result = draft(text, 'BE');
      assert.equal(result.detectedLanguage, expected);
      assert.equal(result.templateSupported, true);
      assert.equal(result.manualLanguageReviewRequired, false);
      assert.ok(result.suggestedBody.startsWith(opening));
    }
  });
  test('other scripts, Latin signals and combining accents', () => {
    for (const [text, expected] of [
      ['商品 견적 부탁합니다', 'ko'], ['مرحبا', 'ar'], ['Спасибо', 'ru'], ['τιμή', 'el'],
      ['תודה', 'he'], ['สวัสดี', 'th'], ['धन्यवाद', 'hi'], ['¿Podrían enviar el catálogo bilingüe?'.normalize('NFD'), 'es'],
      ['Bonjour, pouvez-vous nous envoyer un devis ?', 'fr'], ['Potete inviare il preventivo?', 'it'],
      ['Olá, você pode enviar o orçamento?', 'pt'], ['Please send the Müller catalog.', 'en'],
    ]) assert.equal(detectReplyLanguage(text, 'CH'), expected, text);
  });
  test('an action without a German template cannot fall through to English', () => {
    const result = draft('Vielen Dank, bitte melden Sie sich nächstes Jahr wieder.', 'DE',
      { subject: null, classification: 'NEUTRAL' });
    assert.equal(result.detectedLanguage, 'de');
    assert.equal(result.intent, 'TIMING_LATER');
    assert.equal(result.suggestedBody, null);
    assert.equal(result.manualLanguageReviewRequired, true);
  });
  test('reply service preserves buyer language and market hint separately', async () => {
    const { OutreachReplyService } = require('../../apps/server/dist/outreach/outreach-reply.service.js');
    const replyId = '00000000-0000-4000-8000-000000000005';
    const tx = {
      outreachReply: { findFirst: async () => ({
        id: replyId, kind: 'REPLY', classification: 'POSITIVE', recipientEmail: null,
        subject: 'Re: Angebot', snippet: 'Kunt u ons de offerte sturen?',
      }) },
      outreachDraft: { findFirst: async () => ({ countryCode: 'BE' }) },
      outreachRecipientReview: { findFirst: async () => null },
    };
    const service = new OutreachReplyService({ withWorkspace: async (_ws, fn) => fn(tx) }, {});
    const result = await service.getCopilotDraft({ workspaceId: 'ws' }, replyId);
    assert.equal(result.detectedLanguage, 'nl');
    assert.equal(result.marketDefaultLanguage, 'fr');
    assert.equal(result.suggestedBody, null);
    assert.equal(result.manualLanguageReviewRequired, true);
  });
  test('language review never replaces a compliance block or an out-of-office hold', () => {
    const blocked = draft('見積書をお願いします。', 'JP', { kind: 'UNSUBSCRIBE' });
    assert.equal(blocked.recommendedAction, 'RESPECT_OPTOUT');
    assert.equal(blocked.sendBlocked, true);
    assert.equal(blocked.suggestedBody, null);
    assert.equal(draft('qxz', 'CH', { classification: 'OUT_OF_OFFICE' }).recommendedAction, 'WAIT_UNTIL_RETURN');
  });
});
