<script setup lang="ts">
import type { EmployeeProject, EmployeeProjects } from '#/api/employee-projects';

import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';

import { getEmployeeProjects, updateEmployeeProject } from '#/api/employee-projects';
import { $t } from '#/locales';
import { newAttemptId } from '#/utils/attempt-id';
import { label, tr } from '#/views/purchases/labels';

const props = defineProps<{ position: EmployeeProjects['position'] }>();
const page = shallowRef<EmployeeProjects>();
const editing = shallowRef<EmployeeProject>();
const draft = ref('');
const busy = ref(false);
const notice = ref<'changed' | 'saved' | 'uncertain'>();
const singleLine = computed(() => !/[\u0000-\u001f\u007f]/u.test(draft.value.trim()));
const valid = computed(() => singleLine.value && draft.value.trim().length > 0 && draft.value.trim().length <= 500);
const cursor = ref<string>();
let closed = false;
let saving = false;
let readVersion = 0;
let editScope: EmployeeProjects['scope'] | undefined;

function edit(row?: EmployeeProject) {
  editScope = row ? page.value?.scope : undefined;
  editing.value = row;
  draft.value = row?.nextStep ?? '';
  notice.value = undefined;
}

async function read(after?: string) {
  // Hiding or refocusing invalidates every older response, including its
  // error and cleanup paths. Only the latest visible read may restore the UI.
  const version = ++readVersion;
  page.value = undefined;
  busy.value = true;
  cursor.value = after;
  if (document.hidden) return;
  try {
    const result = await getEmployeeProjects(props.position, after);
    if (closed || version !== readVersion || document.hidden) return;
    const target = editing.value;
    // Keep an unsaved draft on focus only if the same version is still editable.
    if (target && (editScope !== result.scope || !result.items.some(row =>
      row.id === target.id && row.version === target.version && row.canEdit === true
    ))) {
      edit();
      notice.value = 'changed';
    }
    page.value = result;
    return result;
  } catch {
    if (closed || version !== readVersion) return;
    cursor.value = undefined;
    edit();
  } finally {
    if (!closed && version === readVersion) busy.value = false;
  }
}

function stillVisible(result: EmployeeProjects) {
  return !closed && !document.hidden && page.value === result;
}

async function save() {
  const row = editing.value;
  if (closed || busy.value || document.hidden || row?.canEdit !== true || !valid.value) return;
  const nextStep = draft.value.trim();
  const { id: projectId, version } = row;
  saving = true;
  busy.value = true;
  page.value = undefined;
  edit();
  let savedVersion: number | undefined;
  try {
    const receipt = await updateEmployeeProject({ projectId, version, nextStep, commandId: newAttemptId() });
    savedVersion = receipt.version;
  } catch (error) {
    const status = (error as { response?: { status?: number } })?.response?.status;
    notice.value = status === 409 || status === 403 ? 'changed' : 'uncertain';
  }
  saving = false;
  // A receipt alone does not establish current access or the latest value.
  if (closed) return;
  const latest = await read(cursor.value);
  if (savedVersion && latest && stillVisible(latest)) {
    notice.value = latest.items.some(item =>
      item.id === projectId && item.version === savedVersion && item.nextStep === nextStep
    ) ? 'saved' : 'changed';
  }
}

function load(after?: string) {
  if (closed || saving) return;
  notice.value = undefined;
  void read(after);
}

function refresh() {
  load(cursor.value);
}

onMounted(() => {
  refresh();
  window.addEventListener('focus', refresh);
  document.addEventListener('visibilitychange', refresh);
});
onBeforeUnmount(() => {
  closed = true;
  window.removeEventListener('focus', refresh);
  document.removeEventListener('visibilitychange', refresh);
});
</script>

