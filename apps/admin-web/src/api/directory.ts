import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { endSession, grants, loginNotice, saving, scope, session, switchScope } from './admin';
import { adminRequest, ApiError, isId } from './desk';

export const directoryTitles = {
  all:'全局搜索', workspace:'工作空间', company:'企业客户', user:'用户管理', task:'获客任务',
  request:'请求记录', case:'工单管理', cost:'费用凭证', source:'数据来源', database:'数据库', backup:'备份记录',
};
export type Kind = keyof typeof directoryTitles;
export interface Item {
  kind: Kind; id: string; label: string; origin?: 'document' | 'acquisition'; status?: string; ambiguous?: boolean; isolated?: boolean;
  workspaces: { id: string; name: string; role?: string; status?: string }[];
}
export interface Results {
  items: Item[]; page: number; pageSize: number; batch: number; nextBatch: number | null;
  total: number; hasMore: boolean; truncated: boolean; observedAt: string;
  overview: { workspaces: number; diagnoseWorkspaces: number; costWorkspaces: number;
    companies: number | null; users: number | null; openCases: number | null };
}
function accepts(kind: Kind, actions: readonly string[]) {
  return kind === 'all' || kind === 'workspace'
    ? actions.includes('cost.read') || actions.includes('diagnose')
    : actions.includes(kind === 'cost' ? 'cost.read' : 'diagnose');
}
export function canList(kind: Kind) {
  return grants.value.some(g => accepts(kind, g.actions));
}

// Keep only the submitted filters in memory. Re-read permissions and rows on return.
interface Filters { q: string; workspaceId: string; page: number; batch: number }
const previous = new Map<string, Filters>();
export const returnPath = ref('');
const newSearch = ref(0);
const resetOverview = ref(0);
const defaults = (): Filters => ({ q:'', workspaceId:'', page:1, batch:1 });
watch(session, () => {
  previous.clear();
  returnPath.value = '';
}, { flush:'sync' });

export function clearOverview() {
  previous.delete('/platform');
  resetOverview.value++;
}

export function searchAll(q: string) {
  previous.set('/directory/all', { ...defaults(), q:q.trim() });
  newSearch.value++;
}

function permits(item: Item, workspaceId: string) {
  const target = grants.value.find(g => g.id === workspaceId);
  return target && (item.kind === 'workspace' ? item.id === workspaceId
    : target.actions.includes(item.kind === 'cost' ? 'cost.read' : 'diagnose'));
}

export function useDirectory() {
  const router = useRouter();
  const route = useRoute();
  const path = route.path;
  const kind = computed(() => (route.params.kind ?? 'all') as Kind);
  const availableScopes = computed(() => grants.value.filter(g => accepts(kind.value, g.actions)));
  const submitted = shallowRef(defaults());
  const result = shallowRef<Results>();
  const pending = ref(false);
  const error = ref('');
  const term = ref('');
  const workspaceId = ref('');
  let active: AbortController | undefined;
  function cancel() {
    active?.abort();
    active = undefined;
    pending.value = false;
  }
  onScopeDispose(cancel);

  async function load(filters: Filters) {
    cancel();
    submitted.value = filters;
    result.value = undefined;
    term.value = filters.q;
    workspaceId.value = filters.workspaceId;
    if (scope.value || !availableScopes.value.some(g => !filters.workspaceId || g.id === filters.workspaceId)) {
      error.value = '当前授权范围不支持此查询。';
      return;
    }
    previous.set(path, filters);
    const request = new AbortController();
    active = request;
    pending.value = true;
    error.value = '';
    const timer = window.setTimeout(() => request.abort(), 30000);
    try {
      const data = await adminRequest<Results>('/search', request.signal, {
        kind:kind.value, q:filters.q, workspaceId:filters.workspaceId || undefined,
        page:filters.page, batch:filters.batch, pageSize:20,
      });
      if (active !== request || scope.value || route.path !== path) return;
      if (!data.overview || !Array.isArray(data.items) || data.items.some(item =>
        !Object.hasOwn(directoryTitles, item.kind) || item.kind === 'all' || !item.workspaces.length ||
        item.workspaces.some(w => !permits(item,w.id) || (filters.workspaceId && filters.workspaceId !== w.id))
      )) throw new Error();
      result.value = data;
    } catch (err) {
      if (active !== request || scope.value || route.path !== path) return;
      if (err instanceof ApiError && [401,403].includes(err.status)) {
        endSession();
        loginNotice.value = '登录或授权已变更，请重新登录。';
      } else {
        error.value = err instanceof ApiError && err.status === 400
          ? '请核对查询条件和编号格式。' : '暂时无法读取目录，请重试。';
      }
    } finally {
      window.clearTimeout(timer);
      if (active === request) {
        active = undefined;
        pending.value = false;
      }
    }
  }
  const restore = () => void load(previous.get(path) ?? defaults());
  if (path === '/directory/all') watch(newSearch, restore);
  if (path === '/platform') watch(resetOverview, restore);
  restore();
  const submit = () => void load({ ...defaults(), q:term.value.trim(), workspaceId:workspaceId.value });
  const page = (n:number) => void load({ ...(previous.get(path) ?? defaults()), page:n });
  const batch = (n:number) => void load({ ...(previous.get(path) ?? defaults()), page:1, batch:n });

  function open(item: Item, id: string) {
    if (saving.value || item.ambiguous || !result.value?.items.includes(item) || !item.workspaces.some(w => w.id === id)
        || !permits(item, id)) return;
    const resource = ['cost','database','backup','source'].includes(item.kind);
    if (!(resource ? /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(item.id) : isId(item.id))) {
      error.value = '记录缺少有效编号，请重新查询。';
      return;
    }
    const support = '/support/' + id + '/';
    const targetGrant = grants.value.find(g => g.id === id);
    const workspaceHome = targetGrant?.actions.includes('diagnose')
      ? support + 'customers'
      : targetGrant?.actions.includes('cost.read')
        ? support + 'quality'
        : support + 'governance';
    const paths = {
      workspace: workspaceHome, company:'/customers/'+id+'?company='+item.id,
      user:support+'people/'+item.id, task:support+'acquisition/'+item.id, case:support+'cases/'+item.id,
      request:(item.origin === 'document' ? '/issues/' : support+'acquisition/') + item.id,
      source:support+'sources/'+item.id, database:support+'storage/'+item.id,
      backup:support+'storage/'+item.id, cost:support+'finance/'+item.id,
    };
    if (item.kind === 'all') return;
    returnPath.value = path;
    switchScope(id);
    void router.push(paths[item.kind]);
  }
  return { kind, availableScopes, submitted, result, pending, error, term, workspaceId, submit, page, batch, open };
}
