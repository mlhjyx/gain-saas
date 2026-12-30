import { defineStore } from 'pinia';
import { ref } from 'vue';

export type RealtimeHealth = 'idle' | 'connected' | 'reconnecting' | 'degraded' | 'maintenance';
export type RealtimeAudience = 'workbench' | 'channels';

/**
 * 单轨 SSE（BroadcastChannel + navigator.locks）连接健康度投影 Store。
 * 真实连接管理与选主由 src/realtime/** 负责，本 Store 仅承载 UI 展示状态。
 */
export const useRealtimeStore = defineStore('realtime', () => {
  const health = ref<RealtimeHealth>('idle');
  const isLeader = ref(false);
  const activeAudiences = ref<RealtimeAudience[]>([]);
  const lastEventAt = ref<number | null>(null);
  const reconnectAttempt = ref(0);

  function setHealth(next: RealtimeHealth) {
    health.value = next;
  }

  function setLeader(leader: boolean) {
    isLeader.value = leader;
  }

  function setActiveAudiences(audiences: RealtimeAudience[]) {
    activeAudiences.value = [...audiences];
  }

  function markEvent(ts = Date.now()) {
    lastEventAt.value = ts;
    reconnectAttempt.value = 0;
  }

  function setReconnectAttempt(attempt: number) {
    reconnectAttempt.value = attempt;
  }

  function reset() {
    health.value = 'idle';
    isLeader.value = false;
    activeAudiences.value = [];
    reconnectAttempt.value = 0;
  }

  return {
    health,
    isLeader,
    activeAudiences,
    lastEventAt,
    reconnectAttempt,
    setHealth,
    setLeader,
    setActiveAudiences,
    markEvent,
    setReconnectAttempt,
    reset,
  };
});
