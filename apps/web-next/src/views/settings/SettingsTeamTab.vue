<script setup lang="ts">
import { errorFormatter } from '@/utils/api-error';
import { formatDateTime as displayTime } from '@/utils/format';
import { mayCreateEmployee, selfMembership } from '@/domains/settings/directory';
import { useWriteIntent } from '@/composables/useWriteIntent';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import {
  Building2,
  Lock,
  PauseCircle,
  PlayCircle,
  RefreshCw,
  Send,
  ShieldAlert,
  UserCog,
  UserPlus,
  XCircle,
} from '@lucide/vue';
import { computed, reactive, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { EmployeeDirectoryItem } from '@/api/domains/restricted';
import {
  assignTeamEmployee,
  canModifyMember,
  cancelTeamEmployee,
  changeTeamMemberRole,
  createTeamEmployee,
  listTeamEmployees,
  listTeamMembers,
  pauseTeamEmployee,
  renameWorkspace,
  resendTeamEmployeeActivation,
  resumeTeamEmployee,
  type MemberGuardTarget,
  type MemberModifyGuardResult,
  type TeamMemberItem,
} from '@/api/domains/settings';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import { GainosOpticalIcon } from '@/assets/brand';
import {
  toast,
  UiBadge,
  UiButton,
  UiDialog,
  UiInput,
  UiSelect,
  type SelectOption,
} from '@/components/ui';
import { useSessionStore } from '@/stores/session';

const write = useWriteIntent();
const { t, te } = useI18n();
const queryClient = useQueryClient();
const sessionStore = useSessionStore();

const isAdmin = computed(() => sessionStore.isAdmin);
const currentUserId = computed(() => sessionStore.snapshot?.userId);

const formatError = errorFormatter(() => t('common.unknownError'));

const formatDateTime = (raw: unknown) => displayTime(raw, t('settings.team.neverLoggedIn'));

function guardReasonText(res: MemberModifyGuardResult): string {
  if (res.allowed || !res.reason) return '';
  const key = `settings.team.guards.${res.reason}`;
  return te(key) ? t(key) : res.reason;
}

// ── 1. 工作空间更名 ──

const workspaceNameInput = ref(sessionStore.workspaceName ?? '');
watch(
  () => sessionStore.workspaceName,
  (val) => {
    if (typeof val === 'string' && val && !workspaceNameInput.value) {
      workspaceNameInput.value = val;
    }
  },
  { immediate: true },
);

const renameMutation = useMutation({
  mutationFn: async () => {
    const wsId = sessionStore.workspaceId;
    const trimmed = workspaceNameInput.value.trim();
    if (!wsId || !trimmed) {
      throw new Error(t('settings.team.workspaceNameRequired'));
    }
    return renameWorkspace(wsId, trimmed);
  },
  onSuccess: (res) => {
    workspaceNameInput.value = res.name;
    sessionStore.patchWorkspaceContext({ workspaceName: res.name });
    void queryClient.invalidateQueries({ queryKey: queryKeys.workspace.context() });
    toast.success(t('settings.team.workspaceRenamed'));
  },
  onError: (err) => {
    toast.error(t('settings.common.actionFailed', { reason: formatError(err) }));
  },
});

// ── 2. 员工目录 & 成员列表查询（仅 Admin 启用） ──

const employeesQuery = useQuery({
  queryKey: queryKeys.settings.employees(),
  queryFn: ({ signal }) => listTeamEmployees(signal),
  enabled: isAdmin,
  staleTime: 20_000,
});

const membersQuery = useQuery({
  queryKey: queryKeys.settings.members(),
  queryFn: ({ signal }) => listTeamMembers(signal),
  enabled: isAdmin,
  staleTime: 20_000,
});

const employeeList = computed<EmployeeDirectoryItem[]>(
  () => employeesQuery.data.value?.employees ?? [],
);
const memberList = computed<TeamMemberItem[]>(() => membersQuery.data.value?.members ?? []);
const canChangeRoles = computed(() => membersQuery.data.value?.canChangeRoles === true);
const notificationAvailable = computed(
  () => employeesQuery.data.value?.notificationAvailable === true,
);
const seats = computed(() => employeesQuery.data.value?.seats ?? null);

const canAdd = computed(() => mayCreateEmployee(employeesQuery.data.value));
const positionOptions = computed<SelectOption[]>(() => {
  const allowed = employeesQuery.data.value?.positions ?? [];
  return allowed.map((pos) => {
    const key = `settings.team.positions.${pos.toLowerCase()}`;
    return {
      value: pos,
      label: te(key) ? t(key) : pos,
    };
  });
});

// ── 3. 唯一管理员防自锁保护计算（员工目录 + 成员列表双线调用 canModifyMember） ──

const employeeGuardPool = computed<MemberGuardTarget[]>(() =>
  employeeList.value.map((emp) => ({
    id: emp.id,
    position: emp.position,
    status: emp.status,
    isOwner: emp.position.toLowerCase() === 'owner',
  })),
);

const currentEmployeeActorId = computed(() => {
  return selfMembership(employeeList.value, currentUserId.value);
});

function getEmployeePauseGuard(emp: EmployeeDirectoryItem): MemberModifyGuardResult {
  return canModifyMember(
    {
      id: emp.id,
      position: emp.position,
      status: emp.status,
      isOwner: emp.position.toLowerCase() === 'owner',
    },
    employeeGuardPool.value,
    'pause',
    currentEmployeeActorId.value,
  );
}

function getEmployeeDemoteGuard(emp: EmployeeDirectoryItem): MemberModifyGuardResult {
  return canModifyMember(
    {
      id: emp.id,
      position: emp.position,
      status: emp.status,
      isOwner: emp.position.toLowerCase() === 'owner',
    },
    employeeGuardPool.value,
    'demote',
    currentEmployeeActorId.value,
  );
}

const memberGuardPool = computed<MemberGuardTarget[]>(() =>
  memberList.value.map((m) => ({
    id: m.id,
    role: m.role,
    status: 'active',
  })),
);

const currentMemberActorId = computed(() => {
  return selfMembership(memberList.value, currentUserId.value);
});

function getMemberDemoteGuard(member: TeamMemberItem): MemberModifyGuardResult {
  return canModifyMember(
    { id: member.id, role: member.role, status: 'active' },
    memberGuardPool.value,
    'demote',
    currentMemberActorId.value,
  );
}

function positionLabel(pos: string): string {
  const key = `settings.team.positions.${pos.toLowerCase()}`;
  return te(key) ? t(key) : pos;
}

function statusBadgeTone(status: string): 'success' | 'warning' | 'danger' | 'neutral' {
  const key = status.toLowerCase();
  if (key === 'active') return 'success';
  if (key === 'pending') return 'warning';
  if (key === 'paused' || key === 'disabled') return 'danger';
  return 'neutral';
}

function statusLabel(status: string): string {
  const key = `settings.team.statuses.${status.toLowerCase()}`;
  return te(key) ? t(key) : status;
}

async function refreshAll() {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.settings.employees() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.settings.members() }),
  ]);
}

