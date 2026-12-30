/**
 * 6 重行内合规门禁状态模型（纯本地 TS 类型与计算函数，零外部大包运行期依赖）。
 * 对齐 DESIGN.md §5 Signature Move #2 与 phase2-shell-ux-spec.md §5.2。
 */

import { sanctionsHeld } from '@/domains/customers/lead-eligibility';

export function isSuppressed(value: unknown): boolean {
  return value === true || (!!value && typeof value === 'object' &&
    'suppressed' in value && value.suppressed === true);
}

function entries(value: unknown) {
  return value && typeof value === 'object' ? Object.entries(value) : [];
}

export function channelDecisions(result?: Record<string, unknown> | null) {
  const suppressions = entries(result?.channelSuppressions);
  return entries(result?.channels).map(([channel, verdict]) => {
    const hit = suppressions.find(([key]) => key === (channel === 'mailto' ? 'email' : channel))?.[1];
    // A missing destination is not a do-not-contact decision. It still cannot
    // be used to record a touch or start an outreach action.
    const missing = ['NO_EMAIL', 'NO_LINKEDIN_TARGET', 'NO_PHONE_OR_WHATSAPP', 'NO_FORM_URL'].includes(verdict?.reasonCode);
    const blocked = result?.blockedAll === true || result?.consentStatus === 'OPT_OUT' ||
      isSuppressed(hit) || (verdict?.allowed === false && !missing);
    const reason = hit?.reason ?? result?.blockCode ?? verdict?.reasonCode;
    return { channel, blocked, reason: typeof reason === 'string' ? reason : null };
  });
}

export type ComplianceGateState = 'pass' | 'warn' | 'block' | 'pending';

export type ComplianceGateId =
  | 'contentEvidence'
  | 'dncJurisdiction'
  | 'dePhoneConsent'
  | 'holdoutBucket'
  | 'legalTemplate'
  | 'breakerSwitch';

export interface ComplianceGateItem {
  id: ComplianceGateId;
  state: ComplianceGateState;
  shortKey: string;
  titleKey: string;
  descKey: string;
}

export interface BuildComplianceGatesInput {
  country?: string | null;
  hasVerifiedEvidence?: boolean;
  hasSuppressedContact?: boolean;
  sanctionsStatus?: string | null;
  openBreakerCount?: number;
  halfOpenBreakerCount?: number;
  t0CheckResult?: Record<string, unknown> | null;
}

const EU_CH_DISCLOSURE_COUNTRIES = new Set([
  'AT', 'BE', 'BG', 'CH', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI', 'FR',
  'GR', 'HR', 'HU', 'IE', 'IT', 'LT', 'LU', 'LV', 'MT', 'NL', 'PL', 'PT',
  'RO', 'SE', 'SI', 'SK',
]);

function normalizeCountry(raw: string | null | undefined): string {
  return (raw ?? '').trim().toUpperCase().slice(0, 2);
}

function gateDescKey(id: ComplianceGateId, state: ComplianceGateState): string {
  if (state === 'pending') return 'workbench.compliance.pendingEvidence';
  const suffix = state === 'block' ? 'blockDesc' : state === 'pass' ? 'passDesc' : 'warnDesc';
  return `workbench.compliance.gates.${id}.${suffix}`;
}

export function buildComplianceGates(input: BuildComplianceGatesInput = {}): ComplianceGateItem[] {
  const country = normalizeCountry(input.country);
  const t0 = input.t0CheckResult ?? null;
  const channels = channelDecisions(t0);
  const denied = channels.filter(c => c.blocked);
  const suppressed = entries(t0?.channelSuppressions).some(([, hit]) => isSuppressed(hit));
  const block = input.hasSuppressedContact || sanctionsHeld(input.sanctionsStatus) ||
    t0?.blockedAll === true || t0?.consentStatus === 'OPT_OUT' || suppressed ||
    (denied.length > 0 && denied.length === channels.length);
  const dncState = block ? 'block' : denied.length || EU_CH_DISCLOSURE_COUNTRIES.has(country) ? 'warn' : 'pending';
  const evidenceState = input.hasVerifiedEvidence === true ? 'pass' : 'pending';
  const deConsentState = country === 'DE' ? 'warn' : 'pending';
  const holdoutState = t0?.holdout === true || t0?.bucket === 'holdout' ? 'block' : 'pending';
  const templateState = t0?.templateApproved === false ? 'block' : 'pending';
  const breakerState = (input.openBreakerCount ?? 0) > 0 ? 'block'
    : (input.halfOpenBreakerCount ?? 0) > 0 ? 'warn' : 'pending';

  const rawGates: Array<{ id: ComplianceGateId; state: ComplianceGateState }> = [
    { id: 'contentEvidence', state: evidenceState },
    { id: 'dncJurisdiction', state: dncState },
    { id: 'dePhoneConsent', state: deConsentState },
    { id: 'holdoutBucket', state: holdoutState },
    { id: 'legalTemplate', state: templateState },
    { id: 'breakerSwitch', state: breakerState },
  ];

  return rawGates.map(({ id, state }) => ({
    id,
    state,
    shortKey: `workbench.compliance.gates.${id}.short`,
    titleKey: `workbench.compliance.gates.${id}.title`,
    descKey: gateDescKey(id, state),
  }));
}

export function countAttentionGates(gates: readonly ComplianceGateItem[]): number {
  return gates.filter((g) => g.state !== 'pass').length;
}
