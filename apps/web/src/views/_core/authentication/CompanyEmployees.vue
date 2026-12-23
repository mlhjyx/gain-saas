<script setup lang="ts">
import type { Employee, EmployeeAction, EmployeeDirectory, EmployeePosition, EmployeeReceipt } from '#/api/employees';

import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';

import { formatDateTime } from '@gain-saas/shared';

import { getEmployees, updateEmployee } from '#/api/employees';
import { $t } from '#/locales';
import { newAttemptId } from '#/utils/attempt-id';

const emit = defineEmits<{ denied: [] }>();
const t = (key: string) => $t(`gainos.employees.${key}`);
const directory = shallowRef<EmployeeDirectory>();
const loading = ref(false);
const submitting = ref(false);
const busy = computed(() => loading.value || submitting.value);
const notice = ref('');
const error = ref('');
const dialog = ref<HTMLDialogElement>();
const target = shallowRef<Employee>();
const reason = ref('');
const assigning = ref(false);
const statusChange = computed(() => assigning.value ? 'assign' : target.value && statusAction(target.value));
const assignmentPositions: EmployeePosition[] = ['sales', 'supervisor', 'admin'];
const statusOnly = computed(() => directory.value?.statusOnly === true);
const name = ref('');
const email = ref('');
const position = ref<EmployeePosition | ''>('');
const validation = ref('');
const retry = shallowRef<EmployeeAction>();
const seatKeys = ['limit', 'used', 'reserved', 'available'] as const;
const noSeat = computed(() => {
  const seats = directory.value?.seats;
  if (seats?.limit == null || seats.available == null) return 'unconfirmed';
  if (seats.available <= 0) return 'full';
  return directory.value?.positions.length ? '' : 'noPositions';
});
const canAdd = computed(() => !statusOnly.value && !busy.value && !retry.value && !noSeat.value);
let closed = false;
onBeforeUnmount(() => { closed = true; });
onMounted(refresh);

function accountStatus(value: string) {
  return t(['active', 'pending_activation', 'disabled'].includes(value) ? `account.${value}` : 'unknown');
}

function statusAction(employee: Employee): 'pause' | 'resume' | undefined {
  if (typeof employee.statusVersion !== 'string' || !employee.statusVersion.trim()) return;
  if (employee.status === 'active' && employee.canPause === true) return 'pause';
  if (employee.status === 'paused' && !employee.needsAssignment && employee.canResume === true) return 'resume';
}

function canAssign(employee: Employee) {
  return employee.canAssign === true && employee.needsAssignment === true &&
    (employee.status === 'paused' || employee.status === 'active') &&
    typeof employee.statusVersion === 'string' && !!employee.statusVersion.trim();
}

function roleLabel(employee: Employee) {
  return employee.needsAssignment === true ? t('needsAssignment') : $t(`gainos.companyWelcome.${employee.position}`);
}

function deliveryStatus({ notification }: Employee) {
  // A missing or unrecognized delivery result must not enable a second send.
  return notification && ['sent', 'failed', 'unavailable', 'none'].includes(notification)
    ? notification : 'pending';
}

function errorResponse(reason: unknown) {
  return (reason as { response?: { status: number; data?: { error?: { code?: string } } } })?.response;
}

async function refresh() {
  if (closed || loading.value) return;
  loading.value = true;
  notice.value = '';
  try {
    directory.value = await getEmployees();
    const attempt = retry.value;
    if (attempt?.action === 'resend' && directory.value.employees.some(employee =>
      employee.id === attempt.id && employee.status === 'pending_activation' && deliveryStatus(employee) === 'pending'
    )) {
      // Even if the POST response was lost, the directory now shows an unresolved send.
      retry.value = undefined;
      error.value = '';
    }
  } catch (reason) {
    directory.value = undefined;
    if (errorResponse(reason)?.status === 403) emit('denied');
  } finally {
    loading.value = false;
  }
}

