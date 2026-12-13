import type { ChannelChange } from '#/composables/use-channel-refresh';
import type { PublishBatch, PublishTask } from '#/api/channels';

import { computed, ref, shallowRef, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';

import { channelError, channelsApi } from '#/api/channels';

const publicId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function usePublishHistory() {
  const router = useRouter();
  const route = useRoute();
  const cursors = ref<Array<null | string>>([null]);
  const nextCursor = ref<null | string>(null);
  const rows = shallowRef<PublishTask[]>([]);
  const batch = shallowRef<PublishBatch | null>(null);
  const loading = ref(false);
  const listError = ref('');
  const detailError = ref('');
  const actingOn = ref<null | string>(null);
  const batchId = computed(() => {
    const input = route.query.batchId;
    return typeof input === 'string' && publicId.test(input) ? input.toLowerCase() : null;
  });
  const page = computed(() => cursors.value.length);
  let listRequest = 0;
  let batchRequest = 0;

  async function load() {
    const request = ++listRequest;
    loading.value = true;
    try {
      const result = await channelsApi.history(cursors.value.at(-1) ?? null);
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
    rows.value = rows.value.map((row) => row.taskId === task.taskId && task.resourceVersion >= row.resourceVersion ? task : row);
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

  async function reconcile(taskId: string) {
    if (actingOn.value) return;
    actingOn.value = taskId;
    detailError.value = '';
    try {
      updateRow(await channelsApi.reconcile(taskId));
    } catch (error) {
      detailError.value = channelError(error);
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
    actingOn, batch, batchId, change, detailError, listError, load, loadBatch, loading,
    move, nextCursor, page, reconcile, rows, showBatch,
  };
}
