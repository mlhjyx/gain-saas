<script setup lang="ts">
import type { Employee, EmployeeAction, EmployeeDirectory, EmployeePosition } from '#/api/employees';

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
const name = ref('');
const email = ref('');
const position = ref<EmployeePosition>('sales');
const validation = ref('');
const retry = shallowRef<EmployeeAction>();
// A pending receipt means delivery may already be in progress. Query the original
// operation for this employee instead of dispatching another notification.
const pending = ref(new Map<string, EmployeeAction>());
const seatKeys = ['limit', 'used', 'reserved', 'available'] as const;
const noSeat = computed(() => {
  const seats = directory.value?.seats;
  if (seats?.limit == null || seats.available == null) return 'unconfirmed';
  if (seats.available <= 0) return 'full';
  return directory.value?.positions.length ? '' : 'noPositions';
});
const canAdd = computed(() => !busy.value && !retry.value && !noSeat.value);
let closed = false;
onBeforeUnmount(() => { closed = true; });
onMounted(refresh);

function accountStatus(value: string) {
  return t(['active', 'pending_activation', 'disabled'].includes(value) ? `account.${value}` : 'unknown');
}

function errorResponse(reason: unknown) {
  return (reason as { response?: { status: number; data?: { error?: { code?: string } } } })?.response;
}

async function refresh() {
  if (closed || loading.value) return;
  loading.value = true;
  try {
    directory.value = await getEmployees();
  } catch (reason) {
    directory.value = undefined;
    if (errorResponse(reason)?.status === 403) emit('denied');
  } finally {
    loading.value = false;
  }
}

async function openForm(employee?: Employee) {
  target.value = employee;
  validation.value = name.value = email.value = '';
  const positions = directory.value!.positions;
  position.value = positions.includes('sales') ? 'sales' : positions[0] ?? 'sales';
  await nextTick();
  dialog.value?.showModal();
}