async function openForm(employee?: Employee, assign = false) {
  assigning.value = assign;
  target.value = employee;
  validation.value = name.value = email.value = reason.value = '';
  const positions = directory.value!.positions;
  if (assign) {
    name.value = employee?.name ?? '';
    position.value = '';
  } else {
    position.value = positions.includes('sales') ? 'sales' : positions[0] ?? 'sales';
  }
  await nextTick();
  dialog.value?.showModal();
}

function clearClosedForm() {
  // The previous close event can arrive after a new dialog has already opened.
  if (dialog.value?.open) return;
  name.value = email.value = reason.value = validation.value = '';
  target.value = undefined;
  assigning.value = false;
  position.value = '';
}

function submit() {
  if (busy.value || retry.value) return;
  const fullName = name.value.trim();
  if ((!target.value || assigning.value) && (!fullName || fullName.length > 80 || /[\p{Cc}\p{Cf}]/u.test(fullName))) {
    validation.value = 'badName';
    return;
  }
  if (target.value) {
    const { id, statusVersion } = target.value;
    const action = statusChange.value;
    if (action) {
      const detail = reason.value.trim();
      if (!detail || detail.length > 200 || /[\p{Cc}\p{Cf}]/u.test(detail)) {
        validation.value = 'badReason';
        return;
      }
      if (action === 'assign') {
        if (!canAssign(target.value)) return;
        if (!position.value || !assignmentPositions.includes(position.value)) {
          validation.value = 'choosePosition';
          return;
        }
        void perform({ action, id, statusVersion, reason: detail, requestId: newAttemptId(), name: fullName, position: position.value });
      } else {
        void perform({ action, id, statusVersion, reason: detail, requestId: newAttemptId() });
      }
    } else if (!statusOnly.value && target.value.status === 'pending_activation' && target.value.canCancel) {
      void perform({ action: 'cancel', id, requestId: newAttemptId() });
    }
    return;
  }
  if (!canAdd.value || !position.value || !directory.value?.positions.includes(position.value)) return;
  const address = email.value.trim();
  if (address.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
    validation.value = 'badEmail';
  } else {
    void perform({ action: 'create', requestId: newAttemptId(), name: fullName, email: address, position: position.value });
  }
}

const failures: Record<string, string> = {
  SEAT_LIMIT_REACHED: 'lostSeat',
  SEATS_UNCONFIRMED: 'unconfirmed',
  EMPLOYMENT_CONFLICT: 'conflict',
  EMPLOYEE_CHANGED: 'changed',
  LAST_ADMIN: 'lastAdmin',
  REQUEST_CONFLICT: 'requestConflict',
  VERIFICATION_UNAVAILABLE: 'unavailable',
  VALIDATION_ERROR: 'invalid',
  RATE_LIMITED: 'rate',
};

async function perform(input: EmployeeAction) {
  if (closed || busy.value) return;
  submitting.value = true;
  notice.value = error.value = '';
  let receipt: EmployeeReceipt | undefined;
  try {
    receipt = await updateEmployee(input);
    retry.value = undefined;
  } catch (reason) {
    const response = errorResponse(reason);
    if (response?.status === 403 || response?.status === 401) {
      emit('denied');
      return;
    }
    const code = response?.data?.error?.code ?? '';
    const failure = input.action === 'resume' && (code === 'SEATS_UNCONFIRMED' || code === 'SEAT_LIMIT_REACHED')
      ? 'resumeSeats' : failures[code];
    // Never mint a new operation ID after a timeout, lost response or invalid receipt.
    retry.value = failure ? undefined : input;
    error.value = failure ?? 'uncertain';
  } finally {
    submitting.value = false;
    dialog.value?.close();
    clearClosedForm();
  }
  await refresh();
  if (receipt) {
    const row = directory.value?.employees.find(employee => employee.id === receipt.id);
    if (input.action === 'cancel') notice.value = 'cancelled';
    else if (input.action === 'assign') {
      // A valid replayed receipt is historical. Confirm the latest name and role before showing success.
      if (row && !row.needsAssignment && row.position === input.position && row.name === input.name) {
        notice.value = row.status === 'paused' ? 'assignPaused' : 'assignDone';
      } else if (directory.value) {
        error.value = 'changed';
      }
    } else if (input.action === 'pause' || input.action === 'resume') {
      // A replayed receipt may describe an older change than the current directory.
      if (!directory.value || row?.status === (input.action === 'pause' ? 'paused' : 'active')) {
        notice.value = `${input.action}Done`;
      } else {
        error.value = 'changed';
      }
    } else if (!directory.value || row?.notification === receipt.notification) {
      notice.value = `${input.action}.${receipt.notification}`;
    }
  }
}
</script>

