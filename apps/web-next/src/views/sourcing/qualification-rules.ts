import type { BuyerProfileRuleInput } from '@/api/domains/sourcing';

export const ruleKindLabels = {
  MUST_HAVE: 'include',
  NICE_TO_HAVE: 'boost',
  EXCLUSION: 'exclude',
} satisfies Record<BuyerProfileRuleInput['kind'], string>;

export const ruleOperatorLabels = {
  eq: 'equals',
  neq: 'notEquals',
  in: 'in',
  not_in: 'notIn',
  contains: 'contains',
  not_contains: 'not_contains',
  gte: 'atLeast',
  lte: 'atMost',
  matches: 'matchesPattern',
} satisfies Record<BuyerProfileRuleInput['operator'], string>;

export function canSaveRule(kind: string, operator: string, field: string, value: string, weight: number) {
  return isRuleKind(kind) && isRuleOperator(operator) &&
    !!field.trim() && !!value.trim() && Number.isFinite(weight) && weight >= 0;
}

export function isRuleKind(value: string): value is BuyerProfileRuleInput['kind'] {
  return Object.hasOwn(ruleKindLabels, value);
}

export function isRuleOperator(value: string): value is BuyerProfileRuleInput['operator'] {
  return Object.hasOwn(ruleOperatorLabels, value);
}
