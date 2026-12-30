<script setup lang="ts">
import { useMediaQuery } from '@vueuse/core';
import { RouterLink } from 'vue-router';
import { ROUTES } from '@/router/navigation';
import { fetchPurchaseHandovers } from '@/api/domains/notifications';
import SeatMeter from '../account/SeatMeter.vue';
import SettingsReadError from './SettingsReadError.vue';
import { avatarUrl } from '@/views/account/avatarUrl';
import { EntityAvatar, GainosOpticalIcon } from '@/assets/brand';
import { errorFormatter } from '@/utils/api-error';
import { formatDateTime as displayTime } from '@/utils/format';
import { canResendNotice, currentAdminMembership, employeeStatus, mayCreateEmployee } from '@/domains/settings/directory';
import { useWriteIntent } from '@/composables/useWriteIntent';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import {
  ArrowLeft,
  ArrowLeftRight,
  Building2,
  ChevronDown,
  ChevronRight,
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
import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from 'vue';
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
import { isUnknownOutcomeError } from '@/utils/id';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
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

const generation = sessionStore.sessionGeneration;
const isAdmin = computed(() => sessionStore.isAdmin && generation === sessionStore.sessionGeneration);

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
    if (!isAdmin.value || !wsId || !trimmed) {
      throw new Error(t('settings.team.workspaceNameRequired'));
    }
    return renameWorkspace(wsId, trimmed);
  },
  onSuccess: (res) => {
    if (!isAdmin.value || res.id !== sessionStore.workspaceId) return;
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

const handoversQuery = useQuery({
  queryKey: queryKeys.handovers.list(),
  queryFn: ({ signal }) => fetchPurchaseHandovers(undefined, signal),
  enabled: isAdmin,
  gcTime: 0,
  staleTime: 0,
});
const handoverCount = computed(() => {
  const queue = handoversQuery.data.value;
  if (!isAdmin.value || !handoversQuery.isSuccess.value || queue?.enabled !== true ||
      queue.admin !== true || !queue.items?.length || !Number.isSafeInteger(queue.total)) return 0;
  return Math.max(0, queue.total);
});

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
const canChangeRoles = computed(() =>
  membersQuery.isSuccess.value && membersQuery.data.value?.canChangeRoles === true,
);
const notificationAvailable = computed(
  () => employeesQuery.data.value?.notificationAvailable === true,
);
const seats = computed(() => employeesQuery.isSuccess.value ? employeesQuery.data.value?.seats : null);
const enrollmentEnabled = computed(() => employeesQuery.isSuccess.value &&
  !employeesQuery.data.value?.statusOnly && !!employeesQuery.data.value?.positions?.length);

const canAdd = computed(() => isAdmin.value && employeesQuery.isSuccess.value &&
  mayCreateEmployee(employeesQuery.data.value));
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
    status: employeeStatus(emp),
    isOwner: emp.position.toLowerCase() === 'owner',
  })),
);

const currentMembershipId = computed(() => {
  if (!isAdmin.value || !membersQuery.isSuccess.value || !employeesQuery.isSuccess.value) return;
  const id = currentAdminMembership(queryClient, sessionStore.snapshot?.email, memberList.value);
  if (!id || !memberList.value.some(row => row.id === id && row.role === 'admin')) return;
  const row = employeeList.value.find(emp => emp.id === id);
  return employeeStatus(row) === 'active' ? id : undefined;
});

function getEmployeePauseGuard(emp: EmployeeDirectoryItem): MemberModifyGuardResult {
  return canModifyMember(
    {
      id: emp.id,
      position: emp.position,
      status: employeeStatus(emp),
      isOwner: emp.position.toLowerCase() === 'owner',
    },
    employeeGuardPool.value,
    'pause',
    currentMembershipId.value,
  );
}

function getEmployeeDemoteGuard(emp: EmployeeDirectoryItem): MemberModifyGuardResult {
  return canModifyMember(
    {
      id: emp.id,
      position: emp.position,
      status: employeeStatus(emp),
      isOwner: emp.position.toLowerCase() === 'owner',
    },
    employeeGuardPool.value,
    'demote',
    currentMembershipId.value,
  );
}

const employeesById = computed(() => new Map(employeeList.value.map(row => [row.id, row])));
const memberGuardPool = computed(() => memberList.value.map(member => {
  const employee = employeesById.value.get(member.id);
  return {
    ...member,
    status: employeesQuery.isError.value ? 'unknown' : employeeStatus(employee),
    isOwner: employee?.position?.toLowerCase() === 'owner',
  };
}));

function getRoleGuard(member: TeamMemberItem): MemberModifyGuardResult {
  const current = memberGuardPool.value.find(row => row.id === member.id);
  if (!isAdmin.value || !canChangeRoles.value || membersQuery.isError.value ||
      !current || current.status !== 'active' || current.role !== member.role ||
      current.email !== member.email || !['admin', 'member'].includes(current.role)) {
    return { allowed: false, reason: 'STATUS_UNAVAILABLE' };
  }
  return canModifyMember(current, memberGuardPool.value,
    current.role === 'admin' ? 'demote' : 'promote',
    currentMembershipId.value);
}

function positionLabel(pos: string): string {
  const key = `settings.team.positions.${pos.toLowerCase()}`;
  return te(key) ? t(key) : t('settings.team.positionUnknown');
}

