import { computed, shallowRef, watch, type Ref } from 'vue';
import { useUserStore } from '@vben/stores';
import type { GainosUserInfo } from './core/user';
import type { Purpose } from './content-evidence';

export interface ReviewedDraft {
  id: string;
  purpose: Exclude<Purpose, 'site'>;
  companyId: string;
  products: string[];
  versions: string[];
  text: string;
}

// Tab memory only. Never store the text in a route, persistent store or browser storage.
const pending = shallowRef<ReviewedDraft[]>([]);
const seller = shallowRef('');
let owner = '';

export function useReviewedDrafts() {
  const store = useUserStore();
  const identity = computed(() => {
    const user = store.userInfo as GainosUserInfo | null;
    return user?.workspaceId && user.userId ? JSON.stringify([user.workspaceId, user.userId, user.roles]) : '';
  });
  watch(identity, value => {
    if (owner === value) return;
    owner = value;
    pending.value = [];
    seller.value = '';
  }, { immediate: true, flush: 'sync' });

  function selectSeller(companyId: string) {
    if (companyId === seller.value) return;
    pending.value = [];
    seller.value = companyId;
  }
  function stageDraft(draft: ReviewedDraft) {
    if (!identity.value || !draft.id || !draft.text.trim() || !draft.versions.length) return false;
    selectSeller(draft.companyId);
    pending.value = [draft, ...pending.value.filter(row => row.id !== draft.id)].slice(0, 20);
    return true;
  }
  return { identity, selectSeller, stageDraft };
}

export function useReviewedComposer(
  purpose: ReviewedDraft['purpose'], text: Ref<string>, target: () => string,
  companyId?: () => string | undefined,
) {
  const { identity } = useReviewedDrafts();
  const options = computed(() => pending.value.filter(draft =>
    identity.value && draft.purpose === purpose && (!companyId?.() || draft.companyId === companyId())));
  const active = shallowRef<ReviewedDraft>();
  const edited = shallowRef(false);
  const evidenceDraftId = computed(() => active.value?.id);

  function clear() {
    const owned = !!active.value || edited.value;
    active.value = undefined;
    edited.value = false;
    if (owned) text.value = '';
  }
  function choose(id: string) {
    const draft = options.value.find(item => item.id === id);
    if (!draft) return;
    text.value = draft.text;
    active.value = draft;
    edited.value = false;
  }
  function invalidate() {
    if (active.value) edited.value = true;
    active.value = undefined;
  }
  watch(text, value => {
    if (active.value && active.value.text !== value) invalidate();
    if (!value.trim()) edited.value = false;
  }, { flush: 'sync' });
  watch([identity, seller], clear, { flush: 'sync' });
  watch(target, () => {
    if (companyId?.() && seller.value && seller.value !== companyId()) clear();
    else invalidate();
  }, { flush: 'sync' });
  return { identity, options, active, edited, evidenceDraftId, choose, clear, invalidate, seller: computed(() => seller.value) };
}
