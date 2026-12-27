<script setup lang="ts">
import type { ByoMailboxView, SentSyncConfig } from '#/api/outreach-byo';

import { computed, ref, watch } from 'vue';

import { formatDateTime } from '@gain-saas/shared';
import { Alert, Button, Checkbox, Input, Modal, Popconfirm, Radio, Switch } from 'ant-design-vue';

import { outreachByoApi } from '#/api/outreach-byo';
import GsTag from '#/components/gainos/ui/gs-tag.vue';
import { feedback } from '#/feedback';
import { $t } from '#/locales';

const props = defineProps<{
  isAdmin: boolean;
  mailbox: ByoMailboxView;
  refreshError: null | string;
  refreshing: boolean;
}>();
const emit = defineEmits<{
  close: [];
  refresh: [];
  updated: [box: ByoMailboxView];
}>();

const sent = computed(() => props.mailbox.sentSync);
const inbox = computed(() => props.mailbox.inboxSync);
const enabled = ref(false);
const folder = ref('');
const scope = ref<SentSyncConfig['scope']>('threads');
const consent = ref(false);
const busy = ref<'repair' | 'save'>();
const failed = ref(false);
const available = computed(() => props.mailbox.state === 'ACTIVE'
  && !!props.mailbox.hasCredentials && !!props.mailbox.imapHost);
const input = computed(() => folder.value.trim());
const invalidFolder = computed(() => !input.value || input.value.length > 128
  || /[\u0000-\u001f\u007f]/u.test(input.value)
  || input.value.toLowerCase() === 'inbox'
  || input.value.toLowerCase() === (props.mailbox.imapMailbox?.trim() || 'INBOX').toLowerCase());
const changed = computed(() => enabled.value
  ? input.value !== sent.value?.folder || scope.value !== sent.value?.scope
  : !!sent.value?.folder);
const readonly = computed(() => !props.isAdmin || !sent.value || !!busy.value);
const canSave = computed(() => !readonly.value && !props.refreshing && changed.value
  && (!enabled.value || (available.value && consent.value && !invalidFolder.value && !props.refreshError)));
const canRepair = computed(() => !readonly.value && !!sent.value?.folder && available.value
  && !props.refreshing && !props.refreshError && !sent.value.repairAt && !changed.value);

// Only reset a draft if the saved settings or binding actually changed.
watch([
  () => props.isAdmin,
  () => props.mailbox.state,
  () => props.mailbox.credentialsUpdatedAt,
  () => props.mailbox.imapMailbox,
  () => sent.value?.folder,
  () => sent.value?.scope,
], () => {
  enabled.value = !!sent.value?.folder;
  folder.value = sent.value?.folder ?? '';
  scope.value = sent.value?.scope ?? 'threads';
  consent.value = false;
}, { immediate: true });
watch([enabled, folder, scope], () => { consent.value = false; });

// A provider may have returned raw server text. Never show an unrecognised value.
function syncErrorLabel(error: string) {
  const code = /^IMAP_(?:CRED_|SENT_)?([A-Z]+)$/u.exec(error)?.[1];
  const labels: Record<string, string> = {
    AUTH: $t('outreach-byo.connAuth'),
    BLOCKED: $t('outreach-byo.connBlocked'),
    DNS: $t('outreach-byo.connDns'),
    NETWORK: $t('outreach-byo.connNetwork'),
    TIMEOUT: $t('outreach-byo.connTimeout'),
    TLS: $t('outreach-byo.connTls'),
    UNAVAILABLE: $t('outreach-byo.connUnavailable'),
  };
  return (code && labels[code]) || $t('outreach-byo.syncError');
}

async function submit(action: 'repair' | 'save') {
  if (action === 'repair' ? !canRepair.value : !canSave.value) return;
  busy.value = action;
  failed.value = false;
  try {
    const credentialsUpdatedAt = props.mailbox.credentialsUpdatedAt ?? null;
    const box = action === 'repair'
      ? await outreachByoApi.repairSentSync(props.mailbox.id, credentialsUpdatedAt)
      : await outreachByoApi.configureSentSync(props.mailbox.id, {
          credentialsUpdatedAt,
          folder: enabled.value ? input.value : null,
          scope: enabled.value ? scope.value : 'threads',
        });
    if (box.id !== props.mailbox.id || !box.sentSync) throw new Error('Mailbox mismatch');
    emit('updated', box);
    feedback.message.success($t(action === 'repair' ? 'outreach-byo.repairSubmitted' : 'outreach-byo.syncSaved'));
  } catch {
    // A timed-out response does not establish that a write failed.
    failed.value = true;
    emit('refresh');
  } finally {
    busy.value = undefined;
  }
}
</script>

