<script lang="ts" setup>
import { computed, onMounted, ref } from 'vue';

import { formatDateTime } from '@gain-saas/shared';
import { Input } from 'ant-design-vue';

import GsModal from '#/components/gainos/ui/gs-modal.vue';
import { preferences } from '@vben/preferences';

import { opsErrorText } from '#/api/ops-error';
import { $t } from '#/locales';

defineOptions({ name: 'OpsAgentsPanel' });

export interface OpsAgentRow {
  id: string;
  agentKey: string;
  name: string;
  rolePromptVersion: string;
  skillKeys: unknown;
  modelPolicy: unknown;
  memoryScope: string;
  loopPolicy: unknown;
  status: 'ACTIVE' | 'DISABLED' | string;
  statusReason: string | null;
  statusUpdatedAt: string | null;
  statusUpdatedBy: string | null;
  updatedAt: string;
}

const emit = defineEmits<{
  (e: 'notice', message: string): void;
  (e: 'error', message: string): void;
}>();

const loading = ref(false);
const errorText = ref('');
const agents = ref<OpsAgentRow[]>([]);
const searchQuery = ref('');
const statusFilter = ref<'ALL' | 'ACTIVE' | 'DISABLED'>('ALL');
const toggling = ref(false);

const confirmTarget = ref<{
  agent: OpsAgentRow;
  nextStatus: 'ACTIVE' | 'DISABLED';
} | null>(null);
const changeReason = ref('');

const modalOpen = computed({
  get: () => confirmTarget.value !== null,
  set: (value: boolean) => {
    if (!value && !toggling.value) {
      confirmTarget.value = null;
      changeReason.value = '';
    }
  },
});

const filteredAgents = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  return agents.value.filter((agent) => {
    if (statusFilter.value !== 'ALL' && agent.status !== statusFilter.value) return false;
    if (!q) return true;
    return (
      agent.agentKey.toLowerCase().includes(q) ||
      agent.name.toLowerCase().includes(q) ||
      String(agent.rolePromptVersion ?? '').toLowerCase().includes(q)
    );
  });
});

function extractSkillList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

function summarizePolicy(modelPolicy: unknown, loopPolicy: unknown): string[] {
  const parts: string[] = [];
  if (modelPolicy && typeof modelPolicy === 'object' && !Array.isArray(modelPolicy)) {
    const mp = modelPolicy as Record<string, unknown>;
    const primary = mp.primary ?? mp.model ?? mp.defaultModel ?? mp.alias;
    const fallback = mp.fallback ?? mp.fallbackModel;
    if (typeof primary === 'string' && primary.trim()) {
      parts.push($t('opsWave3.agents.primaryModel', { model: primary.trim() }));
    }
    if (typeof fallback === 'string' && fallback.trim()) {
      parts.push($t('opsWave3.agents.fallbackModel', { model: fallback.trim() }));
    }
  }
  if (loopPolicy && typeof loopPolicy === 'object' && !Array.isArray(loopPolicy)) {
    const lp = loopPolicy as Record<string, unknown>;
    const maxTurns = lp.maxTurns ?? lp.maxSteps ?? lp.maxIterations;
    if (typeof maxTurns === 'number' && Number.isFinite(maxTurns)) {
      parts.push($t('opsWave3.agents.maxTurns', { count: maxTurns }));
    }
  }
  return parts.length > 0 ? parts : [$t('opsWave3.agents.defaultPolicy')];
}

function memoryScopeLabel(scope: string): string {
  const normalized = String(scope ?? '').toLowerCase();
  if (normalized.includes('workspace') || normalized.includes('tenant')) {
    return $t('opsWave3.agents.memoryWorkspace');
  }
  if (normalized.includes('platform') || normalized.includes('global')) {
    return $t('opsWave3.agents.memoryPlatform');
  }
  if (normalized.includes('ephemeral') || normalized.includes('session') || normalized.includes('none')) {
    return $t('opsWave3.agents.memoryEphemeral');
  }
  return scope || $t('opsWave3.common.none');
}

async function api<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers({ 'content-type': 'application/json', 'Accept-Language': preferences.app.locale });
  new Headers(init.headers).forEach((value, name) => headers.set(name, value));
  const response = await fetch(path, { credentials: 'include', ...init, headers });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(opsErrorText(body, response.status));
  }
  return body as T;
}

async function loadAgents(): Promise<void> {
  loading.value = true;
  errorText.value = '';
  try {
    const res = await api<{ agents: OpsAgentRow[] }>('/api/ops/ops-agents');
    agents.value = Array.isArray(res.agents) ? res.agents : [];
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    errorText.value = msg;
    emit('error', msg);
  } finally {
    loading.value = false;
  }
}

