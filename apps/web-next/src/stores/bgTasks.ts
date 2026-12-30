import { defineStore } from 'pinia';
import { computed, ref } from 'vue';

export type BgTaskKind = 'long-request' | 'upload';
export type BgTaskStatus = 'running' | 'succeeded' | 'failed' | 'aborted';

export interface BgTaskItem {
  id: string;
  kind: BgTaskKind;
  title: string;
  stageLabel: string;
  startedAt: number;
  progress: number | null;
  status: BgTaskStatus;
  resultRoute?: string;
  errorMessage?: string;
}

/**
 * 240s 长请求与 600s 大画册上传后台任务胶囊 Store。
 * 注意：取消仅调用 AbortController.abort() 断开前端监听，不保证终止已在服务端启动的推理/挖掘算力。
 */
export const useBgTasksStore = defineStore('bgTasks', () => {
  const tasks = ref<BgTaskItem[]>([]);
  const controllers = new Map<string, AbortController>();

  const activeTasks = computed(() => tasks.value.filter((t) => t.status === 'running'));
  const hasActiveUpload = computed(() =>
    tasks.value.some((t) => t.kind === 'upload' && t.status === 'running'),
  );

  function registerTask(
    item: Omit<BgTaskItem, 'startedAt' | 'status'>,
    controller?: AbortController,
  ) {
    const next: BgTaskItem = {
      ...item,
      startedAt: Date.now(),
      status: 'running',
    };
    tasks.value = [next, ...tasks.value.filter((t) => t.id !== item.id)];
    if (controller) controllers.set(item.id, controller);
  }

  function updateTask(id: string, patch: Partial<BgTaskItem>) {
    tasks.value = tasks.value.map((t) => (t.id === id ? { ...t, ...patch } : t));
    if (patch.status && patch.status !== 'running') {
      controllers.delete(id);
    }
  }

  function abortTask(id: string) {
    const ctrl = controllers.get(id);
    if (ctrl) {
      ctrl.abort();
      controllers.delete(id);
    }
    updateTask(id, { status: 'aborted' });
  }

  function dismissTask(id: string) {
    controllers.delete(id);
    tasks.value = tasks.value.filter((t) => t.id !== id);
  }

  /** 登出 / 401 失效 / 换号时中止全部在途后台长任务并清空胶囊，防止旧会话任务泄露至新账号。 */
  function abortAllAndClear(): void {
    for (const ctrl of controllers.values()) {
      try {
        ctrl.abort();
      } catch {
        // 忽略已中止控制器异常
      }
    }
    controllers.clear();
    tasks.value = [];
  }

  return {
    tasks,
    activeTasks,
    hasActiveUpload,
    registerTask,
    updateTask,
    abortTask,
    dismissTask,
    abortAllAndClear,
  };
});
