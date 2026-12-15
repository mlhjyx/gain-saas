import { preferences } from '@vben/preferences';
import type { DeliveryDiscoverySource, Source } from '#/api/purchases';

export const tr = (zh: string, en: string) => (preferences.app.locale.startsWith('zh') ? zh : en);

export const channels = () => ({
  site: tr('网站表单', 'Website'),
  fair: tr('展会', 'Trade fair'),
  whatsapp: 'WhatsApp',
  email: tr('邮件', 'Email'),
  phone: tr('电话', 'Phone'),
  social: tr('社媒', 'Social media'),
  manual: tr('其他人工记录', 'Other manual entry'),
  delivery: tr('线索交付', 'Lead delivery'),
});

export function discoverySourceShort(source?: DeliveryDiscoverySource) {
  if (source?.status === 'recorded') {
    return tr(source.label.zh, source.label.en);
  }
  if (source?.status === 'missing' && source.reason === 'unverified') {
    return tr('来源待核对', 'Source unverified');
  }
  return tr('未记录发现来源', 'Discovery source not recorded');
}

export function discoverySourceNote(source?: DeliveryDiscoverySource) {
  if (source?.status === 'recorded') {
    return tr(
      '本次评分对应发现运行内该企业的首个来源，仅用于追溯发现来历，不替代询价或成交归因。',
      'First recorded source for this company in the scoring discovery run. For provenance only; does not replace inquiry or deal attribution.',
    );
  }
  if (source?.status === 'missing' && source.reason === 'unverified') {
    return tr(
      '未通过核对的来源记录不予展示；这不代表没有发现来源，也不代表自然获客，历史快照不会自动改写。',
      'Unverified source records are not shown. This does not mean there was no discovery source or that it was organic, and historical snapshots are not rewritten.',
    );
  }
  return tr(
    '历史交付或该评分批次未保留可核对发现来源，不代表没有发现来源，也不能推断为自然获客或零贡献。',
    'This historical delivery or scoring batch did not retain a verifiable discovery source. That does not mean there was no discovery source, nor does it imply organic acquisition or zero contribution.',
  );
}

export function sourceLabel(s: Source) {
  if (s.origin === 'delivery' || s.kind === 'delivery') {
    return [
      tr('引擎交付', 'Engine delivery'),
      channels().delivery,
      discoverySourceShort(s.discoverySource),
    ]
      .filter(Boolean)
      .join(' · ');
  }
  const provenance = {
    manual: tr('人工登记', 'Manual entry'),
    form: tr('站点接入', 'Website submission'),
    mail: tr('邮件原件', 'Original email'),
    chat: tr('会话原件', 'Original chat'),
    delivery: tr('引擎交付', 'Engine delivery'),
  };
  return [
    provenance[s.origin] || tr('来历待核', 'Unverified origin'),
    channels()[s.kind],
    s.account,
    s.externalId,
    'v' + s.revision,
  ].join(' · ');
}

export function label(key: string) {
  const copy: Record<string, string> = {
    OPEN: tr('待处理', 'Open'),
    CONVERTED: tr('已转商机', 'Converted'),
    DROPPED: tr('已放弃', 'Dropped'),
    ACCEPTED: tr('已接受', 'Accepted'),
    DECLINED: tr('已拒绝', 'Declined'),
    REPLIED: tr('已回复', 'Replied'),
    MEETING_BOOKED: tr('已约会谈', 'Meeting booked'),
    QUOTE_SENT: tr('已发报价', 'Quote sent'),
    WON: tr('赢单', 'Won'),
    LOST: tr('丢单', 'Lost'),
    NO_RESPONSE: tr('未回复', 'No response'),
    DISQUALIFIED: tr('不符合条件', 'Disqualified'),
    legacy_import: tr('原商机待核对', 'Legacy opportunity to confirm'),
    mail_received: tr('收到关联邮件', 'Linked email received'),
    mode: tr('切换工作空间模式', 'Change workspace mode'),
    legacy: tr('沿用原商机', 'Legacy opportunities'),
    active: tr('使用采购项目', 'Purchase projects enabled'),
    paused: tr('已暂停写入', 'Writes paused'),
    intake: tr('人工登记来源', 'Record manually'),
    importChat: tr('登记会话来信', 'Use incoming message'),
    open: tr('另开一笔采购', 'New purchase'),
    claim: tr('领取', 'Claim'),
    assign: tr('指定负责人', 'Assign owner'),
    edit: tr('更新跟进', 'Update follow-up'),
    link: tr('关联来源', 'Link source'),
    unlink: tr('解除来源关联', 'Unlink source'),
    confirm: tr('确认买家', 'Confirm buyer'),
    revoke: tr('撤销买家确认', 'Revoke buyer confirmation'),
    accept: tr('销售接手', 'Accept inquiry'),
    correct: tr('撤回当前结果', 'Retract current outcome'),
    pending: tr('待核实', 'Pending verification'),
    accepted: tr('已接手', 'Accepted'),
    quoted: tr('已报价', 'Quoted'),
    review: tr('待复核', 'Under review'),
    outcome: tr('登记报价或结果', 'Record quote or outcome'),
    quote: tr('已发报价', 'Quote sent'),
    won: tr('赢单', 'Won'),
    lost: tr('丢单', 'Lost'),
  };
  return copy[key] ?? key;
}

export function sourceSummary(s: Source) {
  if (s.origin === 'chat') return tr('收到 WhatsApp 来信', 'Incoming WhatsApp message');
  if (s.origin === 'mail') {
    if (s.summary === 'OFFSITE_FIRST_INQUIRY') {
      return tr('站外首次来询', 'Off-site first inquiry');
    }
    if (s.summary === 'PENDING_OUTBOUND_LINK') {
      return tr('可能是对外发的回复（待关联）', 'Possible outbound reply (pending link)');
    }
    if (s.summary === 'MANUAL_MAIL_REVIEW') {
      return tr('人工导入邮件（待核）', 'Manual email import (pending review)');
    }
    if (s.summary === 'PENDING_SENDER_VERIFICATION') {
      return tr('邮件发件人待核实', 'Email sender unverified');
    }
    return tr('已收到邮件', 'Email received');
  }
  if (s.origin === 'delivery') return tr('已采纳线索', 'Qualified lead');
  return s.summary;
}