function handleEmployeeMutationError(err: unknown) {
  if (err instanceof ApiError && (err.status === 409 || err.code === 'EMPLOYEE_CHANGED')) {
    void queryClient.invalidateQueries({ queryKey: queryKeys.settings.employees() });
    toast.warning(t('settings.team.conflictReloadToast'));
    return;
  }
  toast.error(t('settings.common.actionFailed', { reason: formatError(err) }));
}

// ── 4. 新增员工弹窗 ──

const addDialogOpen = ref(false);
const addForm = reactive({
  name: '',
  email: '',
  position: 'sales' as 'sales' | 'supervisor' | 'admin',
});

function openAddDialog() {
  addForm.name = '';
  addForm.email = '';
  const first = employeesQuery.data.value?.positions[0];
  if (!canAdd.value || !first) return;
  addForm.position = first;
  addDialogOpen.value = true;
}

const createEmployeeMutation = useMutation({
  mutationFn: () => {
    if (!canAdd.value || !employeesQuery.data.value?.positions.includes(addForm.position)) throw new Error(t('common.unknownError'));
    return write(`employee:create:${addForm.email.trim().toLowerCase()}`, {
      name: addForm.name.trim(), email: addForm.email.trim(), position: addForm.position,
    }, (body, requestId) => createTeamEmployee({ ...body, requestId }));
  },
  onSuccess: () => {
    addDialogOpen.value = false;
    toast.success(t('settings.team.addSuccess'));
    void refreshAll();
  },
  onError: handleEmployeeMutationError,
});

// ── 5. 重发激活 / 撤销待激活 / 暂停 / 恢复 / 岗位调整 ──

