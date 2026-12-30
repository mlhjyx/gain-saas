<script setup lang="ts">
import SeatMeter from '../account/SeatMeter.vue';
import { avatarUrl } from '@/views/account/avatarUrl';
import { EntityAvatar } from '@/assets/brand';
import { useRouter } from 'vue-router';
import { useSessionStore } from '@/stores/session';
import { ROUTES } from '@/router/navigation';
import { purgeDirectory } from '@/domains/settings/revoke-directory';
import { mayCreateEmployee } from '@/domains/settings/directory';
import { useWriteIntent } from '@/composables/useWriteIntent';
import {
  AlertTriangle,
  Ban,
  Loader2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  UserCheck,
  X,
} from '@lucide/vue';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import {
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogOverlay,
  DialogPortal,
  DialogRoot,
  DialogTitle,
} from 'reka-ui';
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import * as z from 'zod/mini';
import {
  assignEmployee,
  cancelEmployee,
  createEmployee,
  fetchEmployees,
  pauseEmployee,
  resendEmployeeNotice,
  resumeEmployee,
  type EmployeeDirectoryItem,
} from '@/api/domains/workspace';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import { EmptyRestrictedSeal } from '@/assets/brand';
import { toast } from '@/components/ui';

const write = useWriteIntent();
const { t } = useI18n();
const queryClient = useQueryClient();

const session = useSessionStore();
const router = useRouter();
const generation = session.sessionGeneration;
const revoked = ref(false);
async function revokeDirectory(err: unknown) {
  if (!(err instanceof ApiError && err.status === 403) || revoked.value || generation !== session.sessionGeneration) return;
  revoked.value = true;
  await purgeDirectory(queryClient);
  if (generation !== session.sessionGeneration || !session.snapshot) return;
  session.setSession({ ...session.snapshot, canManageEmployees: false });
  if (router.currentRoute.value.path === ROUTES.RESTRICTED_EMPLOYEES) await router.replace(ROUTES.RESTRICTED_PROJECTS);
}

const directoryQuery = useQuery({
  queryKey: queryKeys.restricted.employees(),
  enabled: computed(() => session.canManageEmployees && !revoked.value && generation === session.sessionGeneration),
  retry: false,
  queryFn: async ({ signal }) => {
    try {
      const result = await fetchEmployees(signal);
      if (signal.aborted || revoked.value || generation !== session.sessionGeneration) throw new DOMException('Stale', 'AbortError');
      return result;
    } catch (err) {
      await revokeDirectory(err);
      throw err;
    }
  },
});

const directory = computed(() => revoked.value ? null : directoryQuery.data.value ?? null);
const employees = computed(() => directory.value?.employees ?? []);
const seats = computed(() => directory.value?.seats ?? null);
const notificationAvailable = computed(() => directory.value?.notificationAvailable === true);
const availablePositions = computed(() => directory.value?.positions ?? []);
const seatsFull = computed(() => seats.value?.available !== null && (seats.value?.available ?? 1) <= 0);

function mapEmployeeError(err: unknown): string {
  void revokeDirectory(err);
  if (err instanceof ApiError) {
    switch (err.code) {
      case 'SEAT_LIMIT_REACHED':
        return t('restricted.employees.errors.seatLimit');
      case 'SEATS_UNCONFIRMED':
        return t('restricted.employees.errors.seatsUnconfirmed');
      case 'EMPLOYMENT_CONFLICT':
        return t('restricted.employees.errors.employmentConflict');
      case 'LAST_ADMIN':
        return t('restricted.employees.errors.lastAdmin');
      case 'EMPLOYEE_CHANGED':
        void queryClient.invalidateQueries({ queryKey: queryKeys.restricted.employees() });
        return t('restricted.employees.errors.employeeChanged');
      default:
        return err.message || t('common.unknownError');
    }
  }
  return t('common.networkError');
}

function positionLabel(pos: string): string {
  switch (pos.toLowerCase()) {
    case 'owner':
      return t('restricted.employees.positions.owner');
    case 'admin':
      return t('restricted.employees.positions.admin');
    case 'supervisor':
      return t('restricted.employees.positions.supervisor');
    case 'sales':
      return t('restricted.employees.positions.sales');
    case 'member':
      return t('shell.sidebar.roleMember');
    default:
      return pos;
  }
}

