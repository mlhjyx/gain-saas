import type { PurchaseQuoteVersionView as Quote } from '#/api/purchases';

export function earlierVersions(visible: Quote[], current: Quote) {
  return visible.filter(q =>
    current.quoteId && q.quoteId === current.quoteId && q.id !== current.id &&
    q.conversationId === current.conversationId && q.projectId === current.projectId &&
    q.buyerId === current.buyerId && q.sellerCompanyId === current.sellerCompanyId &&
    q.revision < current.revision,
  ).sort((a, b) => b.revision - a.revision);
}

// Text mentions are evidence for manual review, never normalized commercial terms.
function mentions(q: Quote, pattern: RegExp) {
  const sources: [string, string | undefined][] = [
    ['型号', q.modelOrOfferingRefs.join('\n')],
    ['数量备注', q.quantityTerms?.note],
    ['计价依据', q.priceTerms?.basis],
    ['价格备注', q.priceTerms?.note],
    ['交期起算点', q.leadTimeTerms?.startEvent],
    ['付款', q.paymentTerms ?? undefined],
    ['特价说明', q.specialDiscountReason ?? undefined],
    ['摘要', q.renderedSummary],
    ['待确认', q.pendingFields.join('\n')],
  ];
  return sources.flatMap(([label, text]) =>
    (text ?? '').split(/\r?\n/).filter(line => pattern.test(line)).map(line => label + ' · ' + line),
  ).join('\n');
}

function fields(q: Quote) {
  return {
    '频率线索（待核）': mentions(q, /频率|赫兹|frequency|\d\s*hz\b/i),
    '贸易条款': q.incoterm,
    '港口 / 地点': q.namedPlace,
    '运费线索（待核）': mentions(q, /运费|运输费|物流费|海运|空运|包邮|freight|shipping/i),
    '交期时长': q.leadTimeTerms?.value,
    '交期单位': q.leadTimeTerms?.unit,
    '起算点': q.leadTimeTerms?.startEvent,
    '型号或产品': q.modelOrOfferingRefs.join('\n'),
    '数量下限': q.quantityTerms?.min,
    '数量上限': q.quantityTerms?.max,
    '数量单位': q.quantityTerms?.unit,
    '数量备注': q.quantityTerms?.note,
    '币种': q.currency,
    '单价': q.priceTerms?.unitPrice,
    '总价': q.priceTerms?.totalPrice,
    '计价依据': q.priceTerms?.basis,
    '价格备注': q.priceTerms?.note,
    '付款方式': q.paymentTerms,
    '有效期': q.validUntil,
    '特价': q.specialDiscount ? '是' : '否',
    '特价说明': q.specialDiscountReason,
    '待确认项': q.pendingFields.join('\n') || '无',
    '附件清单': q.attachments.map(a => a.filename + ' · ' + a.byteLength + ' B' + (a.sha256 ? ' · ' + a.sha256.slice(0, 8) : '')).join('\n') || '无',
    '报价摘要': q.renderedSummary,
  };
}

export function quoteDiff(previous: Quote, current: Quote) {
  if (!earlierVersions([previous], current).length) return [];
  const before = fields(previous);
  const after = fields(current);
  const display = (value: string | number | null | undefined) =>
    value == null || !String(value).trim() ? null : String(value);
  return (Object.keys(after) as (keyof typeof after)[]).map(label => {
    const from = display(before[label]);
    const to = display(after[label]);
    return { label, from, to, changed: from !== to };
  });
}