function openToggleModal(agent: OpsAgentRow): void {
  confirmTarget.value = {
    agent,
    nextStatus: agent.status === 'ACTIVE' ? 'DISABLED' : 'ACTIVE',
  };
  changeReason.value = '';
}

async function submitToggle(): Promise<void> {
  if (!confirmTarget.value || toggling.value) return;
  const { agent, nextStatus } = confirmTarget.value;
  toggling.value = true;
  try {
    const trimmedReason = changeReason.value.trim();
    await api(`/api/ops/ops-agents/${encodeURIComponent(agent.agentKey)}/status`, {
      method: 'PATCH',
      body: JSON.stringify({
        status: nextStatus,
        ...(trimmedReason ? { reason: trimmedReason } : {}),
      }),
    });
    const statusLabel =
      nextStatus === 'ACTIVE' ? $t('opsWave3.agents.active') : $t('opsWave3.agents.disabled');
    emit(
      'notice',
      $t('opsWave3.agents.updatedNotice', { name: agent.name || agent.agentKey, status: statusLabel }),
    );
    confirmTarget.value = null;
    changeReason.value = '';
    await loadAgents();
  } catch (err) {
    emit('error', err instanceof Error ? err.message : String(err));
  } finally {
    toggling.value = false;
  }
}

onMounted(() => {
  void loadAgents();
});
</script>