function statusDotClass(status: string): string {
  const lower = status.toLowerCase();
  if (lower === 'active') return 'gs-dot gs-dot-pine';
  if (['pending', 'invited', 'pending_activation'].includes(lower)) return 'gs-dot gs-dot-brass';
  if (lower === 'paused' || lower === 'suspended') return 'gs-dot gs-dot-cinnabar';
  return 'gs-dot gs-dot-neutral';
}

function statusLabel(status: string): string {
  const lower = status.toLowerCase();
  if (lower === 'active') return t('restricted.employees.statuses.active');
  if (['pending', 'invited', 'pending_activation'].includes(lower)) return t('restricted.employees.statuses.pending');
  if (lower === 'paused' || lower === 'suspended') return t('restricted.employees.statuses.paused');
  if (lower === 'cancelled' || lower === 'canceled') return t('restricted.employees.statuses.cancelled');
  return status;
}

function notificationLabel(status?: string) {
  if (status && ['sent', 'pending', 'failed', 'unavailable'].includes(status)) {
    return t(`restricted.employees.notices.${status}`);
  }
  return t('restricted.employees.notices.unknown');
}

// ── 新增员工弹窗 ──
const createOpen = ref(false);
const createName = ref('');
const createEmail = ref('');
const createPosition = ref<'sales' | 'supervisor' | 'admin'>('sales');
const createError = ref('');
const emailSchema = z.email();

function openCreateModal() {
  if (!mayCreateEmployee(directory.value)) return;
  createName.value = '';
  createEmail.value = '';
  createPosition.value = availablePositions.value[0] ?? 'sales';
  createError.value = '';
  createOpen.value = true;
}

const createMutation = useMutation({
  mutationFn: (input: Omit<Parameters<typeof createEmployee>[0], 'requestId'>) =>
    write(`employee:create:${input.email.toLowerCase()}`, input, (body, requestId) => createEmployee({ ...body, requestId })),
  onSuccess: async (receipt) => {
    if (generation !== session.sessionGeneration) return;
    const message = [t('restricted.employees.createModal.success'), notificationLabel(receipt.notification)].join(' ');
    if (receipt.notification === 'sent') toast.success(message);
    else toast.warning(message);
    createOpen.value = false;
    await queryClient.invalidateQueries({ queryKey: queryKeys.restricted.employees() });
  },
  onError: (err) => {
    createError.value = mapEmployeeError(err);
  },
});

function handleCreateSubmit() {
  if (createMutation.isPending.value || !mayCreateEmployee(directory.value) || !availablePositions.value.includes(createPosition.value)) return;
  createError.value = '';
  const trimmedName = createName.value.trim();
  const trimmedEmail = createEmail.value.trim();
  if (!trimmedName) {
    createError.value = t('restricted.employees.createModal.validationName');
    return;
  }
  if (!emailSchema.safeParse(trimmedEmail).success) {
    createError.value = t('restricted.employees.createModal.validationEmail');
    return;
  }
  createMutation.mutate({
    name: trimmedName,
    email: trimmedEmail,
    position: createPosition.value,
  });
}

// ── 暂停 / 恢复 / 撤销 / 定岗确认弹窗 ──
type ActionKind = 'pause' | 'resume' | 'cancel' | 'assign';
const actionOpen = ref(false);
const actionKind = ref<ActionKind>('pause');
const targetEmployee = ref<EmployeeDirectoryItem | null>(null);
const actionReason = ref('');
const assignName = ref('');
const assignPosition = ref<'sales' | 'supervisor' | 'admin'>('sales');
const actionError = ref('');
const resendingId = ref<string | null>(null);

function openActionModal(kind: ActionKind, emp: EmployeeDirectoryItem) {
  actionKind.value = kind;
  targetEmployee.value = emp;
  actionReason.value = '';
  assignName.value = emp.name ?? '';
  assignPosition.value =
    emp.position === 'admin' || emp.position === 'supervisor' || emp.position === 'sales'
      ? emp.position
      : 'sales';
  actionError.value = '';
  if (kind === 'assign') {
    const first = availablePositions.value[0];
    if (!first || !emp.canAssign) return;
    if (!availablePositions.value.includes(assignPosition.value)) assignPosition.value = first;
  }
  actionOpen.value = true;
}

