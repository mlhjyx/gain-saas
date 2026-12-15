import type { PublishBatch, PublishHistoryQuery, PublishTask } from '#/api/channels';
import type { ChannelChange } from '#/composables/use-channel-refresh';

import { computed, ref, shallowRef, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';

import { channelError, channelsApi } from '#/api/channels';

const publicId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export type HistoryQuickView = 'all' | 'attention' | 'mine';

export function usePublishHistory() {
  const router = useRouter();
  const route = useRoute();
  const cursors = ref<Array<null | string>>([null]);
  const nextCursor = ref<null | string>(null);
  const rows = shallowRef<PublishTask[]>([]);
  const batch = shallowRef<null | PublishBatch>(null);
  const loading = ref(false);
  const listError = ref('');
  const detailError = ref('');
  const actingOn = ref<null | string>(null);

  // R2 服务端筛选条件
  const quickView = ref<HistoryQuickView>('all');
  const providerFilter = ref<string>('');
  const accountFilter = ref<string>('');
  const statusFilter = ref<string>('');
  const fromDate = ref<string>('');
  const toDate = ref<string>('');

  const batchId = computed(() => {
    const input = route.query.batchId;
    return typeof input === 'string' && publicId.test(input) ? input.toLowerCase() : null;
  });
  const page = computed(() => cursors.value.length);
  const hasActiveFilters = computed(() =>
    quickView.value !== 'all'
    || Boolean(providerFilter.value)
    || Boolean(accountFilter.value)
    || Boolean(statusFilter.value)
    || Boolean(fromDate.value)
    || Boolean(toDate.value),
  );

  let listRequest = 0;
  let batchRequest = 0;

  function buildQuery(): PublishHistoryQuery {
    const query: PublishHistoryQuery = {
      cursor: cursors.value.at(-1) ?? null,
      limit: 12,
    };
    if (quickView.value === 'mine') query.mine = true;
    if (quickView.value === 'attention') query.status = 'attention';
    else if (statusFilter.value) query.status = statusFilter.value;
    if (providerFilter.value) query.provider = providerFilter.value;
    if (accountFilter.value) query.accountId = accountFilter.value;
    if (fromDate.value) query.from = fromDate.value;
    if (toDate.value) query.to = toDate.value;
    return query;
  }

  async function load() {
    const request = ++listRequest;
    loading.value = true;
    try {
      const result = await channelsApi.history(buildQuery());
      if (request !== listRequest) return;
      const previousById = new Map(rows.value.map((item) => [item.taskId, item]));
      rows.value = result.items.map((item) => {
        const previous = previousById.get(item.taskId);
        return previous && previous.resourceVersion > item.resourceVersion ? previous : item;
      });
      nextCursor.value = result.nextCursor;
      listError.value = '';
    } catch (error) {
      if (request === listRequest) listError.value = channelError(error);
    } finally {
      if (request === listRequest) loading.value = false;
    }
  }

  function resetAndLoad() {
    cursors.value = [null];
    nextCursor.value = null;
    void load();
  }

  function clearFilters() {
    quickView.value = 'all';
    providerFilter.value = '';
    accountFilter.value = '';
    statusFilter.value = '';
    fromDate.value = '';
    toDate.value = '';
    resetAndLoad();
  }

  async function loadBatch() {
    const id = batchId.value;
    if (!id) return;
    const request = ++batchRequest;
    try {
      const result = await channelsApi.batch(id);
      if (batchId.value !== id || request !== batchRequest) return;
      if (!batch.value || result.resourceVersion >= batch.value.resourceVersion) batch.value = result;
    } catch (error) {
      if (batchId.value === id && request === batchRequest) detailError.value = channelError(error);
    }
  }

  function move(direction: -1 | 1) {
    if (loading.value) return;
    if (direction === -1 && page.value > 1) cursors.value.pop();
    else if (direction === 1 && nextCursor.value) cursors.value.push(nextCursor.value);
    else return;
    void load();
  }

  function showBatch(id: null | string) {
    const query = { ...route.query };
    if (id) query.batchId = id;
    else delete query.batchId;
    return router.replace({ query });
  }

  function updateRow(task: PublishTask) {
    rows.value = rows.value.map((row) =>
      row.taskId === task.taskId && task.resourceVersion >= row.resourceVersion ? task : row,
    );
  }

  async function change(event: ChannelChange) {
    if (event.resourceType === 'publish_batch') {
      if (batchId.value === event.resourceId && event.version > (batch.value?.resourceVersion ?? 0)) void loadBatch();
      if (page.value === 1 && !loading.value) void load();
    }
    if (event.resourceType === 'publish_task') {
      const row = rows.value.find((item) => item.taskId === event.resourceId);
      if (row && (row.resourceVersion > event.version || (row.resourceVersion === event.version && row.status !== 'succeeded'))) return;
      try {
        const task = await channelsApi.task(event.resourceId);
        updateRow(task);
        if (task.batchId === batchId.value) void loadBatch();
      } catch {
        // The visible page is refreshed by the REST fallback.
      }
    }
  }

  async function reconcile(taskId: string): Promise<null | PublishTask> {
    if (actingOn.value) return null;
    actingOn.value = taskId;
    detailError.value = '';
    try {
      const updated = await channelsApi.reconcile(taskId);
      updateRow(updated);
      return updated;
    } catch (error) {
      detailError.value = channelError(error);
      return null;
    } finally {
      actingOn.value = null;
      await loadBatch();
    }
  }

  async function withdraw(taskId: string): Promise<null | PublishTask> {
    if (actingOn.value) return null;
    actingOn.value = taskId;
    detailError.value = '';
    try {
      const updated = await channelsApi.withdraw(taskId);
      updateRow(updated);
      return updated;
    } catch (error) {
      detailError.value = channelError(error);
      return null;
    } finally {
      actingOn.value = null;
      await loadBatch();
    }
  }

  async function deletePost(taskId: string): Promise<null | PublishTask> {
    if (actingOn.value) return null;
    actingOn.value = taskId;
    detailError.value = '';
    try {
      const updated = await channelsApi.deletePost(taskId);
      updateRow(updated);
      return updated;
    } catch (error) {
      detailError.value = channelError(error);
      return null;
    } finally {
      actingOn.value = null;
      await loadBatch();
    }
  }

  async function setManualDeleted(taskId: string, deleted: boolean): Promise<null | PublishTask> {
    if (actingOn.value) return null;
    actingOn.value = taskId;
    detailError.value = '';
    try {
      const updated = await channelsApi.setManualDeleted(taskId, deleted);
      updateRow(updated);
      return updated;
    } catch (error) {
      detailError.value = channelError(error);
      return null;
    } finally {
      actingOn.value = null;
      await loadBatch();
    }
  }

  watch(batchId, () => {
    batchRequest += 1;
    batch.value = null;
    detailError.value = '';
    void loadBatch();
  }, { immediate: true });

  return {
    accountFilter,
    actingOn,
    batch,
    batchId,
    change,
    clearFilters,
    deletePost,
    detailError,
    fromDate,
    hasActiveFilters,
    listError,
    load,
    loadBatch,
    loading,
    move,
    nextCursor,
    page,
    providerFilter,
    quickView,
    reconcile,
    resetAndLoad,
    rows,
    setManualDeleted,
    showBatch,
    statusFilter,
    toDate,
    withdraw,
  };
}