const resendMutation = useMutation({
  mutationFn: (id: string) => {
    if (!notificationAvailable.value || !employeeList.value.some(emp => emp.id === id && emp.canResend)) {
      throw new Error(t('settings.team.conflictReloadToast'));
    }
    return write(`employee:resend:${id}`, id, resendTeamEmployeeActivation);
  },
  onSuccess: () => {
    toast.success(t('settings.team.resendSuccess'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.settings.employees() });
  },
  onError: handleEmployeeMutationError,
});

const cancelTarget = ref<EmployeeDirectoryItem | null>(null);
const cancelDialogOpen = ref(false);
function openCancelDialog(emp: EmployeeDirectoryItem) {
  cancelTarget.value = emp;
  cancelDialogOpen.value = true;
}
const cancelMutation = useMutation({
  mutationFn: () => {
    if (!cancelTarget.value || !employeeList.value.some(row => row.id === cancelTarget.value?.id && row.canCancel)) throw new Error(t('settings.team.conflictReloadToast'));
    return write(`employee:cancel:${cancelTarget.value.id}`, cancelTarget.value.id, cancelTeamEmployee);
  },
  onSuccess: () => {
    cancelDialogOpen.value = false;
    cancelTarget.value = null;
    toast.success(t('settings.team.cancelSuccess'));
    void refreshAll();
  },
  onError: handleEmployeeMutationError,
});

const statusActionMode = ref<'pause' | 'resume'>('pause');
const statusActionTarget = ref<EmployeeDirectoryItem | null>(null);
const statusActionReason = ref('');
const statusActionDialogOpen = ref(false);

function openStatusActionDialog(emp: EmployeeDirectoryItem, mode: 'pause' | 'resume') {
  if (mode === 'pause' && !getEmployeePauseGuard(emp).allowed) return;
  statusActionMode.value = mode;
  statusActionTarget.value = emp;
  statusActionReason.value = '';
  statusActionDialogOpen.value = true;
}

const statusActionMutation = useMutation({
  mutationFn: () => {
    const target = statusActionTarget.value;
    const reason = statusActionReason.value.trim();
    if (!target) throw new Error('missing target');
    const current = employeeList.value.find(row => row.id === target.id);
    if (!(statusActionMode.value === 'pause' ? current?.canPause : current?.canResume)) throw new Error(t('settings.team.conflictReloadToast'));
    if (!reason) throw new Error(t('settings.common.reasonRequired'));
    const payload = {
      reason,
      statusVersion: target.statusVersion,
    };
    const change = statusActionMode.value === 'pause' ? pauseTeamEmployee : resumeTeamEmployee;
    return write(`employee:${statusActionMode.value}:${target.id}`, payload,
      (body, requestId) => change(target.id, { ...body, requestId }));
  },
  onSuccess: () => {
    statusActionDialogOpen.value = false;
    toast.success(
      statusActionMode.value === 'pause'
        ? t('settings.team.pauseSuccess')
        : t('settings.team.resumeSuccess'),
    );
    void refreshAll();
  },
  onError: handleEmployeeMutationError,
});

const assignDialogOpen = ref(false);
const assignTarget = ref<EmployeeDirectoryItem | null>(null);
const assignForm = reactive({
  name: '',
  position: 'sales' as 'sales' | 'supervisor' | 'admin',
  reason: '',
});

const assignDemoteGuard = computed<MemberModifyGuardResult>(() => {
  if (!assignTarget.value) return { allowed: true };
  if (assignForm.position === 'admin') return { allowed: true };
  return getEmployeeDemoteGuard(assignTarget.value);
});

function openAssignDialog(emp: EmployeeDirectoryItem) {
  assignTarget.value = emp;
  assignForm.name = emp.name ?? '';
  const pos = emp.position.toLowerCase();
  const positions = employeesQuery.data.value?.positions ?? [];
  const first = positions[0];
  if (!emp.canAssign || !first) return;
  assignForm.position = positions.find(value => value === pos) ?? first;
  assignForm.reason = '';
  assignDialogOpen.value = true;
}