const actionMutation = useMutation({
  mutationFn: async () => {
    const emp = targetEmployee.value;
    if (!emp) return;
    const slot = `employee:${actionKind.value}:${emp.id}`;
    if (actionKind.value === 'cancel') {
      return write(slot, emp.id, (id, requestId) => cancelEmployee(id, { requestId }));
    }
    const reason = actionReason.value.trim();
    if (actionKind.value === 'pause') {
      return write(slot, { reason, statusVersion: emp.statusVersion }, (body, requestId) =>
        pauseEmployee(emp.id, { ...body, requestId }));
    }
    if (actionKind.value === 'resume') {
      return write(slot, { reason, statusVersion: emp.statusVersion }, (body, requestId) =>
        resumeEmployee(emp.id, { ...body, requestId }));
    }
    return write(slot, {
      reason,
      statusVersion: emp.statusVersion,
      name: assignName.value.trim(),
      position: assignPosition.value,
    }, (body, requestId) => assignEmployee(emp.id, { ...body, requestId }));
  },
  onSuccess: async () => {
    const msgMap: Record<ActionKind, string> = {
      pause: t('restricted.employees.actionModal.successPause'),
      resume: t('restricted.employees.actionModal.successResume'),
      cancel: t('restricted.employees.actionModal.successCancel'),
      assign: t('restricted.employees.actionModal.successAssign'),
    };
    toast.success(msgMap[actionKind.value]);
    actionOpen.value = false;
    await queryClient.invalidateQueries({ queryKey: queryKeys.restricted.employees() });
  },
  onError: (err) => {
    actionError.value = mapEmployeeError(err);
  },
});

function handleActionSubmit() {
  if (actionMutation.isPending.value) return;
  actionError.value = '';
  if (actionKind.value !== 'cancel' && !actionReason.value.trim()) {
    actionError.value = t('restricted.employees.actionModal.validationReason');
    return;
  }
  if (actionKind.value === 'assign' && !assignName.value.trim()) {
    actionError.value = t('restricted.employees.createModal.validationName');
    return;
  }
  actionMutation.mutate();
}

async function handleResend(emp: EmployeeDirectoryItem) {
  if (!notificationAvailable.value || !emp.canResend || resendingId.value) return;
  resendingId.value = emp.id;
  try {
    const receipt = await write(`employee:resend:${emp.id}`, emp.id, (id, requestId) => resendEmployeeNotice(id, { requestId }));
    if (generation !== session.sessionGeneration) return;
    if (receipt.notification === 'sent') toast.success(t('restricted.employees.actionModal.successResend'));
    else toast.warning(notificationLabel(receipt.notification));
    await queryClient.invalidateQueries({ queryKey: queryKeys.restricted.employees() });
  } catch (err) {
    toast.error(mapEmployeeError(err));
  } finally {
    resendingId.value = null;
  }
}

const actionModalTitle = computed(() => {
  switch (actionKind.value) {
    case 'pause':
      return t('restricted.employees.actionModal.pauseTitle');
    case 'resume':
      return t('restricted.employees.actionModal.resumeTitle');
    case 'assign':
      return t('restricted.employees.actionModal.assignTitle');
    case 'cancel':
      return t('restricted.employees.actionModal.cancelTitle');
  }
});

const actionModalDesc = computed(() => {
  switch (actionKind.value) {
    case 'pause':
      return t('restricted.employees.actionModal.pauseDesc');
    case 'resume':
      return t('restricted.employees.actionModal.resumeDesc');
    case 'assign':
      return t('restricted.employees.actionModal.assignDesc');
    case 'cancel':
      return t('restricted.employees.actionModal.cancelDesc');
  }
});
</script>