function statusBadgeTone(status: string): 'success' | 'warning' | 'danger' | 'neutral' {
  if (status === 'active') return 'success';
  if (status === 'pending' || status === 'pending_activation') return 'warning';
  if (status === 'paused' || status === 'disabled') return 'danger';
  return 'neutral';
}

function statusLabel(status: string): string {
  const key = `settings.team.statuses.${status}`;
  return te(key) ? t(key) : t('settings.team.statuses.unknown');
}

// The directory includes paused and invited people. /members only returns active
// memberships. Join by membership ID, never by the directory's masked address.
type TeamRow = { id: string; employee?: EmployeeDirectoryItem; member?: TeamMemberItem };
const people = computed(() => {
  const rows = new Map<string, TeamRow>();
  if (employeesQuery.isSuccess.value) {
    for (const employee of employeeList.value) rows.set(employee.id, { id: employee.id, employee });
  }
  if (membersQuery.isSuccess.value) {
    for (const member of memberList.value) rows.set(member.id, { ...rows.get(member.id), id: member.id, member });
  }
  return Array.from(rows.values(), ({ id, employee, member }) => ({
    id, employee, member,
    name: employee?.name?.trim() || '',
    // An active member's address is available to the administrator. Directory
    // masks alone can make two colleagues with the same name look identical.
    email: member?.email?.trim() || employee?.email || '',
    position: employee?.position || member?.role || '',
    status: employeeStatus(employee),
  }));
});
const wide = useMediaQuery('(min-width: 64rem)');
const selectedId = ref('');
const selected = computed(() => people.value.find(row => row.id === selectedId.value) ??
  (wide.value ? people.value[0] : undefined));
const employee = computed(() => selected.value?.employee);
const member = computed(() => selected.value?.member);
const pauseGuard = computed(() => employee.value ? getEmployeePauseGuard(employee.value) : undefined);
const roleGuard = computed(() => member.value ? getRoleGuard(member.value) : undefined);
const detailPanel = ref<HTMLElement | null>(null);

async function selectPerson(id: string) {
  const previous = selectedId.value;
  selectedId.value = id;
  if (wide.value) return;
  await nextTick();
  if (id) detailPanel.value?.focus();
  else document.getElementById(`team-person-${previous}`)?.focus();
}

async function refreshAll() {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.settings.employees() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.settings.members() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.handovers.all }),
    queryClient.invalidateQueries({ queryKey: queryKeys.today.all }),
  ]);
}

function handleEmployeeMutationError(err: unknown) {
  if (err instanceof ApiError && (err.status === 409 || err.code === 'EMPLOYEE_CHANGED')) {
    void refreshAll();
    toast.warning(t('settings.team.conflictReloadToast'));
    return;
  }
  toast.error(t('settings.common.actionFailed', { reason: formatError(err) }));
}

// ── 4. 新增员工弹窗 ──

const addDialogOpen = ref(false);
const inviteReview = ref<{ name: string; email: string; position: 'sales' | 'supervisor' | 'admin'; notify: boolean } | null>(null);
const addForm = reactive({
  name: '',
  email: '',
  position: 'sales' as 'sales' | 'supervisor' | 'admin',
});

function openAddDialog() {
  inviteReview.value = null;
  addForm.name = '';
  addForm.email = '';
  const first = employeesQuery.data.value?.positions[0];
  if (!canAdd.value || !first) return;
  addForm.position = first;
  addDialogOpen.value = true;
}

const canReviewInvite = computed(() => canAdd.value && !employeesQuery.isFetching.value &&
  !!addForm.name.trim() && !!addForm.email.trim() && employeesQuery.data.value?.positions.includes(addForm.position));
const canConfirmInvite = computed(() => addDialogOpen.value && !!inviteReview.value &&
  canReviewInvite.value && inviteReview.value.notify === notificationAvailable.value &&
  inviteReview.value.position === addForm.position && inviteReview.value.name === addForm.name.trim() &&
  inviteReview.value.email === addForm.email.trim());

function reviewInvite() {
  if (!canReviewInvite.value || inviteReview.value) return;
  inviteReview.value = {
    name: addForm.name.trim(), email: addForm.email.trim(),
    position: addForm.position, notify: notificationAvailable.value,
  };
}

function notificationLabel(status?: string) {
  return status && ['sent', 'pending', 'failed', 'unavailable'].includes(status)
    ? t(`restricted.employees.notices.${status}`)
    : t('restricted.employees.notices.unknown');
}

function showNotification(status: string, created = false) {
  const notice = notificationLabel(status);
  const message = created ? [t('settings.team.addSuccess'), notice].join(' · ') : notice;
  if (status === 'sent') toast.success(message);
  else toast.warning(message);
}

function noticeWriteError(err: unknown) {
  if (!isAdmin.value) return;
  if (isUnknownOutcomeError(err)) {
    toast.warning(t('settings.team.noticeUnconfirmed'));
    void refreshAll();
  } else handleEmployeeMutationError(err);
}