const assignMutation = useMutation({
  mutationFn: () => {
    const target = assignTarget.value;
    if (!target) throw new Error('missing target');
    if (!employeeList.value.some(row => row.id === target.id && row.canAssign) || !employeesQuery.data.value?.positions.includes(assignForm.position)) throw new Error(t('common.unknownError'));
    if (!assignDemoteGuard.value.allowed) {
      throw new Error(guardReasonText(assignDemoteGuard.value));
    }
    const reason = assignForm.reason.trim();
    if (!reason) throw new Error(t('settings.common.reasonRequired'));
    return write(`employee:assign:${target.id}`, {
      name: assignForm.name.trim() || target.email,
      position: assignForm.position,
      reason,
      statusVersion: target.statusVersion,
    }, (body, requestId) => assignTeamEmployee(target.id, { ...body, requestId }));
  },
  onSuccess: () => {
    assignDialogOpen.value = false;
    toast.success(t('settings.team.assignSuccess'));
    void refreshAll();
  },
  onError: handleEmployeeMutationError,
});

// ── 6. 成员角色切换（仅 canChangeRoles=true） ──

const demoteTarget = ref<TeamMemberItem | null>(null);
const demoteDialogOpen = ref(false);

const changeRoleMutation = useMutation({
  mutationFn: ({ id, role }: { id: string; role: 'admin' | 'member' }) =>
    changeTeamMemberRole(id, role),
  onSuccess: () => {
    demoteDialogOpen.value = false;
    demoteTarget.value = null;
    toast.success(t('settings.team.roleChangedSuccess'));
    void refreshAll();
  },
  onError: (err) => {
    toast.error(t('settings.common.actionFailed', { reason: formatError(err) }));
  },
});

function handleRoleToggle(member: TeamMemberItem) {
  const isMemberAdmin = member.role.toLowerCase() === 'admin';
  if (isMemberAdmin) {
    const guard = getMemberDemoteGuard(member);
    if (!guard.allowed) {
      toast.warning(guardReasonText(guard));
      return;
    }
    demoteTarget.value = member;
    demoteDialogOpen.value = true;
    return;
  }
  changeRoleMutation.mutate({ id: member.id, role: 'admin' });
}
</script>

