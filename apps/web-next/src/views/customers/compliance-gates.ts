/**
 * 6 重行内合规门禁状态模型（纯本地 TS 类型与计算函数，零外部大包运行期依赖）。
 * 对齐 DESIGN.md §5 Signature Move #2 与 phase2-shell-ux-spec.md §5.2。
 */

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
  const suffix = state === 'block' ? 'blockDesc' : state === 'pass' ? 'passDesc' : 'warnDesc';
  return `workbench.compliance.gates.${id}.${suffix}`;
}

export function buildComplianceGates(input: BuildComplianceGatesInput = {}): ComplianceGateItem[] {
  const country = normalizeCountry(input.country);
  const t0 = input.t0CheckResult ?? null;
  const t0Allowed = typeof t0?.allowed === 'boolean' ? t0.allowed : null;
  const t0Blocked = t0Allowed === false;
  const sanctionsBlocked =
    typeof input.sanctionsStatus === 'string' &&
    /hit|blocked|confirmed|sanction/i.test(input.sanctionsStatus);

  // 1. 内容证据
  const evidenceState: ComplianceGateState = input.hasVerifiedEvidence ? 'pass' : 'warn';

  // 2. DNC / 退订 / 疑似拒联 / 法域禁运
  let dncState: ComplianceGateState = 'pass';
  if (input.hasSuppressedContact || sanctionsBlocked || t0Blocked) {
    dncState = 'block';
  } else if (country && EU_CH_DISCLOSURE_COUNTRIES.has(country)) {
    dncState = 'warn';
  }

  // 3. 德国 DE 电话 90 天推定同意
  const deConsentState: ComplianceGateState = country === 'DE' ? 'warn' : 'pass';

  // 4. 实验 Holdout 分桶
  const holdoutHit = Boolean(t0 && (t0.holdout === true || t0.bucket === 'holdout'));
  const holdoutState: ComplianceGateState = holdoutHit ? 'block' : 'pass';

  // 5. 法审哈希激活模板
  const templateState: ComplianceGateState =
    t0 && t0.templateApproved === false ? 'block' : 'pass';

  // 6. 发信健康熔断与发送总开关
  let breakerState: ComplianceGateState = 'pass';
  if ((input.openBreakerCount ?? 0) > 0) {
    breakerState = 'block';
  } else if ((input.halfOpenBreakerCount ?? 0) > 0) {
    breakerState = 'warn';
  }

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
  return gates.filter((g) => g.state === 'warn' || g.state === 'block').length;
}