const createEmployeeMutation = useMutation({
  retry: false,
  mutationFn: () => {
    if (!canConfirmInvite.value || !inviteReview.value) throw new Error(t('settings.team.conflictReloadToast'));
    const { name, email, position } = inviteReview.value;
    return write(`employee:create:${email.toLowerCase()}`, { name, email, position },
      (body, requestId) => createTeamEmployee({ ...body, requestId }));
  },
  onSuccess: receipt => {
    if (!isAdmin.value) return;
    addDialogOpen.value = false;
    selectedId.value = receipt.id;
    showNotification(receipt.notification, true);
    return refreshAll();
  },
  onError: noticeWriteError,
});

// ── 5. 重发激活 / 撤销待激活 / 暂停 / 恢复 / 岗位调整 ──

const resendTarget = ref<EmployeeDirectoryItem | null>(null);
const resendOpen = ref(false);
onBeforeUnmount(() => { resendOpen.value = false; });
const canConfirmResend = computed(() => isAdmin.value && resendOpen.value && !!resendTarget.value &&
  employeesQuery.isSuccess.value && !employeesQuery.isFetching.value &&
  canResendNotice(employeesQuery.data.value, resendTarget.value));

function confirmResend(emp: EmployeeDirectoryItem) {
  if (!isAdmin.value || resendMutation.isPending.value || !canResendNotice(employeesQuery.data.value, emp)) return;
  resendTarget.value = { ...emp };
  resendOpen.value = true;
}

const resendMutation = useMutation({
  retry: false,
  mutationFn: async () => {
    const target = resendTarget.value;
    if (!target || !canConfirmResend.value) return;
    // Refresh before issuing an external notice. A cancelled dialog or a changed row ends this attempt.
    const latest = await employeesQuery.refetch();
    if (!isAdmin.value || !resendOpen.value || resendTarget.value !== target) return;
    if (!latest.isSuccess || latest.isPaused || !canResendNotice(latest.data, target)) {
      resendOpen.value = false;
      toast.warning(!latest.isSuccess || latest.isPaused ? t('settings.common.loadFailed') : t('settings.team.conflictReloadToast'));
      return;
    }
    return write(`employee:resend:${target.id}`, target.id, async (id, requestId) => {
      const receipt = await resendTeamEmployeeActivation(id, requestId);
      if (receipt.id !== id) throw new ApiError({ status: 0, code: 'RESULT_UNKNOWN', message: t('settings.team.noticeUnconfirmed') });
      return receipt;
    });
  },
  onSuccess: async receipt => {
    if (!receipt || !isAdmin.value) return;
    resendOpen.value = false;
    showNotification(receipt.notification);
    await queryClient.invalidateQueries({ queryKey: queryKeys.settings.employees() });
  },
  onError: err => {
    resendOpen.value = false;
    noticeWriteError(err);
  },
});

