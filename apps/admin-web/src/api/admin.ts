import { computed, ref, shallowRef } from 'vue';

export interface Company {
  id: string;
  name: string;
  customer: string;
  owner: string;
  role: string;
  companyUsed: number;
  companyLimit: number;
  spaceUsed: number;
  spaceLimit: number;
  configured: number;
  version: number;
}
export const statusLabels = {
  blocked: '受阻', unknown: '待核实', delayed: '同步延迟', verified: '已验证',
};
export interface Issue {
  id: string;
  workspace: string;
  title: string;
  kind: 'quota' | 'cost' | 'version' | 'receipt' | 'missing';
  state: keyof typeof statusLabels;
  time: string;
  source: string;
  message: string;
  decision?: {label: string; used: number; limit: number}[];
  next: string;
}
interface Money { currency: string; units: string; scale: number }
interface Cost {
  attemptCount: number;
  deliveryCount: number;
  unknownCount: number;
  settled: Money[];
  receivable: Money | null;
}
interface Desk { companies: Company[]; issues: Issue[]; replay: Cost[] }

// The rehearsal server lives outside the repository. No production credential flow yet.
const rehearsal = import.meta.env.DEV && import.meta.env.MODE === 'rehearsal';
export const profiles = rehearsal ? [
  { id: 'support', label: '客服', scope: '单一空间' },
  { id: 'operator', label: '运营', scope: '两个空间' },
] : [];
const key = 'gain.admin.readonly.profile';
const scopeKey = 'gain.admin.readonly.scope';
const data = shallowRef<Desk>();
const role = ref('');
const selected = ref('');
let pending: AbortController | undefined;
let generation = 0;
export const session = computed(() => profiles.find(p => p.id === role.value));
export const busy = ref(false);
export const unavailable = ref(false);
export const scope = computed(() => selected.value);
export const companies = computed(() => data.value?.companies ?? []);
export const issues = computed(() => (data.value?.issues ?? []).filter(row =>
  (!selected.value || selected.value === row.workspace) &&
  companies.value.some(c => c.id === row.workspace)));
export const replay = computed(() => data.value?.replay ?? []);
export function company(id: unknown) {
  if (selected.value && id !== selected.value) return undefined;
  return companies.value.find(c => c.id === id);
}
export function switchScope(id: string) {
  if (id && !companies.value.some(c => c.id === id)) return;
  if (rehearsal) sessionStorage.setItem(scopeKey, id);
  selected.value = id;
}
export function endSession() {
  generation++;
  pending?.abort();
  role.value = '';
  selected.value = '';
  data.value = undefined;
  busy.value = false;
  unavailable.value = false;
  if (rehearsal) {
    sessionStorage.removeItem(key);
    sessionStorage.removeItem(scopeKey);
  }
}
export async function openSession(id: string, previousScope = '') {
  endSession();
  if (!rehearsal || !profiles.some(p => p.id === id)) return false;
  const current = generation;
  const controller = new AbortController();
  pending = controller;
  busy.value = true;
  const timer = window.setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch('/api/admin/v1/desk', {
      headers: { 'x-sample-role': id }, signal: controller.signal, cache: 'no-store',
      credentials: 'omit', redirect: 'error',
    });
    if (!response.ok) throw new Error();
    const result: Desk = await response.json();
    if (current !== generation) return false;
    if (![result.companies, result.issues, result.replay].every(Array.isArray)) throw new Error();
    if (previousScope && !result.companies.some(c => c.id === previousScope)) return false;
    sessionStorage.setItem(scopeKey, previousScope);
    sessionStorage.setItem(key, id);
    selected.value = previousScope;
    data.value = result;
    role.value = id;
    return true;
  } catch {
    if (current === generation) unavailable.value = true;
    return false;
  } finally {
    window.clearTimeout(timer);
    if (current === generation) busy.value = false;
  }
}
export async function restoreSession() {
  if (!rehearsal) return;
  const id = sessionStorage.getItem(key);
  if (id) await openSession(id, sessionStorage.getItem(scopeKey) ?? '');
}
