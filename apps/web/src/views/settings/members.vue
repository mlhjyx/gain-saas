<script lang="ts" setup>
import { onMounted, ref } from 'vue';

import { Alert, Button, Skeleton } from 'ant-design-vue';

import { feedback } from '#/feedback';
import { $t } from '#/locales';

import EmptyState from '#/components/gainos/empty-state.vue';
import SettingsShell from '#/components/gainos/settings-shell.vue';

import { failureText, gainosApi, type MembersResponse } from '#/api/gainos';
import { useWorkspaceAccess } from '#/composables/use-workspace-access';

defineOptions({ name: 'SettingsMembers' });

const { ensureLoaded, isAdmin, loaded: accessLoaded } = useWorkspaceAccess();

const loading = ref(true);
const error = ref<string | null>(null);
const data = ref<MembersResponse>({ members: [], invitations: [] });

async function load(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    await Promise.all([
      ensureLoaded(),
      gainosApi.members().then(result => { data.value = result ?? { members: [], invitations: [] }; }),
    ]);
  } catch (err) {
    error.value = failureText(err).title;
  } finally {
    loading.value = false;
  }
}

async function changeRole(id: string, role: 'admin' | 'member'): Promise<void> {
  if (!isAdmin.value) return;
  try {
    await gainosApi.changeRole(id, role);
    await load();
  } catch (err) {
    error.value = failureText(err).title;
  }
}

function remove(id: string): void {
  if (!isAdmin.value) return;
  feedback.confirm({
    cancelText: $t('gainos.common.cancel'),
    content: $t('gainos.members.confirmRemove'),
    okText: $t('gainos.members.remove'),
    okType: 'danger',
    onOk: async () => {
      try {
        await gainosApi.removeMember(id);
        await load();
      } catch (err) {
        error.value = failureText(err).title;
      }
    },
  });
}

onMounted(() => {
  void load();
});
</script>

<template>
  <SettingsShell :subtitle="$t('gainos.members.subtitle')" :title="$t('gainos.members.title')">
    <Alert
      v-if="accessLoaded && !isAdmin"
      :message="$t('gainosB3.members.readonlyHint')"
      data-gs="members-readonly-hint"
      show-icon
      type="info"
    />

    <div v-if="loading" class="mb__state" role="status">
      <Skeleton active :title="false" :paragraph="{ rows: 4 }" />
      <span class="mb__state-sr">{{ $t('gainos.common.loading') }}</span>
    </div>
    <Alert
      v-else-if="error"
      :message="error"
      show-icon
      type="warning"
    >
      <template #action>
        <Button size="small" @click="load">{{ $t('gainos.common.retry') }}</Button>
      </template>
    </Alert>

    <template v-else>
      <section class="mb__card">
        <h2>{{ $t('gainos.members.membersHeading') }}</h2>
        <EmptyState
          v-if="data.members.length === 0"
          :title="$t('gainos.members.emptyTitle')"
        >
          <template #actions>
            <Button @click="$router.push('/workspace')">{{ $t('gainos.menu.groupWorkspace') }}</Button>
          </template>
        </EmptyState>
        <ul v-else class="mb__list">
          <li v-for="m in data.members" :key="m.id" class="mb__row">
            <div class="mb__who">
              <strong>{{ m.email }}</strong>
              <small>{{ m.role === 'admin' ? $t('gainos.members.roleAdmin') : $t('gainos.members.roleMember') }} · {{ $t('gainos.members.joinedAt', { date: m.joinedAt.slice(0, 10) }) }}</small>
            </div>
            <div v-if="isAdmin" class="mb__acts">
              <Button
                size="small"
                :type="m.role === 'member' ? 'primary' : 'default'"
                @click="m.role === 'admin' && changeRole(m.id, 'member')"
              >{{ $t('gainos.members.roleMember') }}</Button>
              <Button
                size="small"
                :type="m.role === 'admin' ? 'primary' : 'default'"
                @click="m.role === 'member' && changeRole(m.id, 'admin')"
              >{{ $t('gainos.members.roleAdmin') }}</Button>
              <Button danger size="small" @click="remove(m.id)">{{ $t('gainos.members.remove') }}</Button>
            </div>
          </li>
        </ul>
      </section>
    </template>
  </SettingsShell>
</template>

<style scoped>
.mb__state { background: var(--gs-surface); border: 1px dashed var(--gs-border-dashed); border-radius: 14px; padding: 40px; text-align: center; display: grid; gap: 10px; place-items: center; }
.mb__card { background: var(--gs-surface); border: 1px solid var(--gs-border); border-radius: 16px; padding: 20px 22px; }
.mb__card h2 { margin: 0 0 14px; font-size: 15.5px; font-weight: 700; color: var(--gs-fg); }
.mb__list { list-style: none; margin: 0; padding: 0; display: grid; }
.mb__row { display: flex; justify-content: space-between; align-items: center; gap: 16px; padding: 13px 0; border-bottom: 1px solid var(--gs-divider); }
.mb__row:last-child { border-bottom: 0; }
.mb__who { display: grid; gap: 3px; min-width: 0; }
.mb__who strong { font-size: 14px; color: var(--gs-fg); font-weight: 600; overflow: hidden; text-overflow: ellipsis; }
.mb__who small { font-size: 12.5px; color: var(--gs-fg-subtle); }
.mb__acts { display: flex; gap: 8px; flex: none; }
.mb__state-sr {
  position: absolute;
  width: 1px; height: 1px;
  margin: -1px; padding: 0; border: 0;
  clip: rect(0 0 0 0); clip-path: inset(50%);
  overflow: hidden; white-space: nowrap;
}
</style>