const cancelTarget = ref<EmployeeDirectoryItem | null>(null);
const cancelDialogOpen = ref(false);
function openCancelDialog(emp: EmployeeDirectoryItem) {
  cancelTarget.value = emp;
  cancelDialogOpen.value = true;
}
const cancelMutation = useMutation({
  mutationFn: () => {
    const current = employeeList.value.find(row => row.id === cancelTarget.value?.id);
    if (!isAdmin.value || !employeesQuery.isSuccess.value || employeesQuery.isFetching.value ||
        !cancelTarget.value || !current?.canCancel || current.email !== cancelTarget.value.email ||
        current.status !== 'pending_activation') throw new Error(t('settings.team.conflictReloadToast'));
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
const statusActionEmail = ref('');
const statusActionReason = ref('');
const statusActionDialogOpen = ref(false);

function openStatusActionDialog(emp: EmployeeDirectoryItem, mode: 'pause' | 'resume') {
  if (mode === 'pause' && !getEmployeePauseGuard(emp).allowed) return;
  statusActionMode.value = mode;
  statusActionTarget.value = emp;
  statusActionEmail.value = people.value.find(row => row.id === emp.id)?.email || emp.email;
  statusActionReason.value = '';
  statusActionDialogOpen.value = true;
}

const statusActionMutation = useMutation({
  mutationFn: () => {
    const target = statusActionTarget.value;
    const reason = statusActionReason.value.trim();
    if (!target) throw new Error('missing target');
    const current = employeeList.value.find(row => row.id === target.id);
    const sameAddress = people.value.find(row => row.id === target.id)?.email === statusActionEmail.value;
    if (!isAdmin.value || !current || !sameAddress || current.id === currentMembershipId.value || current.statusVersion !== target.statusVersion || changeRoleMutation.isPending.value ||
        employeesQuery.isError.value || employeesQuery.isFetching.value ||
        !(statusActionMode.value === 'pause'
          ? current.canPause && getEmployeePauseGuard(current).allowed
          : current.canResume)) throw new Error(t('settings.team.conflictReloadToast'));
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
  if (!emp.canAssign || emp.id === currentMembershipId.value || !first) return;
  assignForm.position = positions.find(value => value === pos) ?? first;
  assignForm.reason = '';
  assignDialogOpen.value = true;
}

const assignMutation = useMutation({
  mutationFn: () => {
    const target = assignTarget.value;
    if (!target) throw new Error('missing target');
    const current = employeeList.value.find(row => row.id === target.id);
    if (!isAdmin.value || !employeesQuery.isSuccess.value || employeesQuery.isFetching.value ||
        target.id === currentMembershipId.value || !current?.canAssign || current.statusVersion !== target.statusVersion ||
        !employeesQuery.data.value?.positions.includes(assignForm.position)) throw new Error(t('settings.team.conflictReloadToast'));
    if (!assignDemoteGuard.value.allowed) {
      throw new Error(guardReasonText(assignDemoteGuard.value));
    }
    const reason = assignForm.reason.trim();
    if (!reason) throw new Error(t('settings.common.reasonRequired'));
    return write(`employee:assign:${target.id}`, {
      name: assignForm.name.trim(),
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

const roleTarget = ref<TeamMemberItem | null>(null);
const roleDialogOpen = ref(false);
const demoting = computed(() => roleTarget.value?.role === 'admin');
function roleChangeBusy() {
  return membersQuery.isFetching.value || employeesQuery.isFetching.value ||
    statusActionMutation.isPending.value || assignMutation.isPending.value;
}
const canConfirmRole = computed(() => !!roleTarget.value && !roleChangeBusy() &&
  getRoleGuard(roleTarget.value).allowed);

const changeRoleMutation = useMutation({
  mutationFn: () => {
    const target = roleTarget.value;
    if (!target || !canConfirmRole.value) throw new Error(t('settings.team.conflictReloadToast'));
    return changeTeamMemberRole(target.id, demoting.value ? 'member' : 'admin');
  },
  onSuccess: async () => {
    roleDialogOpen.value = false;
    roleTarget.value = null;
    toast.success(t('settings.team.roleChangedSuccess'));
    await refreshAll();
  },
  onError: (err) => {
    if (err instanceof ApiError && [403, 404, 409].includes(err.status)) {
      roleDialogOpen.value = false;
      void refreshAll();
    }
    toast.error(err instanceof ApiError && err.code === 'LAST_ADMIN'
      ? t('settings.team.guards.LAST_ADMIN_PROTECTED')
      : t('settings.common.actionFailed', { reason: formatError(err) }));
  },
});

function handleRoleToggle(member: TeamMemberItem) {
  if (roleChangeBusy() || changeRoleMutation.isPending.value || !getRoleGuard(member).allowed) return;
  roleTarget.value = member;
  roleDialogOpen.value = true;
}
</script>

<template>
  <div v-if="isAdmin" data-gs="settings-team-tab">
    <Teleport v-if="canAdd && (wide || !selected)" to="#settings-team-actions">
      <UiButton variant="primary" size="sm" data-gs="settings-add-employee-btn"
        :disabled="employeesQuery.isFetching.value || createEmployeeMutation.isPending.value" @click="openAddDialog">
        <UserPlus :size="15" aria-hidden="true" />
        {{ t('settings.team.addEmployeeBtn') }}
      </UiButton>
    </Teleport>

    <div class="mb-4 space-y-2 empty:hidden">
      <p v-if="enrollmentEnabled && !canAdd && (wide || !selected)" role="status" class="text-sm text-ink-secondary">
        {{ t(seats?.available === 0 ? 'settings.team.noSeats' : 'restricted.employees.errors.seatsUnconfirmed') }}
      </p>
      <SettingsReadError v-if="employeesQuery.isError.value" :busy="employeesQuery.isFetching.value"
        :message="t('settings.team.directoryError')" @retry="employeesQuery.refetch()" />
      <SettingsReadError v-if="membersQuery.isError.value" :busy="membersQuery.isFetching.value"
        :message="t('settings.team.roleError')" @retry="membersQuery.refetch()" />
    </div>

    <div class="grid min-w-0 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(18rem,36%)] xl:gap-9">
      <div v-show="wide || !selected" class="min-w-0">
        <section data-gs="settings-employees-section" :aria-label="t('settings.team.employeesTitle')">
          <p v-if="employeesQuery.isPending.value || (membersQuery.isPending.value && !people.length)"
            role="status" class="py-10 text-center text-sm text-ink-muted">
            {{ t('settings.common.loading') }}
          </p>
          <div v-else-if="people.length" data-gs="settings-members-section">
            <div class="hidden grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)_minmax(0,.75fr)] items-center gap-3 rounded-sm bg-shell px-3 py-2 text-xs font-medium text-ink-secondary sm:grid">
              <span>{{ t('settings.team.colName') }}</span>
              <span>{{ t('settings.team.colPosition') }}</span>
              <span>{{ t('settings.team.colStatus') }}</span>
            </div>
            <ul class="divide-y divide-border-subtle border-b border-border-subtle">
              <li v-for="person in people" :key="person.id" data-gs="settings-member-row">
                <button
                  :id="`team-person-${person.id}`"
                  type="button"
                  data-gs="settings-employee-row"
                  :data-selected="person.id === selected?.id"
                  :aria-pressed="person.id === selected?.id"
                  :aria-controls="person.id === selected?.id ? 'settings-member-detail' : undefined"
                  class="gs-table-row grid min-h-[72px] w-full cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-2 py-3 text-left text-sm focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus-ring sm:grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)_minmax(0,.75fr)] sm:px-3"
                  @click="selectPerson(person.id)"
                >
                  <span class="flex min-w-0 items-center gap-3">
                    <EntityAvatar kind="person" :src="avatarUrl(person.employee ?? person.member)"
                      size="sm" :name="person.name || person.email" aria-hidden="true" />
                    <span class="min-w-0">
                      <span class="flex items-center gap-1.5 font-semibold text-ink-primary">
                        <span class="truncate">{{ person.name || person.email || t('settings.team.unnamedEmployee') }}</span>
                        <span v-if="person.id === currentMembershipId" class="shrink-0 text-xs font-normal text-ink-muted">
                          {{ t('settings.team.you') }}
                        </span>
                      </span>
                      <span v-if="person.name && person.email" class="mt-0.5 block truncate text-xs text-ink-muted">{{ person.email }}</span>
                      <span class="mt-0.5 block text-xs text-ink-secondary sm:hidden">{{ positionLabel(person.position) }}</span>
                    </span>
                  </span>
                  <span class="hidden min-w-0 text-ink-primary [overflow-wrap:anywhere] sm:block">{{ positionLabel(person.position) }}</span>
                  <span class="flex min-w-0 items-center justify-end gap-1 sm:justify-start">
                    <UiBadge :tone="statusBadgeTone(person.status)" dot class="max-w-[6.5rem] whitespace-normal bg-transparent px-0 text-left sm:max-w-full">
                      {{ statusLabel(person.status) }}
                    </UiBadge>
                    <ChevronRight :size="14" class="shrink-0 text-ink-muted lg:hidden" aria-hidden="true" />
                  </span>
                </button>
              </li>
            </ul>
          </div>
          <div v-else-if="employeesQuery.isSuccess.value && membersQuery.isSuccess.value" class="py-10 text-center">
            <GainosOpticalIcon name="contacts" :size="24" class="mx-auto" />
            <h2 class="mt-3 font-display text-sm font-semibold text-ink-primary">{{ t('settings.team.noEmployeesTitle') }}</h2>
            <p v-if="canAdd" class="mt-1 text-xs text-ink-secondary">{{ t('settings.team.noEmployeesDesc') }}</p>
          </div>
        </section>

        <!-- A handover belongs to an inquiry in the team queue, never a row action. -->
        <RouterLink v-if="handoverCount" :to="{ path: ROUTES.TODAY, query: { queue: 'handovers' } }"
          data-gs="settings-team-handovers"
          class="mt-8 flex max-w-[32.5rem] items-center gap-3 border-t border-border-subtle py-5 text-sm text-ink-primary hover:text-brand-primary focus-visible:outline-2 focus-visible:outline-focus-ring">
          <span class="inline-flex size-9 shrink-0 items-center justify-center rounded-md bg-maritime-bg text-maritime-accent">
            <ArrowLeftRight :size="17" aria-hidden="true" />
          </span>
          <span class="min-w-0 flex-1">
            <span class="font-semibold">{{ t('settings.team.handovers') }}</span>
            <span class="gs-tabular ml-2 text-xs text-ink-secondary">{{ handoverCount }}</span>
            <span class="mt-0.5 block text-xs leading-relaxed text-ink-secondary">{{ t('settings.team.handoversDesc') }}</span>
          </span>
          <ChevronRight :size="16" class="shrink-0 text-ink-muted" aria-hidden="true" />
        </RouterLink>

        <div class="mt-6 flex items-start gap-3 border-t border-border-subtle pt-4">
          <details class="group min-w-0 flex-1">
            <summary class="flex min-h-8 cursor-pointer list-none items-center gap-2 text-sm font-medium text-ink-secondary hover:text-ink-primary">
              <Building2 :size="16" class="shrink-0" aria-hidden="true" />
              {{ t('settings.team.workspaceAndSeats') }}
              <ChevronDown :size="14" class="shrink-0 group-open:rotate-180" aria-hidden="true" />
            </summary>
            <section class="mt-4 space-y-3" data-gs="settings-seat-quota">
              <h2 class="text-sm font-semibold text-ink-primary">{{ t('settings.team.seatsTitle') }}</h2>
              <template v-if="seats">
                <SeatMeter :used="seats.used" :limit="seats.limit" />
                <div class="gs-tabular flex flex-wrap gap-x-5 gap-y-2 text-xs text-ink-secondary">
                  <span>{{ t('settings.team.seatsReserved') }} · {{ seats.reserved }}</span>
                  <span v-if="seats.available !== null">{{ t('settings.team.seatsAvailable') }} · {{ seats.available }}</span>
                </div>
              </template>
              <p v-else class="text-sm text-ink-muted">{{ employeesQuery.isPending.value ? t('settings.common.loading') : t('common.seatUnknown') }}</p>
            </section>
            <section class="mt-6 space-y-2" data-gs="settings-workspace-rename">
              <h2 class="text-sm font-semibold text-ink-primary">
                <label for="ws-name-input">{{ t('settings.team.workspaceNameLabel') }}</label>
              </h2>
              <form class="flex flex-col items-start gap-3 sm:flex-row sm:items-center" @submit.prevent="renameMutation.mutate()">
                <UiInput id="ws-name-input" v-model="workspaceNameInput" class="min-w-0"
                  :placeholder="t('settings.team.workspaceNamePlaceholder')" maxlength="120" />
                <UiButton type="submit" variant="outline" size="sm" :loading="renameMutation.isPending.value"
                  :disabled="!workspaceNameInput.trim() || !sessionStore.workspaceId || workspaceNameInput.trim() === sessionStore.workspaceName"
                  data-gs="settings-workspace-rename-submit">
                  {{ t('settings.team.workspaceRenameBtn') }}
                </UiButton>
              </form>
              <p class="text-xs leading-relaxed text-ink-secondary">{{ t('settings.team.workspaceCardDesc') }}</p>
            </section>
          </details>
          <UiButton variant="ghost" size="xs"
            :loading="employeesQuery.isFetching.value || membersQuery.isFetching.value" @click="refreshAll">
            <RefreshCw :size="13" aria-hidden="true" /> {{ t('settings.common.refresh') }}
          </UiButton>
        </div>
      </div>

      <aside v-if="selected && !employeesQuery.isPending.value" id="settings-member-detail"
        ref="detailPanel" tabindex="-1" aria-labelledby="team-detail-heading" data-gs="settings-member-detail"
        class="min-w-0 focus:outline-none lg:sticky lg:top-4 lg:rounded-md lg:border lg:border-border-subtle lg:bg-surface lg:p-5 xl:p-6"
        @keydown.esc="!wide && selectPerson('')">
        <UiButton v-if="!wide" variant="ghost" size="sm" class="mb-4 px-0" @click="selectPerson('')">
          <ArrowLeft :size="15" aria-hidden="true" />
          {{ t('settings.team.backToList') }}
        </UiButton>
        <h2 id="team-detail-heading" class="font-display text-base font-semibold text-ink-primary">
          {{ t('settings.team.memberDetails') }}
        </h2>
        <div class="my-6 flex items-center gap-4">
          <EntityAvatar kind="person" :src="avatarUrl(employee ?? member)" size="lg"
            :name="selected.name || selected.email" aria-hidden="true" />
          <div class="min-w-0 space-y-1">
            <h3 class="text-lg font-semibold text-ink-primary [overflow-wrap:anywhere]">
              {{ selected.name || selected.email || t('settings.team.unnamedEmployee') }}
            </h3>
            <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-ink-secondary">
              {{ positionLabel(selected.position) }}
              <UiBadge :tone="statusBadgeTone(selected.status)" dot class="whitespace-normal bg-transparent px-0">
                {{ statusLabel(selected.status) }}
              </UiBadge>
            </div>
          </div>
        </div>

        <dl class="space-y-3 border-t border-border-subtle pt-5 text-[13px] text-ink-secondary">
          <div v-if="selected.email" class="flex flex-wrap justify-between gap-x-3 gap-y-1">
            <dt>{{ t('settings.team.fieldEmail') }}</dt>
            <dd class="min-w-0 text-ink-primary [overflow-wrap:anywhere]">{{ selected.email }}</dd>
          </div>
          <div v-if="member" class="flex flex-wrap justify-between gap-x-3 gap-y-1">
            <dt>{{ t('settings.team.roleLabel') }}</dt>
            <dd class="text-ink-primary">{{ positionLabel(member.role) }}</dd>
          </div>
          <div v-if="employee" class="flex flex-wrap justify-between gap-x-3 gap-y-1">
            <dt>{{ t('settings.team.colLastLogin') }}</dt>
            <dd class="gs-tabular text-ink-primary">{{ formatDateTime(employee.lastLoginAt) }}</dd>
          </div>
          <div v-if="member?.joinedAt" class="flex flex-wrap justify-between gap-x-3 gap-y-1">
            <dt>{{ t('settings.team.joined') }}</dt>
            <dd class="gs-tabular text-ink-primary">{{ displayTime(member.joinedAt) }}</dd>
          </div>
        </dl>

        <p v-if="membersQuery.isPending.value" role="status" class="mt-4 text-xs text-ink-muted">
          {{ t('settings.common.loading') }}
        </p>
        <p v-else-if="member && !canChangeRoles && !employee?.canAssign" class="mt-4 text-xs leading-relaxed text-ink-secondary">
          {{ t('settings.team.roleSwitchDisabledHint') }}
        </p>
        <p v-if="employee?.needsAssignment" class="mt-4 text-sm text-brass-ink">{{ t('settings.team.needsAssignment') }}</p>
        <p v-if="employee?.status === 'pending_activation'" class="mt-4 text-sm leading-relaxed"
          :class="employee.notification === 'failed' ? 'text-cinnabar-ink' : 'text-ink-secondary'">
          {{ notificationLabel(employee.notification) }}
        </p>
        <div class="mt-5 flex flex-wrap items-center gap-2 empty:hidden">
          <template v-if="employee">
            <UiButton v-if="employee.canResend && employee.notification !== 'pending' && notificationAvailable"
              variant="outline" size="sm"
              :disabled="employeesQuery.isFetching.value || resendMutation.isPending.value || !canResendNotice(employeesQuery.data.value, employee)"
              @click="confirmResend(employee)">
              <Send :size="14" aria-hidden="true" />
              {{ t('settings.team.actions.resend') }}
            </UiButton>
            <UiButton v-if="employee.status === 'pending_activation'" variant="ghost" size="sm"
              :loading="employeesQuery.isFetching.value" @click="employeesQuery.refetch()">
              {{ t('settings.team.checkNotice') }}
            </UiButton>
            <UiButton v-if="employee.canCancel" variant="outline" size="sm"
              :disabled="employeesQuery.isFetching.value || cancelMutation.isPending.value" @click="openCancelDialog(employee)">
              <XCircle :size="14" aria-hidden="true" />
              {{ t('settings.team.actions.cancel') }}
            </UiButton>
            <UiButton v-if="employee.canAssign && employee.id !== currentMembershipId && positionOptions.length"
              variant="outline" size="sm" :disabled="roleChangeBusy() || changeRoleMutation.isPending.value"
              @click="openAssignDialog(employee)">
              <UserCog :size="14" aria-hidden="true" />
              {{ t('settings.team.actions.assign') }}
            </UiButton>
            <UiButton v-if="employee.canPause" variant="outline" size="sm"
              :disabled="roleChangeBusy() || changeRoleMutation.isPending.value || !pauseGuard?.allowed"
              data-gs="settings-employee-pause-btn" @click="openStatusActionDialog(employee, 'pause')">
              <PauseCircle :size="14" aria-hidden="true" />
              {{ t('settings.team.actions.pause') }}
            </UiButton>
            <UiButton v-if="employee.canResume && employee.id !== currentMembershipId"
              variant="emerald" size="sm" :disabled="roleChangeBusy() || changeRoleMutation.isPending.value"
              @click="openStatusActionDialog(employee, 'resume')">
              <PlayCircle :size="14" aria-hidden="true" />
              {{ t('settings.team.actions.resume') }}
            </UiButton>
          </template>
          <UiButton v-if="member && canChangeRoles" variant="outline" size="sm"
            :disabled="roleChangeBusy() || !roleGuard?.allowed" :loading="changeRoleMutation.isPending.value"
            data-gs="settings-member-role-btn" @click="handleRoleToggle(member)">
            {{ t(member.role === 'admin' ? 'settings.team.actions.demoteMember' : 'settings.team.actions.promoteAdmin') }}
          </UiButton>
        </div>
        <p v-if="pauseGuard && !pauseGuard.allowed && (employee?.canPause || !canChangeRoles)"
          class="mt-4 flex items-start gap-1.5 text-xs leading-relaxed text-ink-secondary" data-gs="settings-employee-guard-hint">
          <Lock :size="13" class="mt-0.5 shrink-0" aria-hidden="true" />
          {{ guardReasonText(pauseGuard) }}
        </p>
        <p v-if="canChangeRoles && roleGuard && !roleGuard.allowed && (!employee?.canPause || roleGuard.reason !== pauseGuard?.reason)"
          class="mt-4 flex items-start gap-1.5 text-xs leading-relaxed text-ink-secondary" data-gs="settings-member-guard-hint">
          <Lock :size="13" class="mt-0.5 shrink-0" aria-hidden="true" />
          {{ guardReasonText(roleGuard) }}
        </p>
      </aside>
    </div>

    <UiDialog v-model:open="addDialogOpen"
      :title="t(inviteReview ? 'settings.team.reviewInvite' : 'settings.team.addDialogTitle')"
      :description="t(inviteReview ? 'settings.team.reviewInviteDesc' : 'settings.team.addDialogDesc')">
      <div v-if="inviteReview" class="space-y-4" data-gs="settings-invite-review">
        <dl class="space-y-3 text-sm">
          <div class="flex flex-wrap justify-between gap-2">
            <dt class="text-ink-secondary">{{ t('settings.team.fieldName') }}</dt>
            <dd class="[overflow-wrap:anywhere]">{{ inviteReview.name }}</dd>
          </div>
          <div class="flex flex-wrap justify-between gap-2">
            <dt class="text-ink-secondary">{{ t('settings.team.fieldEmail') }}</dt>
            <dd class="[overflow-wrap:anywhere]">{{ inviteReview.email }}</dd>
          </div>
          <div class="flex flex-wrap justify-between gap-2">
            <dt class="text-ink-secondary">{{ t('settings.team.fieldPosition') }}</dt>
            <dd>{{ positionLabel(inviteReview.position) }}</dd>
          </div>
        </dl>
        <p v-if="inviteReview.notify" class="text-sm text-ink-secondary">{{ t('settings.team.inviteNotice') }}</p>
        <p v-else class="flex items-start gap-2 text-sm text-brass-ink" data-gs="settings-notification-unavailable">
          <ShieldAlert :size="16" class="mt-0.5 shrink-0" aria-hidden="true" />
          {{ t('settings.team.notificationUnavailableHint') }}
        </p>
        <p v-if="!canConfirmInvite && !employeesQuery.isFetching.value && !createEmployeeMutation.isPending.value"
          role="alert" class="text-sm text-cinnabar-ink">{{ t('settings.team.inviteChanged') }}</p>
      </div>
      <form v-else id="add-employee-form" class="space-y-4" @submit.prevent="reviewInvite">
        <div class="space-y-1.5">
          <label for="team-add-name" class="text-xs font-medium text-ink-secondary">{{ t('settings.team.fieldName') }}</label>
          <UiInput id="team-add-name" v-model="addForm.name" maxlength="80" :placeholder="t('settings.team.fieldNamePlaceholder')" required />
        </div>
        <div class="space-y-1.5">
          <label for="team-add-email" class="text-xs font-medium text-ink-secondary">{{ t('settings.team.fieldEmail') }}</label>
          <UiInput id="team-add-email" v-model="addForm.email" maxlength="254" type="email"
            :placeholder="t('settings.team.fieldEmailPlaceholder')" required />
        </div>
        <div class="space-y-1.5">
          <label for="team-add-position" class="text-xs font-medium text-ink-secondary">{{ t('settings.team.fieldPosition') }}</label>
          <UiSelect id="team-add-position" v-model="addForm.position" :options="positionOptions" class="w-full" />
        </div>
      </form>
      <template #footer>
        <UiButton variant="outline" size="sm" :disabled="createEmployeeMutation.isPending.value"
          @click="inviteReview ? inviteReview = null : addDialogOpen = false">
          {{ t(inviteReview ? 'settings.common.edit' : 'settings.common.cancel') }}
        </UiButton>
        <UiButton v-if="inviteReview" size="sm" :loading="createEmployeeMutation.isPending.value"
          :disabled="!canConfirmInvite" data-gs="settings-confirm-invite" @click="createEmployeeMutation.mutate()">
          {{ t(inviteReview.notify ? 'settings.team.confirmInvite' : 'settings.team.confirmCreate') }}
        </UiButton>
        <UiButton v-else type="submit" form="add-employee-form" size="sm" :disabled="!canReviewInvite">
          {{ t('settings.team.reviewInvite') }}
        </UiButton>
      </template>
    </UiDialog>

    <UiDialog v-model:open="resendOpen" :title="t('settings.team.actions.resend')"
      :description="t('settings.team.resendConfirm', { name: resendTarget?.name || t('settings.team.unnamedEmployee'), email: resendTarget?.email })">
      <p>{{ notificationLabel(resendTarget?.notification) }}</p>
      <template #footer>
        <UiButton variant="outline" size="sm" @click="resendOpen = false">{{ t('settings.common.cancel') }}</UiButton>
        <UiButton size="sm" :disabled="!canConfirmResend" :loading="resendMutation.isPending.value" @click="resendMutation.mutate()">
          {{ t('settings.team.actions.resend') }}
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
          ? t('settings.team.pauseDialogDesc', { target: statusActionEmail })
          : t('settings.team.resumeDialogDesc', { target: statusActionEmail })
      "
    >
      <div class="space-y-2">
        <label for="team-status-reason" class="text-xs font-medium text-ink-secondary">{{ t('settings.common.reasonLabel') }}</label>
        <UiInput
          id="team-status-reason"
          maxlength="200"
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
          :disabled="!statusActionReason.trim() || !employeesQuery.isSuccess.value || employeesQuery.isFetching.value"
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
          <label for="team-assign-name" class="text-xs font-medium text-ink-secondary">{{ t('settings.team.fieldName') }}</label>
          <UiInput id="team-assign-name" v-model="assignForm.name" maxlength="80" required :placeholder="t('settings.team.fieldNamePlaceholder')" />
        </div>
        <div class="space-y-1.5">
          <label for="team-assign-position" class="text-xs font-medium text-ink-secondary">{{ t('settings.team.fieldPosition') }}</label>
          <UiSelect id="team-assign-position" v-model="assignForm.position" :options="positionOptions" class="w-full" />
        </div>
        <div
          v-if="!assignDemoteGuard.allowed"
          class="flex items-start gap-2 rounded-md border border-brass-border bg-brass-bg px-3 py-2 text-xs text-brass-ink"
        >
          <Lock :size="14" class="mt-0.5 shrink-0" />
          <span>{{ guardReasonText(assignDemoteGuard) }}</span>
        </div>
        <div class="space-y-1.5">
          <label for="team-assign-reason" class="text-xs font-medium text-ink-secondary">{{ t('settings.common.reasonLabel') }}</label>
          <UiInput id="team-assign-reason" v-model="assignForm.reason" maxlength="200" required :placeholder="t('settings.common.reasonPlaceholder')" />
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
          :disabled="!assignForm.name.trim() || !assignForm.reason.trim() || !assignDemoteGuard.allowed ||
            !employeesQuery.isSuccess.value || employeesQuery.isFetching.value"
          @click="assignMutation.mutate()"
        >
          {{ t('settings.common.save') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 成员角色变更确认 -->
    <UiDialog
      v-model:open="roleDialogOpen"
      :title="t(demoting ? 'settings.team.demoteConfirmTitle' : 'settings.team.promoteConfirmTitle')"
      :description="demoting && currentMembershipId && roleTarget?.id === currentMembershipId
        ? t('settings.team.demoteSelfDesc')
        : t(demoting ? 'settings.team.demoteConfirmDesc' : 'settings.team.promoteConfirmDesc', { email: roleTarget?.email ?? '' })"
    >
      <template #footer>
        <UiButton variant="outline" size="sm" @click="roleDialogOpen = false">
          {{ t('settings.common.cancel') }}
        </UiButton>
        <UiButton
          variant="danger"
          size="sm"
          :loading="changeRoleMutation.isPending.value"
          :disabled="!canConfirmRole"
          @click="changeRoleMutation.mutate()"
        >
          {{ t('settings.common.confirm') }}
        </UiButton>
      </template>
    </UiDialog>
  </div>
</template>