<template>
  <section class="employees" aria-labelledby="employees-title">
    <header>
      <h2 id="employees-title">{{ t('title') }}</h2>
      <div class="actions">
        <button id="employee-refresh" type="button" :disabled="busy" @click="refresh">{{ t('refresh') }}</button>
        <button v-if="directory && !statusOnly" id="employee-add" type="button" class="primary" :disabled="!canAdd" @click="openForm()">
          <span aria-hidden="true">＋</span> {{ t('add') }}
        </button>
      </div>
    </header>
    <p v-if="notice" id="employee-notice" role="status">{{ t(notice) }}</p>
    <div v-if="error" id="employee-error" role="alert">
      {{ t(error) }}
      <button v-if="retry" id="employee-retry" :disabled="busy" type="button" @click="perform(retry)">
        {{ t('retry') }}
      </button>
    </div>
    <p v-if="loading" role="status">{{ t('loading') }}</p>
    <p v-else-if="!directory" role="alert">{{ t('loadFailed') }}</p>
    <template v-if="directory">
      <dl v-if="!statusOnly" class="seats">
        <div v-for="key in seatKeys" :key="key">
          <dt>{{ t(key) }}</dt>
          <dd :id="`employee-seats-${key}`">{{ directory.seats[key] ?? t('unknown') }}</dd>
        </div>
      </dl>
      <p v-if="!statusOnly && noSeat && error !== noSeat" class="hint">{{ t(noSeat) }}</p>
      <p v-if="!statusOnly && !directory.notificationAvailable" class="hint">{{ t('notificationsOff') }}</p>
      <div class="roster">
        <h3>{{ t('list') }} <span>{{ directory.employees.length }}</span></h3>
        <table id="employee-list" :aria-label="t('list')" :aria-busy="busy">
          <thead>
            <tr>
              <th scope="col">{{ t('employee') }}</th>
              <th scope="col">{{ t('position') }}</th>
              <th scope="col">{{ t('status') }}</th>
              <th scope="col">{{ t('signIn') }}</th>
              <th scope="col">{{ t('lastLogin') }}</th>
              <th scope="col">{{ t('actions') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="employee in directory.employees" :key="employee.id" :data-employee-id="employee.id">
              <th scope="row">
                {{ employee.name || t('unnamed') }}
                <small>{{ employee.email }}</small>
              </th>
              <td :data-label="t('position')">{{ roleLabel(employee) }}</td>
              <td :data-label="t('status')">
                <span class="badge" :class="employee.status">
                  {{ t(['active', 'pending_activation', 'paused'].includes(employee.status) ? employee.status : 'unknown') }}
                </span>
              </td>
              <td :data-label="t('signIn')">
                <div>
                  {{ accountStatus(employee.accountStatus) }}
                  <small v-if="!statusOnly && employee.status === 'pending_activation'" class="employee-delivery">
                    {{ t(`delivery.${deliveryStatus(employee)}`) }}
                  </small>
                </div>
              </td>
              <td :data-label="t('lastLogin')">{{ formatDateTime(employee.lastLoginAt) || t('noLogin') }}</td>
              <td>
                <div v-if="!statusOnly && employee.status === 'pending_activation' && (employee.canCancel || employee.canResend || deliveryStatus(employee) === 'pending')" class="actions">
                  <button
                    v-if="deliveryStatus(employee) === 'pending'"
                    class="employee-check" type="button" :disabled="busy"
                    @click="refresh"
                  >{{ t('checkDelivery') }}</button>
                  <button
                    v-else-if="employee.canResend && directory.notificationAvailable"
                    class="employee-resend" type="button"
                    :disabled="busy || !!retry"
                    @click="perform({ action: 'resend', id: employee.id, requestId: newAttemptId() })"
                  >{{ t('resendAction') }}</button>
                  <button
                    v-if="employee.canCancel" class="employee-cancel" type="button"
                    :disabled="busy || !!retry" @click="openForm(employee)"
                  >{{ t('cancel') }}</button>
                </div>
                <div v-else-if="statusAction(employee) || canAssign(employee)" class="actions">
                  <button
                    v-if="canAssign(employee)" class="employee-assign" type="button"
                    :disabled="busy || !!retry" @click="openForm(employee, true)"
                  >{{ t('assign') }}</button>
                  <button
                    v-if="statusAction(employee)"
                    :class="`employee-${statusAction(employee)}`" type="button"
                    :disabled="busy || !!retry" @click="openForm(employee)"
                  >{{ t(employee.status === 'active' ? 'pause' : 'resume') }}</button>
                </div>
                <span v-else class="empty">—</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
    <dialog ref="dialog" aria-labelledby="employee-dialog-title" @cancel="submitting && $event.preventDefault()"
      @close="clearClosedForm">
      <form novalidate autocomplete="off" @submit.prevent="submit" @input="validation = ''">
        <h3 id="employee-dialog-title">{{ t(statusChange ?? (target ? 'cancel' : 'add')) }}</h3>
        <template v-if="target">
          <strong>{{ target.name || t('unnamed') }} · {{ target.email }}</strong>
          <span v-if="statusChange">{{ t('position') }} · {{ roleLabel(target) }}</span>
          <p>{{ t(`${statusChange ?? 'cancel'}Hint`) }}</p>
        </template>
        <template v-if="!target || assigning">
          <label>{{ t('name') }}
            <input id="employee-name" v-model="name" required maxlength="80" :disabled="submitting" />
          </label>
          <label v-if="!target">{{ t('email') }}
            <input id="employee-email" v-model="email" type="email" required maxlength="254" :disabled="submitting" />
          </label>
          <label>{{ t('position') }}
            <select id="employee-position" v-model="position" required :disabled="submitting">
              <option v-if="assigning" disabled value="">{{ t('choosePosition') }}</option>
              <option v-for="role in assigning ? assignmentPositions : directory?.positions" :key="role" :value="role">{{ $t(`gainos.companyWelcome.${role}`) }}</option>
            </select>
          </label>
          <p v-if="!target">{{ t(directory?.notificationAvailable ? 'reserveHint' : 'reserveWithoutMail') }}</p>
        </template>
        <label v-if="statusChange">{{ t('reason') }}
          <input id="employee-reason" v-model="reason" required maxlength="200" :disabled="submitting" />
        </label>
        <p v-if="validation" role="alert">{{ t(validation) }}</p>
        <div class="actions">
          <button type="button" :disabled="submitting" @click="dialog?.close()">{{ t('back') }}</button>
          <button :id="target ? 'employee-confirm' : 'employee-submit'" :class="target && (!statusChange || statusChange === 'pause') ? 'danger' : 'primary'" type="submit" :disabled="submitting">
            {{ t(submitting ? 'submitting' : statusChange ? `${statusChange}Confirm` : target ? 'confirm' : 'add') }}
          </button>
        </div>
      </form>
    </dialog>
  </section>
</template>

<style scoped src="./company-employees.css"></style>