<template>
  <section class="space-y-4" data-gs="restricted-employees-page">
    <!-- 页头 + 开通员工主 CTA -->
    <div class="flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 class="font-display text-xl font-semibold tracking-[-0.015em] text-ink-primary">
          {{ t('restricted.employees.title') }}
        </h1>
        <p class="mt-1 text-[13px] text-ink-secondary">
          {{ t('restricted.employees.subtitle') }}
        </p>
      </div>

      <div class="flex items-center gap-2">
        <button
          type="button"
          class="inline-flex h-9 items-center gap-1.5 rounded-[6px] border border-border-default bg-surface px-3 text-xs font-medium text-ink-primary hover:bg-surface-hover"
          :disabled="directoryQuery.isFetching.value"
          @click="directoryQuery.refetch()"
        >
          <RefreshCw
            class="h-3.5 w-3.5"
            :class="directoryQuery.isFetching.value ? 'animate-spin' : ''"
            :stroke-width="1.65"
          />
          <span>{{ t('common.refresh') }}</span>
        </button>

        <button
          type="button"
          :disabled="!mayCreateEmployee(directory)"
          :title="seatsFull ? t('restricted.employees.seatFullHint') : undefined"
          data-gs="restricted-add-employee"
          class="inline-flex h-9 items-center gap-1.5 rounded-[6px] bg-brand-primary px-3.5 text-sm font-medium text-on-brand transition-colors hover:bg-brand-hover disabled:cursor-not-allowed disabled:opacity-50"
          @click="openCreateModal"
        >
          <Plus class="h-4 w-4" :stroke-width="1.75" />
          <span>{{ t('restricted.employees.addEmployee') }}</span>
        </button>
      </div>
    </div>

    <!-- 席位配额拆解条 -->
    <div v-if="seats" class="border-b border-border-subtle pb-4" data-gs="restricted-seats-bar">
      <div class="flex flex-wrap items-center gap-5">
        <SeatMeter class="flex-1" :used="seats.used" :limit="seats.limit" />
        <span class="gs-tabular text-xs text-ink-secondary">{{ t('restricted.employees.seatReserved') }} · {{ seats.reserved }}</span>
        <span class="gs-tabular text-xs text-ink-secondary">{{ t('restricted.employees.seatAvailable') }} · {{ seats.available ?? t('common.seatUnknown') }}</span>
      </div>
      <p v-if="seatsFull" class="mt-2 text-xs text-brass-accent">
        {{ t('restricted.employees.seatFullHint') }}
      </p>
    </div>

    <!-- 邮件通知通道关闭提示 -->
    <div
      v-if="directory && !notificationAvailable"
      class="gs-panel-brass flex items-start gap-2.5 px-4 py-2.5 text-xs"
      data-gs="restricted-notice-offline"
    >
      <AlertTriangle class="mt-0.5 h-4 w-4 shrink-0 text-brass-accent" :stroke-width="1.75" />
      <span>{{ t('restricted.employees.noticeUnavailableHint') }}</span>
    </div>

    <!-- 加载骨架 -->
    <div v-if="directoryQuery.isPending.value" class="gs-card space-y-3 p-5">
      <div v-for="n in 4" :key="n" class="h-11 w-full rounded-[6px] bg-surface-subtle" />
    </div>

    <!-- 错误态 -->
    <div v-else-if="directoryQuery.isError.value" class="gs-panel-cinnabar space-y-3 p-5">
      <div class="flex items-start gap-2.5 text-sm">
        <ShieldAlert class="mt-0.5 h-4 w-4 shrink-0 text-cinnabar-accent" :stroke-width="1.75" />
        <span>{{ directoryQuery.error.value?.message || t('common.unknownError') }}</span>
      </div>
      <button
        type="button"
        class="inline-flex h-8 items-center gap-1.5 rounded-[6px] border border-cinnabar-border bg-surface px-3 text-xs font-medium text-cinnabar-ink"
        @click="directoryQuery.refetch()"
      >
        <RefreshCw class="h-3.5 w-3.5" :stroke-width="1.75" />
        <span>{{ t('common.retry') }}</span>
      </button>
    </div>

    <!-- 空态 -->
    <div
      v-else-if="employees.length === 0"
      class="gs-card flex flex-col items-center justify-center px-6 py-12 text-center"
    >
      <EmptyRestrictedSeal :width="190" :height="120" :title="t('restricted.employees.emptyTitle')" />
      <h2 class="mt-4 font-display text-base font-semibold text-ink-primary">
        {{ t('restricted.employees.emptyTitle') }}
      </h2>
      <p class="mt-1.5 max-w-[40ch] text-sm text-ink-secondary">
        {{ t('restricted.employees.emptyDesc') }}
      </p>
    </div>

    <!-- 桌面端高密度成员表 + 移动端单列卡片 -->
    <template v-else>
      <div class="hidden overflow-x-auto md:block">
        <table class="w-full border-collapse text-left">
          <thead class="gs-table-head">
            <tr>
              <th class="px-4 py-2.5">{{ t('restricted.employees.colMember') }}</th>
              <th class="w-32 px-4 py-2.5">{{ t('restricted.employees.colPosition') }}</th>
              <th class="w-32 px-4 py-2.5">{{ t('restricted.employees.colStatus') }}</th>
              <th class="w-40 px-4 py-2.5">{{ t('restricted.employees.colLastLogin') }}</th>
              <th class="px-4 py-2.5 text-right">{{ t('restricted.employees.colActions') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="emp in employees"
              :key="emp.id"
              class="gs-table-row"
              :data-gs="`restricted-employee-row-${emp.id}`"
            >
              <td class="px-4 py-3">
                <div class="flex items-center gap-3">
                  <EntityAvatar kind="person" :src="avatarUrl(emp)" size="sm" :name="emp.name || emp.email" />
                  <div class="min-w-0">
                    <p class="text-[13px] font-semibold text-ink-primary">{{ emp.name || emp.email }}</p>
                    <p class="text-xs text-ink-muted">{{ emp.email }}</p>
                  </div>
                </div>
              </td>
              <td class="px-4 py-3 text-[13px] text-ink-secondary">
                {{ positionLabel(emp.position) }}
              </td>
              <td class="px-4 py-3">
                <span class="inline-flex items-center gap-2 text-xs"><span :class="statusDotClass(emp.status)" />{{ statusLabel(emp.status) }}</span>
                <p v-if="emp.notification" class="mt-1 text-xs text-ink-muted">{{ notificationLabel(emp.notification) }}</p>
              </td>
              <td class="gs-tabular px-4 py-3 font-mono text-xs text-ink-muted">
                {{ emp.lastLoginAt ? emp.lastLoginAt.slice(0, 16).replace('T', ' ') : t('restricted.employees.neverLoggedIn') }}
              </td>
              <td class="px-4 py-3">
                <div class="flex flex-wrap items-center justify-end gap-1.5">
                  <button
                    v-if="emp.canAssign && availablePositions.length"
                    type="button"
                    class="inline-flex h-7 items-center gap-1 rounded-[5px] border border-border-default bg-surface px-2.5 text-xs font-medium text-ink-primary hover:bg-surface-hover"
                    @click="openActionModal('assign', emp)"
                  >
                    <UserCheck class="h-3.5 w-3.5" :stroke-width="1.6" />
                    <span>{{ t('restricted.employees.actions.assign') }}</span>
                  </button>

                  <button
                    v-if="emp.canResend && notificationAvailable"
                    type="button"
                    :disabled="resendingId === emp.id"
                    class="inline-flex h-7 items-center gap-1 rounded-[5px] border border-border-default bg-surface px-2.5 text-xs font-medium text-ink-primary hover:bg-surface-hover disabled:opacity-55"
                    @click="handleResend(emp)"
                  >
                    <RotateCcw class="h-3.5 w-3.5" :stroke-width="1.6" />
                    <span>{{ t('restricted.employees.actions.resend') }}</span>
                  </button>

                  <button
                    v-if="emp.canPause"
                    type="button"
                    class="inline-flex h-7 items-center gap-1 rounded-[5px] border border-brass-border bg-brass-bg px-2.5 text-xs font-medium text-brass-ink hover:opacity-90"
                    @click="openActionModal('pause', emp)"
                  >
                    <Pause class="h-3.5 w-3.5" :stroke-width="1.6" />
                    <span>{{ t('restricted.employees.actions.pause') }}</span>
                  </button>

                  <button
                    v-if="emp.canResume"
                    type="button"
                    class="inline-flex h-7 items-center gap-1 rounded-[5px] border border-pine-border bg-pine-bg px-2.5 text-xs font-medium text-pine-ink hover:opacity-90"
                    @click="openActionModal('resume', emp)"
                  >
                    <Play class="h-3.5 w-3.5" :stroke-width="1.6" />
                    <span>{{ t('restricted.employees.actions.resume') }}</span>
                  </button>

                  <button
                    v-if="emp.canCancel"
                    type="button"
                    class="inline-flex h-7 items-center gap-1 rounded-[5px] border border-cinnabar-border bg-cinnabar-bg px-2.5 text-xs font-medium text-cinnabar-ink hover:opacity-90"
                    @click="openActionModal('cancel', emp)"
                  >
                    <Ban class="h-3.5 w-3.5" :stroke-width="1.6" />
                    <span>{{ t('restricted.employees.actions.cancel') }}</span>
                  </button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- 移动端单列卡片 -->
      <div class="space-y-3 md:hidden">
        <article v-for="emp in employees" :key="emp.id" class="gs-card space-y-3 p-4">
          <div class="flex items-start justify-between gap-2">
            <EntityAvatar kind="person" :src="avatarUrl(emp)" size="sm" :name="emp.name || emp.email" />
            <div class="min-w-0 flex-1">
              <p class="truncate text-sm font-semibold text-ink-primary">{{ emp.name || emp.email }}</p>
              <p class="truncate text-xs text-ink-muted">{{ emp.email }}</p>
            </div>
            <span class="inline-flex items-center gap-2 text-xs"><span :class="statusDotClass(emp.status)" />{{ statusLabel(emp.status) }}</span>
          </div>
          <p v-if="emp.notification" class="text-xs text-ink-muted">{{ notificationLabel(emp.notification) }}</p>

          <div class="flex items-center justify-between text-xs text-ink-secondary">
            <span>{{ positionLabel(emp.position) }}</span>
            <span class="gs-tabular font-mono text-ink-muted">
              {{ emp.lastLoginAt ? emp.lastLoginAt.slice(0, 10) : t('restricted.employees.neverLoggedIn') }}
            </span>
          </div>

          <div class="flex flex-wrap gap-1.5 border-t border-border-subtle pt-2.5">
            <button
              v-if="emp.canAssign && availablePositions.length"
              type="button"
              class="inline-flex h-7 items-center gap-1 rounded-[5px] border border-border-default bg-surface px-2.5 text-xs font-medium text-ink-primary"
              @click="openActionModal('assign', emp)"
            >
              {{ t('restricted.employees.actions.assign') }}
            </button>
            <button
              v-if="emp.canResend && notificationAvailable"
              type="button"
              :disabled="resendingId === emp.id"
              class="inline-flex h-7 items-center gap-1 rounded-[5px] border border-border-default bg-surface px-2.5 text-xs font-medium text-ink-primary"
              @click="handleResend(emp)"
            >
              {{ t('restricted.employees.actions.resend') }}
            </button>
            <button
              v-if="emp.canPause"
              type="button"
              class="inline-flex h-7 items-center gap-1 rounded-[5px] border border-brass-border bg-brass-bg px-2.5 text-xs font-medium text-brass-ink"
              @click="openActionModal('pause', emp)"
            >
              {{ t('restricted.employees.actions.pause') }}
            </button>
            <button
              v-if="emp.canResume"
              type="button"
              class="inline-flex h-7 items-center gap-1 rounded-[5px] border border-pine-border bg-pine-bg px-2.5 text-xs font-medium text-pine-ink"
              @click="openActionModal('resume', emp)"
            >
              {{ t('restricted.employees.actions.resume') }}
            </button>
            <button
              v-if="emp.canCancel"
              type="button"
              class="inline-flex h-7 items-center gap-1 rounded-[5px] border border-cinnabar-border bg-cinnabar-bg px-2.5 text-xs font-medium text-cinnabar-ink"
              @click="openActionModal('cancel', emp)"
            >
              {{ t('restricted.employees.actions.cancel') }}
            </button>
          </div>
        </article>
      </div>
    </template>

    <!-- 新增员工 Reka UI 对话框 -->
    <DialogRoot v-model:open="createOpen">
      <DialogPortal>
        <DialogOverlay class="fixed inset-0 z-50 bg-[var(--gs-bg-scrim)]" />
        <DialogContent
          class="gs-elev-3 fixed top-1/2 left-1/2 z-50 max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] overflow-y-auto max-w-[460px] -translate-x-1/2 -translate-y-1/2 rounded-[12px] p-6 focus:outline-none"
          data-gs="restricted-create-employee-modal"
        >
          <div class="flex items-start justify-between gap-3">
            <div>
              <DialogTitle class="font-display text-base font-semibold text-ink-primary">
                {{ t('restricted.employees.createModal.title') }}
              </DialogTitle>
              <DialogDescription class="mt-1 text-xs leading-[1.5] text-ink-secondary">
                {{ t('restricted.employees.createModal.desc') }}
              </DialogDescription>
            </div>
            <DialogClose
              class="inline-flex h-7 w-7 items-center justify-center rounded-[6px] text-ink-muted hover:bg-surface-hover hover:text-ink-primary"
              :aria-label="t('common.close')"
            >
              <X class="h-4 w-4" :stroke-width="1.75" />
            </DialogClose>
          </div>

          <form class="mt-4 space-y-3.5" novalidate @submit.prevent="handleCreateSubmit">
            <div v-if="createError" role="alert" class="gs-panel-cinnabar px-3 py-2 text-xs">
              {{ createError }}
            </div>

            <div class="space-y-1">
              <label for="emp-name" class="block text-xs font-medium text-ink-primary">
                {{ t('restricted.employees.createModal.nameLabel') }}
              </label>
              <input
                id="emp-name"
                v-model="createName"
                type="text"
                :placeholder="t('restricted.employees.createModal.namePlaceholder')"
                class="h-9 w-full rounded-[6px] border border-border-default bg-surface px-3 text-sm text-ink-primary"
              />
            </div>

            <div class="space-y-1">
              <label for="emp-email" class="block text-xs font-medium text-ink-primary">
                {{ t('restricted.employees.createModal.emailLabel') }}
              </label>
              <input
                id="emp-email"
                v-model="createEmail"
                type="email"
                :placeholder="t('restricted.employees.createModal.emailPlaceholder')"
                class="h-9 w-full rounded-[6px] border border-border-default bg-surface px-3 text-sm text-ink-primary"
              />
            </div>

            <div class="space-y-1">
              <label for="emp-pos" class="block text-xs font-medium text-ink-primary">
                {{ t('restricted.employees.createModal.positionLabel') }}
              </label>
              <select
                id="emp-pos"
                v-model="createPosition"
                class="h-9 w-full rounded-[6px] border border-border-default bg-surface px-3 text-sm text-ink-primary"
              >
                <option v-for="pos in availablePositions" :key="pos" :value="pos">
                  {{ positionLabel(pos) }}
                </option>
              </select>
            </div>

            <div class="flex justify-end gap-2 border-t border-border-subtle pt-4">
              <button
                type="button"
                class="inline-flex h-9 items-center rounded-[6px] border border-border-default bg-surface px-3.5 text-sm font-medium text-ink-primary hover:bg-surface-hover"
                @click="createOpen = false"
              >
                {{ t('common.cancel') }}
              </button>
              <button
                type="submit"
                :disabled="createMutation.isPending.value"
                class="inline-flex h-9 items-center gap-1.5 rounded-[6px] bg-brand-primary px-4 text-sm font-medium text-on-brand hover:bg-brand-hover disabled:opacity-55"
              >
                <Loader2 v-if="createMutation.isPending.value" class="h-4 w-4 animate-spin" :stroke-width="1.75" />
                <span>{{ t('restricted.employees.createModal.submit') }}</span>
              </button>
            </div>
          </form>
        </DialogContent>
      </DialogPortal>
    </DialogRoot>

    <!-- 成员状态操作 Reka UI 对话框（暂停 / 恢复 / 撤销 / 定岗） -->
    <DialogRoot v-model:open="actionOpen">
      <DialogPortal>
        <DialogOverlay class="fixed inset-0 z-50 bg-[var(--gs-bg-scrim)]" />
        <DialogContent
          class="gs-elev-3 fixed top-1/2 left-1/2 z-50 max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] overflow-y-auto max-w-[440px] -translate-x-1/2 -translate-y-1/2 rounded-[12px] p-6 focus:outline-none"
          data-gs="restricted-employee-action-modal"
        >
          <div class="flex items-start justify-between gap-3">
            <div>
              <DialogTitle class="font-display text-base font-semibold text-ink-primary">
                {{ actionModalTitle }}
              </DialogTitle>
              <DialogDescription class="mt-1 text-xs leading-[1.5] text-ink-secondary">
                {{ targetEmployee?.email }} · {{ actionModalDesc }}
              </DialogDescription>
            </div>
            <DialogClose
              class="inline-flex h-7 w-7 items-center justify-center rounded-[6px] text-ink-muted hover:bg-surface-hover hover:text-ink-primary"
              :aria-label="t('common.close')"
            >
              <X class="h-4 w-4" :stroke-width="1.75" />
            </DialogClose>
          </div>

          <form class="mt-4 space-y-3.5" novalidate @submit.prevent="handleActionSubmit">
            <div v-if="actionError" role="alert" class="gs-panel-cinnabar px-3 py-2 text-xs">
              {{ actionError }}
            </div>

            <template v-if="actionKind === 'assign'">
              <div class="space-y-1">
                <label for="assign-name" class="block text-xs font-medium text-ink-primary">
                  {{ t('restricted.employees.actionModal.nameLabel') }}
                </label>
                <input
                  id="assign-name"
                  v-model="assignName"
                  type="text"
                  class="h-9 w-full rounded-[6px] border border-border-default bg-surface px-3 text-sm text-ink-primary"
                />
              </div>

              <div class="space-y-1">
                <label for="assign-pos" class="block text-xs font-medium text-ink-primary">
                  {{ t('restricted.employees.actionModal.positionLabel') }}
                </label>
                <select
                  id="assign-pos"
                  v-model="assignPosition"
                  class="h-9 w-full rounded-[6px] border border-border-default bg-surface px-3 text-sm text-ink-primary"
                >
                  <option v-for="pos in availablePositions" :key="pos" :value="pos">
                    {{ positionLabel(pos) }}
                  </option>
                </select>
              </div>
            </template>

            <div v-if="actionKind !== 'cancel'" class="space-y-1">
              <label for="action-reason" class="block text-xs font-medium text-ink-primary">
                {{ t('restricted.employees.actionModal.reasonLabel') }}
              </label>
              <input
                id="action-reason"
                v-model="actionReason"
                type="text"
                :placeholder="t('restricted.employees.actionModal.reasonPlaceholder')"
                class="h-9 w-full rounded-[6px] border border-border-default bg-surface px-3 text-sm text-ink-primary"
              />
            </div>

            <div class="flex justify-end gap-2 border-t border-border-subtle pt-4">
              <button
                type="button"
                class="inline-flex h-9 items-center rounded-[6px] border border-border-default bg-surface px-3.5 text-sm font-medium text-ink-primary hover:bg-surface-hover"
                @click="actionOpen = false"
              >
                {{ t('common.cancel') }}
              </button>
              <button
                type="submit"
                :disabled="actionMutation.isPending.value"
                class="inline-flex h-9 items-center gap-1.5 rounded-[6px] px-4 text-sm font-medium transition-colors disabled:opacity-55"
                :class="
                  actionKind === 'cancel' || actionKind === 'pause'
                    ? 'bg-danger-solid text-on-danger hover:bg-danger-solid-hover'
                    : 'bg-brand-primary text-on-brand hover:bg-brand-hover'
                "
              >
                <Loader2 v-if="actionMutation.isPending.value" class="h-4 w-4 animate-spin" :stroke-width="1.75" />
                <span>{{ t('common.confirm') }}</span>
              </button>
            </div>
          </form>
        </DialogContent>
      </DialogPortal>
    </DialogRoot>
  </section>
</template>
