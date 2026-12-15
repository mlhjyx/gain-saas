<script setup lang="ts">
import { computed, ref } from 'vue';
import { Alert, Button, Input, Modal } from 'ant-design-vue';
import { failureText, gainosApi } from '#/api/gainos';
import { $t } from '#/locales';

const props = defineProps<{ companyId: string }>();
const emit = defineEmits<{ saved: [] }>();
const open = ref(false);
const busy = ref(false);
const error = ref('');
const version = ref<number>();
const rows = ref<{ key: number; id?: string; original?: string; name: string }[]>([]);
let nextKey = 0;
const names = computed(() => rows.value.map(row => row.name.trim()));
const invalid = computed(() => names.value.length > 20 ||
  names.value.some(name => !name || name.length > 120) ||
  new Set(names.value.map(name => name.toLowerCase())).size !== names.value.length);

function add() {
  rows.value.push({ key: nextKey++, name: '' });
}

async function edit() {
  busy.value = true;
  error.value = '';
  try {
    // Read the version first so a concurrent edit cannot pair old products with a newer version.
    const company = await gainosApi.companyDetail(props.companyId);
    const offerings = await gainosApi.companyOfferings(props.companyId);
    if (company.id !== props.companyId || !company.version || !Array.isArray(offerings)) {
      error.value = $t('gainos.companies.productsReload');
      return;
    }
    version.value = company.version;
    const hasSelection = offerings.some(item => typeof item.attributes?.selectedByUser === 'boolean');
    rows.value = offerings.filter(item => !hasSelection || item.attributes?.selectedByUser === true)
      .map(item => ({ key: nextKey++, id: item.id, original: item.name, name: item.name }));
    if (!rows.value.length) add();
    open.value = true;
  } catch (err) {
    error.value = failureText(err).title;
  } finally {
    busy.value = false;
  }
}

async function save() {
  if (busy.value || !version.value || invalid.value) return;
  busy.value = true;
  error.value = '';
  try {
    const products = rows.value.map(row => row.id && row.name.trim() === row.original
      ? 'offering:' + row.id : row.name.trim());
    await gainosApi.updateCompanyProducts(props.companyId, version.value, products);
    open.value = false;
    emit('saved');
  } catch (err) {
    error.value = (err as { response?: { status?: number } })?.response?.status === 409
      ? $t('gainos.companies.productsReload') : failureText(err).title;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Button data-gs="edit-products" :loading="busy && !open" @click="edit">{{ $t('gainos.companies.editProducts') }}</Button>
  <Alert v-if="!open && error" type="error" :message="error" />
  <Modal :open="open" :title="$t('gainos.companies.editProducts')" :confirm-loading="busy"
    :ok-button-props="{ disabled: invalid }" :cancel-button-props="{ disabled: busy }"
    :closable="!busy" :mask-closable="false" @cancel="!busy && (open = false)" @ok="save">
    <div class="grid gap-3">
      <p>{{ $t('gainos.companies.productsHint') }}</p>
      <div v-for="(row, index) in rows" :key="row.key" class="flex gap-2">
        <Input v-model:value="row.name" :maxlength="120" :disabled="busy"
          :aria-label="$t('gainos.companies.productNumber', { index: index + 1 })" />
        <Button danger :disabled="busy" @click="rows.splice(index, 1)">{{ $t('gainos.companies.removeProduct') }}</Button>
      </div>
      <Button :disabled="busy || rows.length >= 20" @click="add">{{ $t('gainos.companies.addProduct') }}</Button>
      <Alert v-if="!rows.length" type="warning" :message="$t('gainos.companies.clearProducts')" />
      <Alert v-if="invalid" type="warning" :message="$t('gainos.companies.invalidProducts')" />
      <Alert v-if="error" type="error" :message="error" />
    </div>
  </Modal>
</template>