function submit() {
  if (busy.value || retry.value) return;
  if (target.value) {
    void perform({ action: 'cancel', id: target.value.id, requestId: newAttemptId() });
    return;
  }
  if (!canAdd.value || !directory.value?.positions.includes(position.value)) return;
  const fullName = name.value.trim();
  const address = email.value.trim();
  if (!fullName || fullName.length > 80 || /[\p{Cc}\p{Cf}]/u.test(fullName)) {
    validation.value = 'badName';
  } else if (address.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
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
  REQUEST_CONFLICT: 'requestConflict',
  VERIFICATION_UNAVAILABLE: 'unavailable',
  VALIDATION_ERROR: 'invalid',
  RATE_LIMITED: 'rate',
};

async function perform(input: EmployeeAction) {
  if (closed || busy.value) return;
  submitting.value = true;
  notice.value = error.value = '';
  try {
    const receipt = await updateEmployee(input);
    if (receipt.notification === 'pending') pending.value.set(receipt.id, input);
    else pending.value.delete(receipt.id);
    notice.value = input.action === 'cancel' ? 'cancelled' : `${input.action}.${receipt.notification}`;
    retry.value = undefined;
  } catch (reason) {
    const response = errorResponse(reason);
    if (response?.status === 403 || response?.status === 401) {
      emit('denied');
      return;
    }
    const failure = failures[response?.data?.error?.code ?? ''];
    // Never mint a new operation ID after a timeout, lost response or invalid receipt.
    retry.value = failure ? undefined : input;
    error.value = failure ?? 'uncertain';
  } finally {
    submitting.value = false;
    dialog.value?.close();
    name.value = email.value = '';
    target.value = undefined;
  }
  await refresh();
}
</script>

<template>
  <section class="employees" aria-labelledby="employees-title">
    <header>
      <h2 id="employees-title">{{ t('title') }}</h2>
      <div class="actions">
        <button id="employee-refresh" type="button" :disabled="busy" @click="refresh">{{ t('refresh') }}</button>
        <button id="employee-add" type="button" class="primary" :disabled="!canAdd" @click="openForm()">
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
      <dl class="seats">
        <div v-for="key in seatKeys" :key="key">
          <dt>{{ t(key) }}</dt>
          <dd :id="`employee-seats-${key}`">{{ directory.seats[key] ?? t('unknown') }}</dd>
        </div>
      </dl>
      <p v-if="noSeat && error !== noSeat" class="hint">{{ t(noSeat) }}</p>
      <p v-if="!directory.notificationAvailable" class="hint">{{ t('notificationsOff') }}</p>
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
              <td :data-label="t('position')">{{ $t(`gainos.companyWelcome.${employee.position}`) }}</td>
              <td :data-label="t('status')">
                <span class="badge" :class="employee.status">
                  {{ t(['active', 'pending_activation', 'paused'].includes(employee.status) ? employee.status : 'unknown') }}
                </span>
              </td>
              <td :data-label="t('signIn')">{{ accountStatus(employee.accountStatus) }}</td>
              <td :data-label="t('lastLogin')">{{ formatDateTime(employee.lastLoginAt) || t('noLogin') }}</td>
              <td>
                <div v-if="employee.status === 'pending_activation' && (employee.canCancel || employee.canResend)" class="actions">
                  <button
                    v-if="pending.has(employee.id)"
                    class="employee-check" type="button" :disabled="busy || !!retry"
                    @click="perform(pending.get(employee.id)!)"
                  >{{ t('checkDelivery') }}</button>
                  <button
                    v-else-if="employee.canResend"
                    class="employee-resend" type="button"
                    :disabled="busy || !!retry || !directory.notificationAvailable"
                    @click="perform({ action: 'resend', id: employee.id, requestId: newAttemptId() })"
                  >{{ t('resendAction') }}</button>
                  <button
                    v-if="employee.canCancel" class="employee-cancel" type="button"
                    :disabled="busy || !!retry" @click="openForm(employee)"
                  >{{ t('cancel') }}</button>
                </div>
                <span v-else class="empty">—</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
    <dialog ref="dialog" aria-labelledby="employee-dialog-title" @cancel="submitting && $event.preventDefault()"
      @close="name = email = validation = ''; target = undefined">
      <form novalidate autocomplete="off" @submit.prevent="submit" @input="validation = ''">
        <h3 id="employee-dialog-title">{{ t(target ? 'cancel' : 'add') }}</h3>
        <template v-if="target">
          <strong>{{ target.name || t('unnamed') }} · {{ target.email }}</strong>
          <p>{{ t('cancelHint') }}</p>
        </template>
        <template v-else>
          <label>{{ t('name') }}
            <input id="employee-name" v-model="name" required maxlength="80" :disabled="submitting" />
          </label>
          <label>{{ t('email') }}
            <input id="employee-email" v-model="email" type="email" required maxlength="254" :disabled="submitting" />
          </label>
          <label>{{ t('position') }}
            <select id="employee-position" v-model="position" required :disabled="submitting">
              <option v-for="role in directory?.positions" :key="role" :value="role">{{ $t(`gainos.companyWelcome.${role}`) }}</option>
            </select>
          </label>
          <p>{{ t(directory?.notificationAvailable ? 'reserveHint' : 'reserveWithoutMail') }}</p>
          <p v-if="validation" role="alert">{{ t(validation) }}</p>
        </template>
        <div class="actions">
          <button type="button" :disabled="submitting" @click="dialog?.close()">{{ t('back') }}</button>
          <button :id="target ? 'employee-confirm' : 'employee-submit'" :class="target ? 'danger' : 'primary'" type="submit" :disabled="submitting">
            {{ t(submitting ? 'submitting' : target ? 'confirm' : 'add') }}
          </button>
        </div>
      </form>
    </dialog>
  </section>
</template>

<style scoped src="./company-employees.css"></style>