<template>
  <section v-if="page" id="employee-projects" aria-labelledby="employee-projects-title">
    <header>
      <div>
        <h3 id="employee-projects-title">{{ tr('采购项目', 'Purchase projects') }} · {{ page.total }}</h3>
        <span v-if="page.scope === 'self'">
          {{ page.position === 'supervisor'
            ? tr('我负责的项目及本部门内我协作的项目', 'My projects and my collaborations within my department')
            : tr('我负责或协作的项目', 'Projects I own or collaborate on') }}
        </span>
        <span v-else-if="page.scope === 'department'">
          {{ page.position === 'supervisor'
            ? tr('本部门项目', 'Projects in my department')
            : tr('部门项目及我协作的项目', 'Department projects and my collaborations') }}
        </span>
        <span v-else>{{ tr('企业项目', 'Company projects') }}</span>
      </div>
      <button type="button" :disabled="!!editing" @click="refresh">{{ $t('gainos.employees.refresh') }}</button>
    </header>
    <p v-if="notice === 'saved'" role="status">{{ tr('下一步已更新。', 'Next step updated.') }}</p>
    <p v-else-if="notice === 'changed'" role="alert">
      {{ tr('项目或权限已变化，请核对最新内容。', 'The project or your access changed. Check the latest details.') }}
    </p>
    <p v-else-if="notice === 'uncertain'" role="alert">
      {{ tr('未能确认保存结果，请先核对最新内容。', 'Save unconfirmed. Check the latest details first.') }}
    </p>
    <p v-if="!page.items.length">{{ tr('暂无可查看的采购项目。', 'No purchase projects to show.') }}</p>
    <article v-for="row in page.items" :key="row.id">
      <header>
        <h4>{{ row.title }}</h4>
        <span class="state">{{ label(row.state) }}</span>
      </header>
      <form v-if="editing?.id === row.id" autocomplete="off" @submit.prevent="save">
        <label>
          {{ tr('下一步', 'Next step') }}
          <textarea v-model="draft" rows="3" maxlength="500" required />
        </label>
        <p v-if="!singleLine" role="alert">{{ tr('请用一行文字填写下一步。', 'Enter the next step on one line.') }}</p>
        <footer>
          <span>{{ draft.length }} / 500</span>
          <button type="button" @click="edit()">{{ tr('取消', 'Cancel') }}</button>
          <button class="primary" type="submit" :disabled="!valid">{{ tr('保存', 'Save') }}</button>
        </footer>
      </form>
      <template v-else>
        <p class="step">{{ tr('下一步', 'Next step') }} · {{ row.nextStep || tr('待补充', 'Missing') }}</p>
        <button v-if="row.canEdit === true" type="button" :disabled="!!editing" @click="edit(row)">
          {{ tr('编辑下一步', 'Edit next step') }}
        </button>
      </template>
    </article>
    <footer v-if="cursor || page.nextCursor">
      <button v-if="cursor" type="button" :disabled="!!editing" @click="load()">{{ tr('首页', 'First page') }}</button>
      <button v-if="page.nextCursor" type="button" :disabled="!!editing" @click="load(page.nextCursor)">
        {{ tr('下一页', 'Next page') }}
      </button>
    </footer>
  </section>
  <p v-else-if="!busy">{{ $t('gainos.companyWelcome.pending') }}</p>
</template>

<style scoped>
section { font-size: 14px; overflow-wrap: anywhere; }
header, footer { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
header { justify-content: space-between; }
footer { justify-content: flex-end; }
h3, h4, p { margin: 0; }
h3 { font-size: 19px; font-weight: 650; }
h4 { font-size: 16px; font-weight: 600; }
span, p { color: var(--gs-fg-muted); }
p { margin-block: 10px; }
[role=status] { color: var(--gs-success-fg); }
[role=alert] { color: var(--gs-danger-fg); }
article { margin-block: 16px; padding-top: 16px; border-top: 1px solid var(--gs-border); }
.state { background: var(--gs-surface-2); padding: 3px 8px; border-radius: 6px; }
.step { white-space: pre-wrap; }
label { display: grid; gap: 6px; margin-block: 10px; }
button, textarea {
  padding: 8px 12px;
  color: var(--gs-fg);
  background: var(--gs-surface);
  border: 1px solid var(--gs-border-strong);
  border-radius: 8px;
}
textarea { width: 100%; min-width: 0; resize: vertical; font-size: 16px; }
button { cursor: pointer; min-height: 40px; font-weight: 550; }
button:hover:not(:disabled) { border-color: currentColor; }
button:disabled { cursor: not-allowed; opacity: .55; }
.primary { background: var(--gs-accent-cta); color: var(--gs-accent-cta-fg); border-color: transparent; }
:is(button, textarea):focus-visible { outline: 2px solid var(--gs-accent-fg); outline-offset: 2px; }
</style>
