import type { PublishBatch, PublishHistoryGrouping, PublishHistoryQuery, PublishHistoryView, PublishPresenceResult, PublishTask } from '#/api/channels';
import type { ChannelChange } from '#/composables/use-channel-refresh';

import { computed, onUnmounted, ref, shallowRef, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';

import { channelError, channelsApi, isAbortError } from '#/api/channels';

const publicId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function usePublishHistory() {
  const router = useRouter();
  const route = useRoute();
  const cursors = ref<Array<null | string>>([null]);
  const nextCursor = ref<null | string>(null);
  const rows = shallowRef<PublishTask[]>([]);
  const batch = shallowRef<null | PublishBatch>(null);
  const loading = ref(false);
  const pendingFilter = ref(false);
  const checkingPresence = ref(false);
  const batchLoading = ref(false);
  const listError = ref('');
  const batchError = ref('');
  const detailError = ref('');
  const actingOn = ref<null | string>(null);

  // R2 服务端筛选条件
  const quickView = ref<PublishHistoryView>('all');
  const groupBy = ref<PublishHistoryGrouping>('batch');
  const mine = ref(false);
  const counts = shallowRef<Record<PublishHistoryView, number>>();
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
    quickView.value !== 'all' || mine.value
    || Boolean(providerFilter.value)
    || Boolean(accountFilter.value)
    || Boolean(statusFilter.value)
    || Boolean(fromDate.value)
    || Boolean(toDate.value),
  );

  let listRequest = 0;
  let listScope = 0;
  let refreshAfterList = false;
  let presenceController: AbortController | null = null;
  let batchRequest = 0;
  let listController: AbortController | null = null;
  let batchController: AbortController | null = null;
  let inFlightBatchId: null | string = null;
  let filterDebounceTimer: null | ReturnType<typeof setTimeout> = null;
  let sseRefreshTimer: null | ReturnType<typeof setTimeout> = null;
  /** 记录在途单任务请求已见最高版本，请求返回落后时自动补查一次（N1）。 */
  const inFlightTaskTargetVersion = new Map<string, number>();

  function clearPendingFilterTimer() {
    if (filterDebounceTimer !== null) {
      clearTimeout(filterDebounceTimer);
      filterDebounceTimer = null;
    }
    pendingFilter.value = false;
  }

  function clearSseRefreshTimer() {
    if (sseRefreshTimer !== null) {
      clearTimeout(sseRefreshTimer);
      sseRefreshTimer = null;
    }
  }

  function buildQuery(cursor = cursors.value.at(-1) ?? null): PublishHistoryQuery {
    const query: PublishHistoryQuery = {
      cursor,
      limit: 12,
      groupBy: groupBy.value,
      view: quickView.value,
    };
    if (mine.value) query.mine = true;
    if (statusFilter.value) query.status = statusFilter.value;
    if (providerFilter.value) query.provider = providerFilter.value;
    if (accountFilter.value) query.accountId = accountFilter.value;
    if (fromDate.value) query.from = fromDate.value;
    if (toDate.value) query.to = toDate.value;
    return query;
  }

  async function load(options: { background?: boolean; targetCursors?: Array<null | string> } = {}) {
    let targetCursors = options.targetCursors ?? cursors.value;
    const query = buildQuery(targetCursors.at(-1));

    // 后台刷新不打断进行中的翻页或筛选请求。
    if (options.background && (loading.value || pendingFilter.value)) {
      return;
    }

    // 主动切换条件或新查询到来时立即中止旧的在途列表请求，防止并发堆积。
    listController?.abort();
    const controller = new AbortController();
    listController = controller;
    refreshAfterList = false;

    const request = ++listRequest;
    loading.value = true;
    try {
      let result = await channelsApi.history(query, { signal: controller.signal });
      if (request !== listRequest || controller.signal.aborted) return;
      // A mutation or an SSE event can remove the final visible item on this page.
      while (!result.items.length && targetCursors.length > 1) {
        targetCursors = targetCursors.slice(0, -1);
        result = await channelsApi.history({ ...query, cursor: targetCursors.at(-1) }, { signal: controller.signal });
        if (request !== listRequest || controller.signal.aborted) return;
      }
      const previousById = new Map(rows.value.map((item) => [item.taskId, item]));
      rows.value = result.items.map((item) => {
        const previous = previousById.get(item.taskId);
        const row = previous && previous.resourceVersion > item.resourceVersion
          ? { ...previous, batchTaskCount: item.batchTaskCount, matchesFilter: item.matchesFilter }
          : item;
        const latest = previous && (previous.batchVersion ?? 0) > (item.batchVersion ?? 0) ? previous : item;
        return withBatchStatus(row, latest.batchStatus, latest.batchVersion);
      });
      cursors.value = targetCursors;
      counts.value = result.counts;
      nextCursor.value = result.nextCursor;
      listError.value = '';
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) return;
      if (request === listRequest) {
        listError.value = channelError(error);
      }
    } finally {
      if (request === listRequest) {
        loading.value = false;
        if (listController === controller) listController = null;
        if (refreshAfterList && !pendingFilter.value) void load({ background: true });
      }
    }
  }

  async function refreshPresence(): Promise<'failed' | null | PublishPresenceResult> {
    if (checkingPresence.value || loading.value || pendingFilter.value) return null;
    // LinkedIn 只支持按原请求核对未知结果，不支持检查发布后的帖子是否仍存在。
    if (providerFilter.value === 'linkedin') {
      await load();
      return null;
    }
    checkingPresence.value = true;
    const controller = new AbortController();
    presenceController = controller;
    const scope = listScope;
    const query = buildQuery();
    try {
      const [, result] = await Promise.all([
        load(),
        channelsApi.checkPublishPresence(query, { signal: controller.signal }).catch(() => 'failed' as const),
      ]);
      if (scope !== listScope) return null;
      await Promise.all([load(), loadBatch()]);
      return scope === listScope ? result : null;
    } finally {
      if (presenceController === controller) presenceController = null;
      checkingPresence.value = false;
    }
  }

  /**
   * 筛选变化时立即中止旧请求、递增值版本号并重置游标，防止防抖窗口内旧响应回写列表或游标（B3）。
   */
  function resetAndLoad(options: { debounceMs?: number } = {}) {
    clearPendingFilterTimer();
    clearSseRefreshTimer();
    listScope += 1;
    refreshAfterList = false;
    listController?.abort();
    listController = null;
    listRequest += 1;
    loading.value = false;
    rows.value = [];
    counts.value = undefined;
    listError.value = '';
    cursors.value = [null];
    nextCursor.value = null;

    const delay = options.debounceMs ?? 0;
    if (delay > 0) {
      pendingFilter.value = true;
      filterDebounceTimer = setTimeout(() => {
        filterDebounceTimer = null;
        pendingFilter.value = false;
        void load();
      }, delay);
      return;
    }
    void load();
  }

  function clearFilters() {
    clearPendingFilterTimer();
    quickView.value = 'all';
    mine.value = false;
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
        rows.value = rows.value.map((row) => row.batchId === id
          ? withBatchStatus(row, result.status, result.resourceVersion)
          : row);
      }
      batchError.value = '';
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) return;
      if (batchId.value === id && request === batchRequest) batchError.value = channelError(error);
    } finally {
      if (request === batchRequest) {
        batchLoading.value = false;
        inFlightBatchId = null;
        if (batchController === controller) batchController = null;
      }
    }
  }

  function move(direction: -1 | 1) {
    if (loading.value || pendingFilter.value) return;
    let targetCursors: Array<null | string>;
    if (direction === -1 && page.value > 1) targetCursors = cursors.value.slice(0, -1);
    else if (direction === 1 && nextCursor.value) targetCursors = [...cursors.value, nextCursor.value];
    else return;
    listScope += 1;
    clearSseRefreshTimer();
    void load({ targetCursors });
  }

  function showBatch(id: null | string) {
    const query = { ...route.query };
    if (id) query.batchId = id;
    else delete query.batchId;
    return router.replace({ query });
  }

  // 单个目标的版本与整批版本独立递增，迟到的列表和详情只能更新各自较新的部分。
  function withBatchStatus(row: PublishTask, status: PublishTask['batchStatus'], version?: number) {
    if (!status || (version ?? 0) < (row.batchVersion ?? 0)) return row;
    if (row.batchStatus === status && row.batchVersion === version) return row;
    return { ...row, batchStatus: status, batchVersion: version };
  }

  function updateRow(task: PublishTask) {
    rows.value = rows.value.map((row) => {
      if (row.batchId !== task.batchId) return row;
      const updated = row.taskId === task.taskId && task.resourceVersion >= row.resourceVersion
        ? { ...task, batchTaskCount: row.batchTaskCount, matchesFilter: row.matchesFilter, batchStatus: row.batchStatus, batchVersion: row.batchVersion }
        : row;
      return withBatchStatus(updated, task.batchStatus, task.batchVersion);
    });
  }

  function scheduleSseListRefresh() {
    if (sseRefreshTimer !== null) return;
    const scope = listScope;
    sseRefreshTimer = setTimeout(() => {
      sseRefreshTimer = null;
      if (scope !== listScope || pendingFilter.value) return;
      if (loading.value) refreshAfterList = true;
      else void load({ background: true });
    }, 350);
  }

  async function fetchTaskWithVersionCatchup(taskId: string, initialVersion: number, previousRow?: PublishTask) {
    inFlightTaskTargetVersion.set(taskId, initialVersion);
    try {
      let remainingRetries = 2;
      while (remainingRetries > 0) {
        remainingRetries -= 1;
        const targetVersion = inFlightTaskTargetVersion.get(taskId) ?? initialVersion;
        const task = await channelsApi.task(taskId);
        updateRow(task);
        if (task.batchId === batchId.value) void loadBatch({ background: true });
        if (
          previousRow
          && (previousRow.status !== task.status || previousRow.deleteState !== task.deleteState || previousRow.deletedAt !== task.deletedAt)
        ) {
          scheduleSseListRefresh();
        }
        const latestWanted = inFlightTaskTargetVersion.get(taskId) ?? targetVersion;
        if (task.resourceVersion >= latestWanted) break;
      }
    } catch {
      // The visible page is refreshed by the REST fallback.
    } finally {
      inFlightTaskTargetVersion.delete(taskId);
    }
  }

  async function change(event: ChannelChange) {
    if (event.resourceType === 'publish_batch') {
      if (batchId.value === event.resourceId && event.version > (batch.value?.resourceVersion ?? 0)) {
        void loadBatch({ background: true });
      }
      scheduleSseListRefresh();
      return;
    }
    if (event.resourceType === 'publish_task') {
      const visibleRow = rows.value.find((item) => item.taskId === event.resourceId);
      const inOpenBatch = Boolean(batch.value?.tasks.some((item) => item.taskId === event.resourceId));
      // 页外任务也会改变筛选计数，只合并刷新列表，无需逐条读取详情。
      if (!visibleRow) {
        scheduleSseListRefresh();
        if (!inOpenBatch) return;
      }
      if (
        visibleRow
        && (visibleRow.resourceVersion > event.version
          || (visibleRow.resourceVersion === event.version && visibleRow.status !== 'succeeded'))
      ) {
        return;
      }
      const existingWanted = inFlightTaskTargetVersion.get(event.resourceId);
      if (existingWanted !== undefined) {
        if (event.version > existingWanted) {
          inFlightTaskTargetVersion.set(event.resourceId, event.version);
        }
        return;
      }
      await fetchTaskWithVersionCatchup(event.resourceId, event.version, visibleRow);
    }
  }

  async function reconcile(taskId: string): Promise<null | PublishTask> {
    if (actingOn.value) return null;
    const originBatch = batchId.value;
    actingOn.value = taskId;
    detailError.value = '';
    try {
      const updated = await channelsApi.reconcile(taskId);
      updateRow(updated);
      scheduleSseListRefresh();
      return updated;
    } catch (error) {
      if (originBatch === batchId.value) detailError.value = channelError(error);
      return null;
    } finally {
      if (originBatch && originBatch === batchId.value) await loadBatch({ background: true });
      actingOn.value = null;
    }
  }

  async function withdraw(taskId: string): Promise<null | PublishTask> {
    if (actingOn.value) return null;
    const originBatch = batchId.value;
    actingOn.value = taskId;
    detailError.value = '';
    try {
      const updated = await channelsApi.withdraw(taskId);
      updateRow(updated);
      scheduleSseListRefresh();
      return updated;
    } catch (error) {
      if (originBatch === batchId.value) detailError.value = channelError(error);
      return null;
    } finally {
      if (originBatch && originBatch === batchId.value) await loadBatch({ background: true });
      actingOn.value = null;
    }
  }

  async function deletePost(taskId: string): Promise<null | PublishTask> {
    if (actingOn.value) return null;
    const originBatch = batchId.value;
    actingOn.value = taskId;
    detailError.value = '';
    try {
      const updated = await channelsApi.deletePost(taskId);
      updateRow(updated);
      if (!pendingFilter.value) await load();
      return updated;
    } catch (error) {
      if (originBatch === batchId.value) detailError.value = channelError(error);
      return null;
    } finally {
      if (originBatch && originBatch === batchId.value) await loadBatch();
      actingOn.value = null;
    }
  }

  async function setManualDeleted(taskId: string, deleted: false): Promise<null | PublishTask> {
    if (actingOn.value) return null;
    const originBatch = batchId.value;
    actingOn.value = taskId;
    detailError.value = '';
    try {
      const updated = await channelsApi.setManualDeleted(taskId, deleted);
      updateRow(updated);
      if (!pendingFilter.value) await load();
      return updated;
    } catch (error) {
      if (originBatch === batchId.value) detailError.value = channelError(error);
      return null;
    } finally {
      if (originBatch && originBatch === batchId.value) await loadBatch();
      actingOn.value = null;
    }
  }

  watch(batchId, (nextId) => {
    batchController?.abort();
    batchController = null;
    inFlightBatchId = null;
    batchRequest += 1;
    batch.value = null;
    batchError.value = '';
    detailError.value = '';
    batchLoading.value = false;
    if (nextId) void loadBatch();
  }, { immediate: true });

  onUnmounted(() => {
    clearPendingFilterTimer();
    clearSseRefreshTimer();
    listScope += 1;
    refreshAfterList = false;
    presenceController?.abort();
    listController?.abort();
    batchController?.abort();
    inFlightTaskTargetVersion.clear();
  });

  return {
    accountFilter,
    actingOn,
    batch,
    batchError,
    batchId,
    batchLoading,
    change,
    checkingPresence,
    clearFilters,
    counts,
    groupBy,
    mine,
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
    pendingFilter,
    providerFilter,
    quickView,
    reconcile,
    refreshPresence,
    resetAndLoad,
    rows,
    showBatch,
    statusFilter,
    toDate,
    setManualDeleted,
    withdraw,
  };
}
