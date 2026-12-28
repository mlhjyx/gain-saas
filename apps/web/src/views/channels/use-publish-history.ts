import type { PublishBatch, PublishHistoryGrouping, PublishHistoryQuery, PublishHistoryView, PublishPresenceResult, PublishRow, PublishTask } from '#/api/channels';
import type { ChannelChange } from '#/composables/use-channel-refresh';

import { computed, onUnmounted, ref, type Ref, shallowRef, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';

import { channelError, channelsApi, isAbortError } from '#/api/channels';
import { useSocialPublishQueueStore } from '#/stores/social-publish-queue';

const publicId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function usePublishHistory(userIdentity: Readonly<Ref<string>>) {
  const publishQueue = useSocialPublishQueueStore();
  const identity = computed(() => publishQueue.sessionInvalidated ? '' : userIdentity.value);
  const activeIdentity = computed(() => publishQueue.sessionChecking ? '' : identity.value);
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
  let refreshAfterBatch = false;
  let disposed = false;
  let session = 0;
  // Comment writes can change counters without a new task version or metrics timestamp.
  // Break ties by request start order, across the list, batch detail and event-driven reads.
  let readSequence = 0;
  const metricsRead = new WeakMap<object, number>();
  function rememberMetrics(task: PublishRow, read: number) {
    if (task.metricsSummary) metricsRead.set(task.metricsSummary, Math.max(read, metricsRead.get(task.metricsSummary) ?? 0));
  }
  let filterDebounceTimer: null | ReturnType<typeof setTimeout> = null;
  let sseRefreshTimer: null | ReturnType<typeof setTimeout> = null;
  // 互动更新沿用成功任务版本。同版的新事件在读请求结束后也要补查，连续突发只补一次。
  const inFlightTasks = new Map<string, { dirty: boolean; version: number }>();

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

  function cancelPresence() {
    presenceController?.abort();
    presenceController = null;
    checkingPresence.value = false;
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
    // 记录按浏览器本地时区展示。服务端把无时区的纯日期按 UTC 解释。
    if (fromDate.value) query.from = new Date(fromDate.value + 'T00:00:00').toISOString();
    if (toDate.value) query.to = new Date(toDate.value + 'T23:59:59.999').toISOString();
    return query;
  }

  async function load(options: { background?: boolean; targetCursors?: Array<null | string> } = {}) {
    if (disposed || !activeIdentity.value) return;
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
    const read = ++readSequence;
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
        rememberMetrics(item, read);
        const previous = previousById.get(item.taskId);
        const row = { ...mergeTask(item, previous), batchTaskCount: item.batchTaskCount, matchesFilter: item.matchesFilter };
        const latest = previous && (previous.batchVersion ?? 0) > (item.batchVersion ?? 0) ? previous : item;
        return withBatchStatus(row, latest.batchStatus, latest.batchVersion);
      });
      syncOpenBatch();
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
    if (disposed || !activeIdentity.value || checkingPresence.value || loading.value || pendingFilter.value) return null;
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
      if (presenceController === controller) {
        presenceController = null;
        checkingPresence.value = false;
      }
    }
  }

  /**
   * 筛选变化时立即中止旧请求、递增值版本号并重置游标，防止防抖窗口内旧响应回写列表或游标（B3）。
   */
  function stopListReads() {
    cancelPresence();
    clearPendingFilterTimer();
    clearSseRefreshTimer();
    listScope += 1;
    refreshAfterList = false;
    listController?.abort();
    listController = null;
    listRequest += 1;
    loading.value = false;
  }

  function resetList() {
    stopListReads();
    rows.value = [];
    counts.value = undefined;
    listError.value = '';
    cursors.value = [null];
    nextCursor.value = null;
  }

  function resetAndLoad(options: { debounceMs?: number } = {}) {
    resetList();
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
    if (!id || disposed || !activeIdentity.value) return;
    if (options.background && inFlightBatchId === id) {
      refreshAfterBatch = true;
      return;
    }

    batchController?.abort();
    refreshAfterBatch = false;
    const controller = new AbortController();
    batchController = controller;
    inFlightBatchId = id;

    const request = ++batchRequest;
    const read = ++readSequence;
    if (!batch.value || batch.value.batchId !== id) {
      batchLoading.value = true;
    }
    try {
      const result = await channelsApi.batch(id, { signal: controller.signal });
      if (batchId.value !== id || request !== batchRequest || controller.signal.aborted) return;
      if (result.batchId !== id) throw new Error('Batch response mismatch');
      for (const item of result.tasks) rememberMetrics(item, read);
      const previous = batch.value;
      const latest = previous && previous.resourceVersion > result.resourceVersion ? previous : result;
      batch.value = latest;
      syncOpenBatch(undefined, latest === result ? previous : result);
      batchError.value = '';
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) return;
      if (batchId.value === id && request === batchRequest) batchError.value = channelError(error);
    } finally {
      if (request === batchRequest) {
        batchLoading.value = false;
        inFlightBatchId = null;
        if (batchController === controller) batchController = null;
        if (refreshAfterBatch && !controller.signal.aborted) void loadBatch({ background: true });
      }
    }
  }

  function move(direction: -1 | 1) {
    if (loading.value || pendingFilter.value) return;
    let targetCursors: Array<null | string>;
    if (direction === -1 && page.value > 1) targetCursors = cursors.value.slice(0, -1);
    else if (direction === 1 && nextCursor.value) targetCursors = [...cursors.value, nextCursor.value];
    else return;
    cancelPresence();
    listScope += 1;
    clearSseRefreshTimer();
    void load({ targetCursors });
  }

  function showBatch(id: null | string) {
    if (!activeIdentity.value || disposed) return;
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

  // 删帖和互动快照可独立于整批状态变化。按任务版本、指标采集时间分别合并，
  // 由调用方保留列表专属的命中标记、页内目标数与批次版本。
  function mergeTask<T extends PublishRow>(row: T, other?: PublishRow): T {
    if (!other || other.taskId !== row.taskId) return row;
    const latest = other.resourceVersion > row.resourceVersion ? other : row;
    const otherTime = other.metricsSummary?.asOf ?? '';
    const rowTime = row.metricsSummary?.asOf ?? '';
    const preferOther = otherTime > rowTime || (otherTime === rowTime && other.metricsSummary && row.metricsSummary
      && (metricsRead.get(other.metricsSummary) ?? 0) > (metricsRead.get(row.metricsSummary) ?? 0));
    const metrics = preferOther ? other.metricsSummary : row.metricsSummary ?? other.metricsSummary;
    if (latest === row && metrics === row.metricsSummary) return row;
    return { ...row, ...latest, metricsSummary: metrics };
  }

  function syncOpenBatch(updated?: PublishTask, alternate?: null | PublishBatch) {
    const current = batch.value;
    if (!current) return;
    const byId = new Map(rows.value.filter(row => row.batchId === current.batchId).map(row => [row.taskId, row]));
    if (updated?.batchId === current.batchId && !byId.has(updated.taskId)) byId.set(updated.taskId, updated);
    let status = current.status;
    let resourceVersion = current.resourceVersion;
    for (const row of byId.values()) {
      if (row.batchStatus && row.batchVersion !== undefined && row.batchVersion > resourceVersion) {
        status = row.batchStatus;
        resourceVersion = row.batchVersion;
      }
    }
    const summary = { ...current.summary };
    const tasks = current.tasks.map(item => {
      const other = alternate?.tasks.find(row => row.taskId === item.taskId);
      const latest = mergeTask(mergeTask(item, other), byId.get(item.taskId));
      if (latest.status !== item.status) {
        summary[item.status] -= 1;
        summary[latest.status] += 1;
      }
      return latest;
    });
    batch.value = { ...current, tasks, summary, status, resourceVersion };
    rows.value = rows.value.map(row => {
      if (row.batchId !== current.batchId) return row;
      const merged = mergeTask(row, tasks.find(item => item.taskId === row.taskId));
      return withBatchStatus({
        ...merged, batchTaskCount: row.batchTaskCount, matchesFilter: row.matchesFilter,
      }, status, resourceVersion);
    });
  }

  function updateRow(task: PublishTask) {
    rows.value = rows.value.map((row) => {
      if (row.batchId !== task.batchId) return row;
      const updated = row.taskId === task.taskId && task.resourceVersion >= row.resourceVersion
        ? { ...mergeTask(task, row), batchTaskCount: row.batchTaskCount, matchesFilter: row.matchesFilter, batchStatus: row.batchStatus, batchVersion: row.batchVersion }
        : row;
      return withBatchStatus(updated, task.batchStatus, task.batchVersion);
    });
    syncOpenBatch(task);
  }

  function scheduleSseListRefresh() {
    if (!activeIdentity.value || disposed || sseRefreshTimer !== null) return;
    const scope = listScope;
    sseRefreshTimer = setTimeout(() => {
      sseRefreshTimer = null;
      if (scope !== listScope || pendingFilter.value) return;
      if (loading.value) refreshAfterList = true;
      else void load({ background: true });
    }, 350);
  }

  async function fetchTaskWithVersionCatchup(taskId: string, initialVersion: number, previousRow?: PublishTask) {
    const origin = session;
    const pending = { dirty: false, version: initialVersion };
    inFlightTasks.set(taskId, pending);
    try {
      let remainingRetries = 2;
      while (remainingRetries > 0) {
        remainingRetries -= 1;
        pending.dirty = false;
        const read = ++readSequence;
        const task = await channelsApi.task(taskId);
        if (inFlightTasks.get(taskId) !== pending || origin !== session || disposed || task.taskId !== taskId) return;
        rememberMetrics(task, read);
        updateRow(task);
        if (task.batchId === batchId.value) void loadBatch({ background: true });
        if (
          previousRow
          && (previousRow.status !== task.status || previousRow.deleteState !== task.deleteState || previousRow.deletedAt !== task.deletedAt)
        ) {
          scheduleSseListRefresh();
        }
        if (task.resourceVersion >= pending.version && !pending.dirty) return;
      }
      scheduleSseListRefresh();
    } catch {
      if (origin !== session || inFlightTasks.get(taskId) !== pending) return;
      scheduleSseListRefresh();
      if (batch.value?.tasks.some(item => item.taskId === taskId)) void loadBatch({ background: true });
    } finally {
      if (inFlightTasks.get(taskId) === pending) inFlightTasks.delete(taskId);
    }
  }

  async function change(event: ChannelChange) {
    if (!activeIdentity.value || disposed) return;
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
      const pending = inFlightTasks.get(event.resourceId);
      if (pending) {
        if (event.version === pending.version && visibleRow?.status === 'succeeded') pending.dirty = true;
        pending.version = Math.max(event.version, pending.version);
        return;
      }
      await fetchTaskWithVersionCatchup(event.resourceId, event.version, visibleRow);
    }
  }

  async function runAction(taskId: string, action: () => Promise<PublishTask>, refreshList = false) {
    if (!activeIdentity.value || disposed || actingOn.value) return null;
    const origin = session;
    const originBatch = batchId.value;
    actingOn.value = taskId;
    detailError.value = '';
    try {
      const read = ++readSequence;
      const updated = await action();
      if (origin !== session || disposed) return null;
      if (updated.taskId !== taskId) throw new Error('Task response mismatch');
      rememberMetrics(updated, read);
      updateRow(updated);
      return updated;
    } catch (error) {
      if (origin === session && originBatch === batchId.value) detailError.value = channelError(error);
      return null;
    } finally {
      if (origin === session && !disposed) {
        // Even a failed operation may have changed server state. Do not interrupt a page change.
        if (refreshList && !loading.value && !pendingFilter.value) await load();
        else scheduleSseListRefresh();
        if (origin === session && originBatch && originBatch === batchId.value) await loadBatch({ background: true });
        if (origin === session) actingOn.value = null;
      }
    }
  }

  function reconcile(taskId: string) {
    return runAction(taskId, () => channelsApi.reconcile(taskId));
  }

  function withdraw(taskId: string) {
    return runAction(taskId, () => channelsApi.withdraw(taskId));
  }

  function deletePost(taskId: string) {
    return runAction(taskId, () => channelsApi.deletePost(taskId), true);
  }

  function setManualDeleted(taskId: string, deleted: false) {
    return runAction(taskId, () => channelsApi.setManualDeleted(taskId, deleted), true);
  }

  function stopBatchReads() {
    batchController?.abort();
    batchController = null;
    inFlightBatchId = null;
    refreshAfterBatch = false;
    batchRequest += 1;
    batchLoading.value = false;
  }

  function resetBatch() {
    stopBatchReads();
    batch.value = null;
    batchError.value = '';
    detailError.value = '';
  }

  // A temporary login check pauses reads without discarding the page, filters or open task.
  watch(activeIdentity, (active) => {
    if (active || !identity.value) return;
    stopListReads();
    stopBatchReads();
    inFlightTasks.clear();
  }, { flush: 'sync' });

  watch(identity, () => {
    session += 1;
    resetList();
    resetBatch();
    actingOn.value = null;
    inFlightTasks.clear();
  }, { flush: 'sync' });

  watch(batchId, (nextId) => {
    resetBatch();
    if (nextId) void loadBatch();
  }, { immediate: true });

  onUnmounted(() => {
    disposed = true;
    clearPendingFilterTimer();
    clearSseRefreshTimer();
    listScope += 1;
    refreshAfterList = false;
    cancelPresence();
    listController?.abort();
    batchController?.abort();
    inFlightTasks.clear();
  });

  return {
    accountFilter,
    activeIdentity,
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
    identity,
    listError,
    load,
    loadBatch,
    loading,
    move,
    nextCursor,
    page,
    pendingFilter,
    providerFilter,
    publishQueue,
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
