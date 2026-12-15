import type { PublishBatch, PublishHistoryQuery, PublishTask } from '#/api/channels';
import type { ChannelChange } from '#/composables/use-channel-refresh';

import { computed, onUnmounted, ref, shallowRef, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';

import { channelError, channelsApi, isAbortError } from '#/api/channels';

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
  const batchLoading = ref(false);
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
  let listController: AbortController | null = null;
  let batchController: AbortController | null = null;
  let inFlightListKey: null | string = null;
  let inFlightBatchId: null | string = null;
  let filterDebounceTimer: null | ReturnType<typeof setTimeout> = null;
  let sseRefreshTimer: null | ReturnType<typeof setTimeout> = null;
  const inFlightTasks = new Set<string>();

  function clearPendingFilterTimer() {
    if (filterDebounceTimer !== null) {
      clearTimeout(filterDebounceTimer);
      filterDebounceTimer = null;
    }
  }

  function clearSseRefreshTimer() {
    if (sseRefreshTimer !== null) {
      clearTimeout(sseRefreshTimer);
      sseRefreshTimer = null;
    }
  }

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

  async function load(options: { background?: boolean } = {}) {
    const query = buildQuery();
    const queryKey = JSON.stringify(query);

    // 后台刷新遇到相同条件的在途请求直接复用，避免打断或重复并发。
    if (options.background && loading.value && inFlightListKey === queryKey) {
      return;
    }

    // 主动切换条件或新查询到来时立即中止旧的在途列表请求，防止并发堆积。
    listController?.abort();
    const controller = new AbortController();
    listController = controller;
    inFlightListKey = queryKey;

    const request = ++listRequest;
    loading.value = true;
    try {
      const result = await channelsApi.history(query, { signal: controller.signal });
      if (request !== listRequest || controller.signal.aborted) return;
      const previousById = new Map(rows.value.map((item) => [item.taskId, item]));
      rows.value = result.items.map((item) => {
        const previous = previousById.get(item.taskId);
        return previous && previous.resourceVersion > item.resourceVersion ? previous : item;
      });
      nextCursor.value = result.nextCursor;
      listError.value = '';
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) return;
      if (request === listRequest) listError.value = channelError(error);
    } finally {
      if (request === listRequest) {
        loading.value = false;
        inFlightListKey = null;
        if (listController === controller) listController = null;
      }
    }
  }

  function resetAndLoad(options: { debounceMs?: number } = {}) {
    clearPendingFilterTimer();
    cursors.value = [null];
    nextCursor.value = null;
    const delay = options.debounceMs ?? 0;
    if (delay > 0) {
      filterDebounceTimer = setTimeout(() => {
        filterDebounceTimer = null;
        void load();
      }, delay);
      return;
    }
    void load();
  }

  function clearFilters() {
    clearPendingFilterTimer();
    quickView.value = 'all';
    providerFilter.value = '';
    accountFilter.value = '';
    statusFilter.value = '';
    fromDate.value = '';
    toDate.value = '';
    resetAndLoad();
  }

  async function loadBatch(options: { background?: boolean } = {}) {
    const id = batchId.value;
    if (!id) return;
    if (options.background && batchLoading.value && inFlightBatchId === id) return;

    batchController?.abort();
    const controller = new AbortController();
    batchController = controller;
    inFlightBatchId = id;

    const request = ++batchRequest;
    if (!batch.value || batch.value.batchId !== id) {
      batchLoading.value = true;
    }
    try {
      const result = await channelsApi.batch(id, { signal: controller.signal });
      if (batchId.value !== id || request !== batchRequest || controller.signal.aborted) return;
      if (!batch.value || batch.value.batchId !== id || result.resourceVersion >= batch.value.resourceVersion) {
        batch.value = result;
      }
      detailError.value = '';
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) return;
      if (batchId.value === id && request === batchRequest) detailError.value = channelError(error);
    } finally {
      if (request === batchRequest) {
        batchLoading.value = false;
        inFlightBatchId = null;
        if (batchController === controller) batchController = null;
      }
    }
  }

  function move(direction: -1 | 1) {
    if (loading.value) return;
    clearPendingFilterTimer();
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

  function scheduleSseListRefresh() {
    if (page.value !== 1 || sseRefreshTimer !== null) return;
    sseRefreshTimer = setTimeout(() => {
      sseRefreshTimer = null;
      if (page.value === 1) void load({ background: true });
    }, 350);
  }

  async function change(event: ChannelChange) {
    if (event.resourceType === 'publish_batch') {
      if (batchId.value === event.resourceId && event.version > (batch.value?.resourceVersion ?? 0)) {
        void loadBatch({ background: true });
      }
      if (page.value === 1) scheduleSseListRefresh();
      return;
    }
    if (event.resourceType === 'publish_task') {
      const visibleRow = rows.value.find((item) => item.taskId === event.resourceId);
      const inOpenBatch = Boolean(batch.value?.tasks.some((item) => item.taskId === event.resourceId));
      // 跳过与当前页列表和打开批次均无关的任务事件，避免空间高频事件放大请求。
      if (!visibleRow && !inOpenBatch) {
        if (page.value === 1 && (quickView.value === 'attention' || Boolean(statusFilter.value))) {
          scheduleSseListRefresh();
        }
        return;
      }
      if (
        visibleRow
        && (visibleRow.resourceVersion > event.version
          || (visibleRow.resourceVersion === event.version && visibleRow.status !== 'succeeded'))
      ) {
        return;
      }
      if (inFlightTasks.has(event.resourceId)) return;
      inFlightTasks.add(event.resourceId);
      try {
        const task = await channelsApi.task(event.resourceId);
        updateRow(task);
        if (task.batchId === batchId.value) void loadBatch({ background: true });
        if (
          page.value === 1
          && visibleRow
          && (visibleRow.status !== task.status || visibleRow.deletedAt !== task.deletedAt)
          && (quickView.value === 'attention' || Boolean(statusFilter.value))
        ) {
          scheduleSseListRefresh();
        }
      } catch {
        // The visible page is refreshed by the REST fallback.
      } finally {
        inFlightTasks.delete(event.resourceId);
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
      await loadBatch({ background: true });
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
      await loadBatch({ background: true });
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
      await loadBatch({ background: true });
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
      await loadBatch({ background: true });
    }
  }

  watch(batchId, (nextId) => {
    batchController?.abort();
    batchController = null;
    inFlightBatchId = null;
    batchRequest += 1;
    batch.value = null;
    detailError.value = '';
    batchLoading.value = false;
    if (nextId) void loadBatch();
  }, { immediate: true });

  onUnmounted(() => {
    clearPendingFilterTimer();
    clearSseRefreshTimer();
    listController?.abort();
    batchController?.abort();
    inFlightTasks.clear();
  });

  return {
    accountFilter,
    actingOn,
    batch,
    batchId,
    batchLoading,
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