<template>
  <div class="space-y-6" data-gs="settings-team-tab">
    <!-- 工作空间更名 + 席位配额双栏卡 -->
    <div class="grid grid-cols-1 gap-5 lg:grid-cols-12">
      <section class="gs-card space-y-4 p-5 lg:col-span-7" data-gs="settings-workspace-rename">
        <div class="flex items-start gap-3">
          <div class="inline-flex size-9 shrink-0 items-center justify-center rounded-md border border-brand-border bg-brand-tint text-brand-ink">
            <Building2 :size="18" />
          </div>
          <div class="space-y-1">
            <h2 class="font-display text-base font-semibold text-ink-primary">
              {{ t('settings.team.workspaceCardTitle') }}
            </h2>
            <p class="text-xs leading-relaxed text-ink-secondary">
              {{ t('settings.team.workspaceCardDesc') }}
            </p>
          </div>
        </div>

        <form class="flex flex-col gap-3 sm:flex-row sm:items-end" @submit.prevent="renameMutation.mutate()">
          <div class="flex-1 space-y-1.5">
            <label for="ws-name-input" class="text-xs font-medium text-ink-secondary">
              {{ t('settings.team.workspaceNameLabel') }}
            </label>
            <UiInput
              id="ws-name-input"
              v-model="workspaceNameInput"
              :placeholder="t('settings.team.workspaceNamePlaceholder')"
              maxlength="120"
            />
          </div>
          <UiButton
            type="submit"
            variant="primary"
            size="md"
            :loading="renameMutation.isPending.value"
            :disabled="!workspaceNameInput.trim() || !sessionStore.workspaceId"
            data-gs="settings-workspace-rename-submit"
          >
            {{ t('settings.team.workspaceRenameBtn') }}
          </UiButton>
        </form>
      </section>

      <section class="gs-warm-tray flex flex-col justify-between gap-4 p-5 lg:col-span-5" data-gs="settings-seat-quota">
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-2">
            <GainosOpticalIcon name="contacts" :size="18" />
            <h2 class="font-display text-sm font-semibold text-ink-primary">
              {{ t('settings.team.seatsTitle') }}
            </h2>
          </div>
          <UiButton variant="ghost" size="xs" :loading="employeesQuery.isFetching.value" @click="refreshAll">
            <RefreshCw :size="13" />
            {{ t('settings.common.refresh') }}
          </UiButton>
        </div>

        <div class="grid grid-cols-3 gap-3">
          <div class="rounded-md border border-border-subtle bg-surface p-3">
            <p class="text-[11px] text-ink-muted">{{ t('settings.team.seatsUsed') }}</p>
            <p class="gs-tabular mt-1 font-display text-lg font-semibold text-ink-primary">
              {{ seats ? seats.used : '—' }}
              <span v-if="seats?.limit !== null && seats" class="text-xs font-normal text-ink-muted">
                / {{ seats.limit }}
              </span>
            </p>
          </div>
          <div class="rounded-md border border-border-subtle bg-surface p-3">
            <p class="text-[11px] text-ink-muted">{{ t('settings.team.seatsReserved') }}</p>
            <p class="gs-tabular mt-1 font-display text-lg font-semibold text-brass-ink">
              {{ seats ? seats.reserved : '—' }}
            </p>
          </div>
          <div class="rounded-md border border-border-subtle bg-surface p-3">
            <p class="text-[11px] text-ink-muted">{{ t('settings.team.seatsAvailable') }}</p>
            <p class="gs-tabular mt-1 font-display text-lg font-semibold text-pine-ink">
              {{ seats ? (seats.available === null ? t('common.seatUnknown') : seats.available) : '—' }}
            </p>
          </div>
        </div>
      </section>
    </div>

    <!-- 企业员工目录 -->
    <section class="gs-card overflow-hidden" data-gs="settings-employees-section">
      <div class="flex flex-col gap-3 border-b border-border-subtle px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
        <div class="space-y-1">
          <h2 class="font-display text-base font-semibold text-ink-primary">
            {{ t('settings.team.employeesTitle') }}
          </h2>
          <p class="text-xs text-ink-secondary">
            {{ t('settings.team.employeesDesc') }}
          </p>
        </div>
        <UiButton variant="primary" size="sm" v-if="canAdd" data-gs="settings-add-employee-btn" @click="openAddDialog">
          <UserPlus :size="15" />
          {{ t('settings.team.addEmployeeBtn') }}
        </UiButton>
      </div>

      <div
        v-if="!notificationAvailable"
        class="mx-5 mt-4 flex items-center gap-2 rounded-md border border-brass-border bg-brass-bg px-3.5 py-2.5 text-xs text-brass-ink"
        data-gs="settings-notification-unavailable"
      >
        <ShieldAlert :size="15" class="shrink-0" />
        <span>{{ t('settings.team.notificationUnavailableHint') }}</span>
      </div>

      <div v-if="employeesQuery.isPending.value" class="p-8 text-center text-sm text-ink-muted">
        {{ t('settings.common.loading') }}
      </div>
      <div
        v-else-if="employeesQuery.isError.value"
        class="m-5 flex items-center justify-between gap-3 rounded-md border border-cinnabar-border bg-cinnabar-bg px-4 py-3 text-xs text-cinnabar-ink"
      >
        <span>{{ formatError(employeesQuery.error.value) }}</span>
        <UiButton variant="outline" size="xs" @click="employeesQuery.refetch()">
          {{ t('settings.common.refresh') }}
        </UiButton>
      </div>
      <div v-else-if="employeeList.length === 0" class="p-10 text-center">
        <div class="mx-auto inline-flex size-12 items-center justify-center rounded-xl border border-brand-border bg-brand-tint">
          <GainosOpticalIcon name="contacts" :size="24" />
        </div>
        <h3 class="mt-3 font-display text-sm font-semibold text-ink-primary">
          {{ t('settings.team.noEmployeesTitle') }}
        </h3>
        <p class="mx-auto mt-1 max-w-md text-xs text-ink-secondary">
          {{ t('settings.team.noEmployeesDesc') }}
        </p>
        <UiButton class="mt-4" variant="primary" size="sm" @click="openAddDialog">
          <UserPlus :size="14" />
          {{ t('settings.team.addEmployeeBtn') }}
        </UiButton>
      </div>
      <div v-else class="overflow-x-auto">
        <table class="w-full min-w-[780px] border-collapse text-left text-sm">
          <thead>
            <tr class="border-b border-border-subtle bg-shell/70 text-xs font-medium text-ink-muted">
              <th class="px-5 py-3">{{ t('settings.team.colName') }}</th>
              <th class="px-4 py-3">{{ t('settings.team.colPosition') }}</th>
              <th class="px-4 py-3">{{ t('settings.team.colStatus') }}</th>
              <th class="px-4 py-3">{{ t('settings.team.colLastLogin') }}</th>
              <th class="px-5 py-3 text-right">{{ t('settings.team.colActions') }}</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-border-subtle">
            <tr
              v-for="emp in employeeList"
              :key="emp.id"
              class="transition-colors hover:bg-surface-hover/50"
              data-gs="settings-employee-row"
            >
              <td class="px-5 py-3.5">
                <p class="font-medium text-ink-primary">
                  {{ emp.name || t('settings.team.unnamedEmployee') }}
                </p>
                <p class="text-xs text-ink-muted">{{ emp.email }}</p>
              </td>
              <td class="px-4 py-3.5">
                <UiBadge :tone="emp.position.toLowerCase() === 'admin' || emp.position.toLowerCase() === 'owner' ? 'info' : 'neutral'">
                  {{ positionLabel(emp.position) }}
                </UiBadge>
              </td>
              <td class="px-4 py-3.5">
                <UiBadge :tone="statusBadgeTone(emp.status)" dot>
                  {{ statusLabel(emp.status) }}
                </UiBadge>
              </td>
              <td class="gs-tabular px-4 py-3.5 text-xs text-ink-secondary">
                {{ formatDateTime(emp.lastLoginAt) }}
              </td>
              <td class="px-5 py-3.5">
                <div class="flex flex-col items-end gap-1.5">
                  <div class="flex flex-wrap justify-end gap-1.5">
                    <UiButton
                      v-if="emp.canResend"
                      variant="outline"
                      size="xs"
                      :disabled="!notificationAvailable"
                      :loading="resendMutation.isPending.value"
                      @click="resendMutation.mutate(emp.id)"
                    >
                      <Send :size="12" />
                      {{ t('settings.team.actions.resend') }}
                    </UiButton>
                    <UiButton
                      v-if="emp.canCancel"
                      variant="outline"
                      size="xs"
                      @click="openCancelDialog(emp)"
                    >
                      <XCircle :size="12" />
                      {{ t('settings.team.actions.cancel') }}
                    </UiButton>
                    <UiButton
                      v-if="emp.canAssign && positionOptions.length"
                      variant="outline"
                      size="xs"
                      @click="openAssignDialog(emp)"
                    >
                      <UserCog :size="12" />
                      {{ t('settings.team.actions.assign') }}
                    </UiButton>
                    <UiButton
                      v-if="emp.canPause"
                      variant="outline"
                      size="xs"
                      :disabled="!getEmployeePauseGuard(emp).allowed"
                      :title="guardReasonText(getEmployeePauseGuard(emp))"
                      data-gs="settings-employee-pause-btn"
                      @click="openStatusActionDialog(emp, 'pause')"
                    >
                      <PauseCircle :size="12" />
                      {{ t('settings.team.actions.pause') }}
                    </UiButton>
                    <UiButton
                      v-if="emp.canResume"
                      variant="emerald"
                      size="xs"
                      @click="openStatusActionDialog(emp, 'resume')"
                    >
                      <PlayCircle :size="12" />
                      {{ t('settings.team.actions.resume') }}
                    </UiButton>
                  </div>
                  <p
                    v-if="!getEmployeePauseGuard(emp).allowed"
                    class="inline-flex items-center gap-1 text-[11px] text-brass-ink"
                    data-gs="settings-employee-guard-hint"
                  >
                    <Lock :size="11" />
                    {{ guardReasonText(getEmployeePauseGuard(emp)) }}
                  </p>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- 成员角色表（防自锁保护） -->
    <section class="gs-card overflow-hidden" data-gs="settings-members-section">
      <div class="flex flex-col gap-2 border-b border-border-subtle px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
        <div class="space-y-1">
          <h2 class="font-display text-base font-semibold text-ink-primary">
            {{ t('settings.team.membersTitle') }}
          </h2>
          <p class="text-xs text-ink-secondary">
            {{ t('settings.team.membersDesc') }}
          </p>
        </div>
        <UiBadge v-if="!canChangeRoles" tone="neutral">
          {{ t('settings.team.roleSwitchDisabledHint') }}
        </UiBadge>
      </div>

      <div v-if="membersQuery.isPending.value" class="p-8 text-center text-sm text-ink-muted">
        {{ t('settings.common.loading') }}
      </div>
      <div
        v-else-if="membersQuery.isError.value"
        class="m-5 flex items-center justify-between gap-3 rounded-md border border-cinnabar-border bg-cinnabar-bg px-4 py-3 text-xs text-cinnabar-ink"
      >
        <span>{{ formatError(membersQuery.error.value) }}</span>
        <UiButton variant="outline" size="xs" @click="membersQuery.refetch()">
          {{ t('settings.common.refresh') }}
        </UiButton>
      </div>
      <div v-else-if="memberList.length === 0" class="p-8 text-center">
        <h3 class="text-sm font-semibold text-ink-primary">{{ t('settings.team.noMembersTitle') }}</h3>
        <p class="mt-1 text-xs text-ink-secondary">{{ t('settings.team.noMembersDesc') }}</p>
      </div>
      <div v-else class="gs-clean-list px-5 py-2">
        <div
          v-for="member in memberList"
          :key="member.id"
          class="flex flex-col gap-3 py-3.5 sm:flex-row sm:items-center sm:justify-between"
          data-gs="settings-member-row"
        >
          <div class="min-w-0 space-y-0.5">
            <div class="flex flex-wrap items-center gap-2">
              <p class="truncate text-sm font-medium text-ink-primary">{{ member.email }}</p>
              <UiBadge :tone="member.role.toLowerCase() === 'admin' ? 'info' : 'neutral'">
                {{ positionLabel(member.role) }}
              </UiBadge>
            </div>
            <p class="text-xs text-ink-muted">
              {{ t('settings.team.joinedAtLabel', { time: formatDateTime(member.joinedAt) }) }}
            </p>
          </div>

          <div class="flex flex-col items-start gap-1 sm:items-end">
            <UiButton
              v-if="canChangeRoles"
              :variant="member.role.toLowerCase() === 'admin' ? 'outline' : 'secondary'"
              size="xs"
              :disabled="member.role.toLowerCase() === 'admin' && !getMemberDemoteGuard(member).allowed"
              :loading="changeRoleMutation.isPending.value"
              data-gs="settings-member-role-btn"
              @click="handleRoleToggle(member)"
            >
              {{
                member.role.toLowerCase() === 'admin'
                  ? t('settings.team.actions.demoteMember')
                  : t('settings.team.actions.promoteAdmin')
              }}
            </UiButton>
            <p
              v-if="member.role.toLowerCase() === 'admin' && !getMemberDemoteGuard(member).allowed"
              class="inline-flex items-center gap-1 text-[11px] text-brass-ink"
              data-gs="settings-member-guard-hint"
            >
              <Lock :size="11" />
              {{ guardReasonText(getMemberDemoteGuard(member)) }}
            </p>
          </div>
        </div>
      </div>
    </section>

    <!-- 新增员工弹窗 -->
    <UiDialog
      v-model:open="addDialogOpen"
      :title="t('settings.team.addDialogTitle')"
      :description="t('settings.team.addDialogDesc')"
    >
      <form id="add-employee-form" class="space-y-4" @submit.prevent="createEmployeeMutation.mutate()">
        <div class="space-y-1.5">
          <label class="text-xs font-medium text-ink-secondary">{{ t('settings.team.fieldName') }}</label>
          <UiInput v-model="addForm.name" :placeholder="t('settings.team.fieldNamePlaceholder')" required />
        </div>
        <div class="space-y-1.5">
          <label class="text-xs font-medium text-ink-secondary">{{ t('settings.team.fieldEmail') }}</label>
          <UiInput
            v-model="addForm.email"
            type="email"
            :placeholder="t('settings.team.fieldEmailPlaceholder')"
            required
          />
        </div>
        <div class="space-y-1.5">
          <label class="text-xs font-medium text-ink-secondary">{{ t('settings.team.fieldPosition') }}</label>
          <UiSelect v-model="addForm.position" :options="positionOptions" class="w-full" />
        </div>
      </form>
      <template #footer>
        <UiButton variant="outline" size="sm" @click="addDialogOpen = false">
          {{ t('settings.common.cancel') }}
        </UiButton>
        <UiButton
          type="submit"
          form="add-employee-form"
          variant="primary"
          size="sm"
          :loading="createEmployeeMutation.isPending.value"
          :disabled="!canAdd || !addForm.name.trim() || !addForm.email.trim()"
        >
          {{ t('settings.common.create') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 撤销待激活确认弹窗 -->
    <UiDialog
      v-model:open="cancelDialogOpen"
      :title="t('settings.team.cancelDialogTitle')"
      :description="t('settings.team.cancelDialogDesc', { target: cancelTarget?.email ?? '' })"
    >
      <template #footer>
        <UiButton variant="outline" size="sm" @click="cancelDialogOpen = false">
          {{ t('settings.common.cancel') }}
        </UiButton>
        <UiButton
          variant="danger"
          size="sm"
          :loading="cancelMutation.isPending.value"
          @click="cancelMutation.mutate()"
        >
          {{ t('settings.common.confirm') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 暂停 / 恢复账号弹窗 -->
    <UiDialog
      v-model:open="statusActionDialogOpen"
      :title="statusActionMode === 'pause' ? t('settings.team.pauseDialogTitle') : t('settings.team.resumeDialogTitle')"
      :description="
        statusActionMode === 'pause'
          ? t('settings.team.pauseDialogDesc', { target: statusActionTarget?.email ?? '' })
          : t('settings.team.resumeDialogDesc', { target: statusActionTarget?.email ?? '' })
      "
    >
      <div class="space-y-2">
        <label class="text-xs font-medium text-ink-secondary">{{ t('settings.common.reasonLabel') }}</label>
        <UiInput
          v-model="statusActionReason"
          :placeholder="t('settings.common.reasonPlaceholder')"
          required
        />
      </div>
      <template #footer>
        <UiButton variant="outline" size="sm" @click="statusActionDialogOpen = false">
          {{ t('settings.common.cancel') }}
        </UiButton>
        <UiButton
          :variant="statusActionMode === 'pause' ? 'danger' : 'emerald'"
          size="sm"
          :loading="statusActionMutation.isPending.value"
          :disabled="!statusActionReason.trim()"
          @click="statusActionMutation.mutate()"
        >
          {{ t('settings.common.confirm') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 岗位调整弹窗 -->
    <UiDialog
      v-model:open="assignDialogOpen"
      :title="t('settings.team.assignDialogTitle')"
      :description="t('settings.team.assignDialogDesc', { target: assignTarget?.email ?? '' })"
    >
      <div class="space-y-4">
        <div class="space-y-1.5">
          <label class="text-xs font-medium text-ink-secondary">{{ t('settings.team.fieldName') }}</label>
          <UiInput v-model="assignForm.name" :placeholder="t('settings.team.fieldNamePlaceholder')" />
        </div>
        <div class="space-y-1.5">
          <label class="text-xs font-medium text-ink-secondary">{{ t('settings.team.fieldPosition') }}</label>
          <UiSelect v-model="assignForm.position" :options="positionOptions" class="w-full" />
        </div>
        <div
          v-if="!assignDemoteGuard.allowed"
          class="flex items-start gap-2 rounded-md border border-brass-border bg-brass-bg px-3 py-2 text-xs text-brass-ink"
        >
          <Lock :size="14" class="mt-0.5 shrink-0" />
          <span>{{ guardReasonText(assignDemoteGuard) }}</span>
        </div>
        <div class="space-y-1.5">
          <label class="text-xs font-medium text-ink-secondary">{{ t('settings.common.reasonLabel') }}</label>
          <UiInput v-model="assignForm.reason" :placeholder="t('settings.common.reasonPlaceholder')" />
        </div>
      </div>
      <template #footer>
        <UiButton variant="outline" size="sm" @click="assignDialogOpen = false">
          {{ t('settings.common.cancel') }}
        </UiButton>
        <UiButton
          variant="primary"
          size="sm"
          :loading="assignMutation.isPending.value"
          :disabled="!assignForm.reason.trim() || !assignDemoteGuard.allowed"
          @click="assignMutation.mutate()"
        >
          {{ t('settings.common.save') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 降级成员确认弹窗 -->
    <UiDialog
      v-model:open="demoteDialogOpen"
      :title="t('settings.team.demoteConfirmTitle')"
      :description="t('settings.team.demoteConfirmDesc', { email: demoteTarget?.email ?? '' })"
    >
      <template #footer>
        <UiButton variant="outline" size="sm" @click="demoteDialogOpen = false">
          {{ t('settings.common.cancel') }}
        </UiButton>
        <UiButton
          variant="danger"
          size="sm"
          :loading="changeRoleMutation.isPending.value"
          @click="demoteTarget && changeRoleMutation.mutate({ id: demoteTarget.id, role: 'member' })"
        >
          {{ t('settings.common.confirm') }}
        </UiButton>
      </template>
    </UiDialog>
  </div>
</template>
