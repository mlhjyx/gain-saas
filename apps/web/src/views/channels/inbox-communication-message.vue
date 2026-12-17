<script setup lang="ts">
import type { Row } from './inbox-communication';

import { Button } from 'ant-design-vue';
import { $t } from '#/locales';
import { reason } from './inbox-communication';

defineProps<{ row: Row; original: string }>();
defineEmits<{ retry: []; refresh: []; expand: [] }>();
</script>

<template>
  <div class="whitespace-pre-wrap break-words" dir="auto">{{ row.translation || original }}</div>
  <template v-if="row.translation">
    <Button size="small" type="link" :aria-expanded="!!row.expanded" @click="$emit('expand')">
      {{ $t(row.expanded ? 'communicationChat.hide' : 'communicationChat.original') }}
    </Button>
    <div v-if="row.expanded" class="whitespace-pre-wrap break-words" dir="auto">{{ original }}</div>
  </template>
  <small v-else-if="row.status !== 'ineligible'" role="status">
    {{ $t('communicationChat.' + (row.status === 'failed' ? reason(row.code) : row.status)) }}
    <Button v-if="row.status !== 'pending'" size="small" type="link"
      @click="!row.textVersion || row.status === 'source_changed' ? $emit('refresh') : $emit('retry')">
      {{ $t('communicationChat.retry') }}
    </Button>
  </small>
</template>