<template>
  <Modal
    :open="true"
    :width="700"
    :closable="!busy"
    :mask-closable="false"
    :keyboard="!busy"
    :title="$t('outreach-byo.syncTitle')"
    @cancel="emit('close')"
  >
    <div class="grid gap-4 pt-2" data-gs="byo-sync-dialog">
      <div class="flex items-center justify-between gap-3">
        <strong class="break-all">{{ mailbox.address }}</strong>
        <Button
          size="small" :loading="refreshing" :disabled="!!busy"
          data-gs="byo-sync-refresh" @click="emit('refresh')"
        >
          {{ $t('outreach-byo.refresh') }}
        </Button>
      </div>
      <Alert v-if="refreshError" :message="refreshError" type="error" show-icon role="alert" />
      <Alert v-if="failed" :message="$t('outreach-byo.syncUncertain')" type="warning"
        closable show-icon role="alert" @close="failed = false" />

      <div class="grid grid-cols-2 gap-3 text-xs leading-5" aria-live="polite">
        <section class="rounded-lg border border-[var(--gs-border)] p-3">
          <strong>{{ $t('outreach-byo.inboxFolder') }}</strong>
          <div class="my-1 break-all">{{ mailbox.imapMailbox || 'INBOX' }}</div>
          <GsTag v-if="inbox?.error" tone="danger">{{ syncErrorLabel(inbox.error) }}</GsTag>
          <div>{{ $t('outreach-byo.lastCheck') }} · {{ formatDateTime(inbox?.lastPolledAt) || '—' }}</div>
          <div v-if="inbox?.backoffUntil">{{ $t('outreach-byo.syncBackoff') }} · {{ formatDateTime(inbox.backoffUntil) }}</div>
          <div v-if="inbox?.lastUid">UID · {{ inbox.lastUid }}</div>
        </section>
        <section class="rounded-lg border border-[var(--gs-border)] p-3" data-gs="byo-sent-status">
          <strong>{{ $t('outreach-byo.sentFolder') }}</strong>
          <div class="my-1 break-all">{{ sent?.folder || $t('outreach-byo.syncOff') }}</div>
          <template v-if="sent?.folder">
            <div class="flex flex-wrap gap-1">
              <GsTag v-if="sent.error" tone="danger">{{ syncErrorLabel(sent.error) }}</GsTag>
              <GsTag v-if="sent.hasMore" tone="warning">{{ $t('outreach-byo.syncMore') }}</GsTag>
              <GsTag v-if="sent.repairAt" tone="info">{{ $t('outreach-byo.repairWaiting') }}</GsTag>
            </div>
            <div>{{ $t('outreach-byo.lastCheck') }} · {{ formatDateTime(sent.lastPolledAt) || '—' }}</div>
            <div>{{ $t('outreach-byo.lastRepair') }} · {{ formatDateTime(sent.lastRepairAt) || '—' }}</div>
            <div v-if="sent.lastUid">UID · {{ sent.lastUid }}</div>
            <div>{{ $t('outreach-byo.syncCounts', { imported: sent.imported, skipped: sent.skipped, duplicates: sent.duplicates }) }}</div>
          </template>
        </section>
      </div>

      <Alert v-if="inbox?.error || sent?.error" type="warning" show-icon :message="$t('outreach-byo.syncErrorHint')" />
      <template v-if="isAdmin && sent">
        <div v-if="sent.folder" class="flex items-center justify-between gap-4">
          <span class="text-xs text-[var(--gs-fg-subtle)]">{{ $t('outreach-byo.repairHint') }}</span>
          <Popconfirm
            :title="$t('outreach-byo.repairConfirm', { folder: sent.folder })"
            :disabled="!canRepair" @confirm="submit('repair')"
          >
            <Button data-gs="byo-sync-repair" :loading="busy === 'repair'" :disabled="!canRepair">
              {{ $t('outreach-byo.repairAction') }}
            </Button>
          </Popconfirm>
        </div>
        <div class="flex items-center justify-between border-t border-[var(--gs-border)] pt-3">
          <strong>{{ $t('outreach-byo.syncEnable') }}</strong>
          <Switch
            v-model:checked="enabled" :aria-label="$t('outreach-byo.syncEnable')"
            :disabled="readonly || (!available && !sent.folder)" data-gs="byo-sync-toggle"
          />
        </div>
        <span v-if="!available" class="text-xs">{{ $t('outreach-byo.syncUnavailable') }}</span>
        <p class="m-0 text-xs leading-5 text-[var(--gs-fg-subtle)]">{{ $t('outreach-byo.syncRebind') }}</p>
        <template v-if="enabled">
          <div>
            <label for="byo-sent-folder">{{ $t('outreach-byo.sentFolderPath') }}</label>
            <Input
              id="byo-sent-folder" v-model:value="folder" :maxlength="128"
              :disabled="readonly || !available" :placeholder="$t('outreach-byo.folderHint')"
              data-gs="byo-sync-folder"
            />
            <div v-if="folder && invalidFolder" class="text-xs" role="alert">{{ $t('outreach-byo.folderInvalid') }}</div>
          </div>
          <Radio.Group
            v-model:value="scope" :disabled="readonly || !available"
            :aria-label="$t('outreach-byo.syncScope')" class="grid gap-2"
          >
            <Radio value="threads" data-gs="byo-sync-threads">{{ $t('outreach-byo.threadsScope') }}</Radio>
            <Radio value="contacts" data-gs="byo-sync-contacts">{{ $t('outreach-byo.contactsScope') }}</Radio>
          </Radio.Group>
          <p class="m-0 text-xs leading-5 text-[var(--gs-fg-subtle)]">{{ $t('outreach-byo.syncPrivacy') }}</p>
          <Checkbox v-if="changed" v-model:checked="consent" :disabled="invalidFolder || readonly || !available"
            data-gs="byo-sync-consent">
            {{ $t('outreach-byo.syncConsent') }}
          </Checkbox>
        </template>
        <span v-else class="text-xs text-[var(--gs-fg-subtle)]">{{ $t('outreach-byo.syncDisabledHint') }}</span>
      </template>
      <span v-else-if="sent?.folder">{{ $t(sent.scope === 'contacts' ? 'outreach-byo.contactsScope' : 'outreach-byo.threadsScope') }}</span>
    </div>
    <template #footer>
      <Button :disabled="!!busy" data-gs="byo-sync-close" @click="emit('close')">{{ $t('outreach-byo.syncClose') }}</Button>
      <Button v-if="isAdmin && sent" type="primary" :disabled="!canSave" :loading="busy === 'save'"
        data-gs="byo-sync-save" @click="submit('save')">
        {{ $t('outreach-byo.syncSave') }}
      </Button>
    </template>
  </Modal>
</template>