<template>
  <!-- terms-lint-disable-file: 平台运营台智能体注册表与启停控制面板，仅面向授权平台运营 -->
  <div class="ops__stack" data-gs="ops-agents-panel">
    <article class="ops__card ops__card--wide">
      <div class="ops__toolbar">
        <div>
          <h3>{{ $t('opsWave3.agents.title') }}</h3>
          <p class="ops__muted">{{ $t('opsWave3.agents.subtitle') }}</p>
        </div>
        <div class="ops__row-actions">
          <input
            v-model="searchQuery"
            type="search"
            :placeholder="$t('opsWave3.agents.searchPlaceholder')"
            data-gs="ops-agents-search"
          />
          <select v-model="statusFilter" :aria-label="$t('opsWave3.common.status')" data-gs="ops-agents-filter">
            <option value="ALL">{{ $t('opsWave3.agents.filterAll') }}</option>
            <option value="ACTIVE">{{ $t('opsWave3.agents.filterActive') }}</option>
            <option value="DISABLED">{{ $t('opsWave3.agents.filterDisabled') }}</option>
          </select>
          <button type="button" class="ops__btn" :disabled="loading" @click="loadAgents">
            {{ loading ? $t('opsWave3.common.loading') : $t('opsWave3.common.refresh') }}
          </button>
        </div>
      </div>

      <p v-if="errorText" class="ops__error" role="alert" data-gs="ops-agents-error">
        {{ errorText }}
        <button type="button" class="ops__btn" @click="loadAgents">{{ $t('opsWave3.common.retry') }}</button>
      </p>

      <p v-else-if="loading && agents.length === 0" class="ops__muted" data-gs="ops-agents-loading">
        {{ $t('opsWave3.common.loading') }}
      </p>

      <div v-else-if="filteredAgents.length === 0" class="ops-empty" data-gs="ops-agents-empty">
        <strong>{{ $t('opsWave3.agents.emptyTitle') }}</strong>
        <p class="ops__muted">{{ $t('opsWave3.agents.emptyHint') }}</p>
        <button type="button" class="ops__btn" @click="loadAgents">{{ $t('opsWave3.common.emptyAction') }}</button>
      </div>

      <div v-else class="ops__table-wrap">
        <table class="ops__table" data-gs="ops-agents-table">
          <thead>
            <tr>
              <th>{{ $t('opsWave3.agents.colAgent') }}</th>
              <th>{{ $t('opsWave3.agents.colPrompt') }}</th>
              <th>{{ $t('opsWave3.agents.colSkills') }}</th>
              <th>{{ $t('opsWave3.agents.colPolicy') }}</th>
              <th>{{ $t('opsWave3.agents.colMemory') }}</th>
              <th>{{ $t('opsWave3.agents.colStatus') }}</th>
              <th>{{ $t('opsWave3.common.updatedAt') }}</th>
              <th>{{ $t('opsWave3.common.actions') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="agent in filteredAgents" :key="agent.agentKey" :data-gs="`ops-agent-row-${agent.agentKey}`">
              <td>
                <strong>{{ agent.name || agent.agentKey }}</strong>
                <div class="ops__muted">{{ agent.agentKey }}</div>
              </td>
              <td>{{ agent.rolePromptVersion || $t('opsWave3.common.none') }}</td>
              <td>
                <div v-if="extractSkillList(agent.skillKeys).length > 0" class="ops-chip-list">
                  <span
                    v-for="skill in extractSkillList(agent.skillKeys).slice(0, 4)"
                    :key="skill"
                    class="ops__pill"
                  >
                    {{ skill }}
                  </span>
                  <span
                    v-if="extractSkillList(agent.skillKeys).length > 4"
                    class="ops__muted"
                  >
                    {{ $t('opsWave3.agents.moreSkills', { count: extractSkillList(agent.skillKeys).length - 4 }) }}
                  </span>
                </div>
                <span v-else class="ops__muted">{{ $t('opsWave3.agents.noSkills') }}</span>
              </td>
              <td>
                <div class="ops-policy-list">
                  <span
                    v-for="(line, idx) in summarizePolicy(agent.modelPolicy, agent.loopPolicy)"
                    :key="idx"
                    class="ops-policy-item"
                  >
                    {{ line }}
                  </span>
                </div>
              </td>
              <td>{{ memoryScopeLabel(agent.memoryScope) }}</td>
              <td>
                <span
                  class="ops__badge"
                  :class="agent.status === 'ACTIVE' ? 'is-ok' : 'is-warn'"
                >
                  {{ agent.status === 'ACTIVE' ? $t('opsWave3.agents.active') : $t('opsWave3.agents.disabled') }}
                </span>
                <div v-if="agent.statusReason" class="ops__muted ops-reason-note">
                  {{ agent.statusReason }}
                </div>
              </td>
              <td>{{ formatDateTime(agent.statusUpdatedAt || agent.updatedAt) || $t('opsWave3.common.none') }}</td>
              <td>
                <button
                  type="button"
                  class="ops__btn"
                  :class="agent.status === 'ACTIVE' ? 'ops__btn--danger' : 'ops__btn--primary'"
                  :data-gs="`ops-agent-toggle-${agent.agentKey}`"
                  :disabled="toggling"
                  @click="openToggleModal(agent)"
                >
                  {{ agent.status === 'ACTIVE' ? $t('opsWave3.agents.disableBtn') : $t('opsWave3.agents.enableBtn') }}
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </article>

    <GsModal
      v-model:open="modalOpen"
      :cancel-text="$t('opsWave3.common.cancel')"
      :confirm-loading="toggling"
      :danger="confirmTarget?.nextStatus === 'DISABLED'"
      :ok-text="confirmTarget?.nextStatus === 'DISABLED' ? $t('opsWave3.agents.disableBtn') : $t('opsWave3.agents.enableBtn')"
      :subtitle="confirmTarget?.nextStatus === 'DISABLED' ? $t('opsWave3.agents.modalDisableSubtitle') : $t('opsWave3.agents.modalEnableSubtitle')"
      :title="confirmTarget?.nextStatus === 'DISABLED' ? $t('opsWave3.agents.modalDisableTitle') : $t('opsWave3.agents.modalEnableTitle')"
      size="sm"
      @ok="submitToggle"
    >
      <div class="ops__stack" data-gs="ops-agent-toggle-modal">
        <p v-if="confirmTarget" class="ops__muted">
          <strong>{{ confirmTarget.agent.name || confirmTarget.agent.agentKey }}</strong>
          ({{ confirmTarget.agent.agentKey }})
        </p>
        <label class="ops__field">
          <span>{{ $t('opsWave3.agents.reasonLabel') }}</span>
          <Input.TextArea
            v-model:value="changeReason"
            :maxlength="500"
            :placeholder="$t('opsWave3.agents.reasonPlaceholder')"
            :rows="3"
            data-gs="ops-agent-reason-input"
          />
        </label>
      </div>
    </GsModal>
  </div>
</template>

<style scoped>
.ops-empty {
  display: grid;
  justify-items: start;
  gap: 8px;
  padding: 20px 16px;
  border: 1px dashed var(--gs-border-strong);
  border-radius: 12px;
  background: var(--gs-surface-2);
}
.ops-chip-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
.ops-policy-list {
  display: grid;
  gap: 4px;
}
.ops-policy-item {
  font-size: 12px;
  color: var(--gs-fg-2);
}
.ops-reason-note {
  margin-top: 4px;
  max-width: 240px;
  word-break: break-word;
}
</style>
