<script lang="ts" setup>
import { computed, onMounted, ref } from 'vue';

import { Alert, Button, Form, Input } from 'ant-design-vue';

import {
  failureText,
  gainosApi,
  type OutreachFooterSettingsView,
} from '#/api/gainos';
import GsCard from '#/components/gainos/ui/gs-card.vue';
import GsTag from '#/components/gainos/ui/gs-tag.vue';
import { feedback } from '#/feedback';
import { $t } from '#/locales';

defineOptions({ name: 'OutreachFooterSettingsPanel' });

const props = withDefaults(
  defineProps<{
    isAdmin?: boolean;
    compact?: boolean;
  }>(),
  {
    isAdmin: true,
    compact: false,
  },
);

const emit = defineEmits<{
  updated: [settings: OutreachFooterSettingsView];
}>();

const loading = ref(false);
const saving = ref(false);
const resettingAuto = ref(false);
const errorMessage = ref<string | null>(null);
const settings = ref<OutreachFooterSettingsView | null>(null);

const usAddressDraft = ref('');
const frNoticeDraft = ref('');

function extractErrorMessage(err: unknown): string {
  const copy = failureText(err);
  return copy.next ? `${copy.title} · ${copy.next}` : copy.title;
}

const usSourceTag = computed<{ label: string; tone: 'success' | 'info' | 'warning' }>(() => {
  const source = settings.value?.usPostalAddressSource ?? 'missing';
  if (source === 'manual') {
    return { label: $t('outreach-byo.footerUsSourceManual'), tone: 'success' };
  }
  if (source === 'engine_auto') {
    return { label: $t('outreach-byo.footerUsSourceAuto'), tone: 'info' };
  }
  if (source === 'global_fallback') {
    return { label: $t('outreach-byo.footerUsSourceGlobal'), tone: 'info' };
  }
  return { label: $t('outreach-byo.footerUsSourceMissing'), tone: 'warning' };
});

const frSourceTag = computed<{ label: string; tone: 'success' | 'info' }>(() => {
  const source = settings.value?.frSourceNoticeSource ?? 'default';
  if (source === 'manual') {
    return { label: $t('outreach-byo.footerFrSourceManual'), tone: 'success' };
  }
  if (source === 'global_fallback') {
    return { label: $t('outreach-byo.footerFrSourceGlobal'), tone: 'info' };
  }
  return { label: $t('outreach-byo.footerFrSourceDefault'), tone: 'info' };
});

function syncDraftsFromSettings(data: OutreachFooterSettingsView): void {
  settings.value = data;
  usAddressDraft.value = data.usPostalAddress ?? data.suggestedUsPostalAddress ?? '';
  frNoticeDraft.value = data.frSourceNoticeTemplate ?? '';
}

async function loadSettings(): Promise<void> {
  loading.value = true;
  errorMessage.value = null;
  try {
    const data = await gainosApi.outreachFooterSettings();
    syncDraftsFromSettings(data);
  } catch (err) {
    errorMessage.value = extractErrorMessage(err);
  } finally {
    loading.value = false;
  }
}

async function saveSettings(): Promise<void> {
  if (!props.isAdmin) return;
  saving.value = true;
  errorMessage.value = null;
  try {
    const trimmedUs = usAddressDraft.value.trim();
    const trimmedFr = frNoticeDraft.value.trim();
    const updated = await gainosApi.updateOutreachFooterSettings({
      usPostalAddress: trimmedUs || null,
      frSourceNoticeTemplate: trimmedFr || null,
    });
    syncDraftsFromSettings(updated);
    emit('updated', updated);
    feedback.message.success($t('outreach-byo.footerSaveSuccess'));
  } catch (err) {
    errorMessage.value = extractErrorMessage(err);
  } finally {
    saving.value = false;
  }
}

async function resetUsToAuto(): Promise<void> {
  if (!props.isAdmin) return;
  resettingAuto.value = true;
  errorMessage.value = null;
  try {
    const updated = await gainosApi.updateOutreachFooterSettings({
      resetUsPostalAddressToAuto: true,
    });
    syncDraftsFromSettings(updated);
    emit('updated', updated);
    feedback.message.success($t('outreach-byo.footerResetAutoSuccess'));
  } catch (err) {
    errorMessage.value = extractErrorMessage(err);
  } finally {
    resettingAuto.value = false;
  }
}

async function resetFrToDefault(): Promise<void> {
  if (!props.isAdmin) return;
  frNoticeDraft.value = '';
  await saveSettings();
}

onMounted(() => {
  void loadSettings();
});
</script>

<template>
  <GsCard
    :padding="compact ? 'sm' : 'md'"
    :title="compact ? undefined : $t('outreach-byo.footerTitle')"
    class="footer-panel"
    data-gs="outreach-footer-settings-panel"
  >
    <p v-if="!compact" class="footer-panel__sub">
      {{ $t('outreach-byo.footerSubtitle') }}
    </p>

    <Alert
      v-if="!isAdmin"
      :message="$t('outreach-byo.footerAdminOnlyNotice')"
      class="mb-3"
      data-gs="footer-admin-only-notice"
      show-icon
      type="info"
    />

    <Alert
      v-if="errorMessage"
      :message="errorMessage"
      class="mb-3"
      closable
      data-gs="footer-error-alert"
      show-icon
      type="error"
      @close="errorMessage = null"
    />

    <Form layout="vertical">
      <div class="footer-panel__section">
        <div class="footer-panel__head">
          <span class="footer-panel__heading">{{ $t('outreach-byo.footerUsHeading') }}</span>
          <GsTag :tone="usSourceTag.tone" data-gs="footer-us-source-tag">
            {{ usSourceTag.label }}
          </GsTag>
        </div>
        <p class="footer-panel__help">{{ $t('outreach-byo.footerUsHelp') }}</p>
        <Alert
          v-if="!settings?.usPostalAddress && settings?.suggestedUsPostalAddress"
          :message="$t('outreach-byo.footerUsSuggestedHint')"
          class="mb-2"
          data-gs="footer-us-suggested-alert"
          show-icon
          type="warning"
        />
        <Form.Item class="mb-2">
          <Input
            v-model:value="usAddressDraft"
            :disabled="!isAdmin || loading || saving"
            :maxlength="300"
            :placeholder="$t('outreach-byo.footerUsPlaceholder')"
            data-gs="footer-us-address-input"
          />
        </Form.Item>
        <div v-if="isAdmin" class="footer-panel__inline-actions">
          <Button
            :disabled="loading || saving"
            :loading="resettingAuto"
            data-gs="footer-us-reset-btn"
            size="small"
            @click="resetUsToAuto"
          >
            {{ $t('outreach-byo.footerUsResetAutoBtn') }}
          </Button>
        </div>
      </div>

      <div class="footer-panel__section">
        <div class="footer-panel__head">
          <span class="footer-panel__heading">{{ $t('outreach-byo.footerFrHeading') }}</span>
          <GsTag :tone="frSourceTag.tone" data-gs="footer-fr-source-tag">
            {{ frSourceTag.label }}
          </GsTag>
        </div>
        <p class="footer-panel__help">{{ $t('outreach-byo.footerFrHelp') }}</p>
        <Form.Item class="mb-2">
          <Input.TextArea
            v-model:value="frNoticeDraft"
            :disabled="!isAdmin || loading || saving"
            :maxlength="1500"
            :placeholder="$t('outreach-byo.footerFrPlaceholder')"
            :rows="3"
            data-gs="footer-fr-notice-input"
          />
        </Form.Item>
        <div v-if="isAdmin && (frNoticeDraft.trim() || settings?.frSourceNoticeTemplate)" class="footer-panel__inline-actions">
          <Button
            :disabled="loading || saving"
            data-gs="footer-fr-reset-btn"
            size="small"
            @click="resetFrToDefault"
          >
            {{ $t('outreach-byo.footerFrResetBtn') }}
          </Button>
        </div>

        <div v-if="settings" class="footer-panel__preview" data-gs="footer-fr-preview">
          <div class="footer-panel__preview-title">{{ $t('outreach-byo.footerFrPreviewTitle') }}</div>
          <div class="footer-panel__preview-group">
            <div class="footer-panel__preview-label">{{ $t('outreach-byo.footerFrPreviewWithSource') }}</div>
            <p
              v-for="(line, idx) in settings.frPreviewWithSource"
              :key="`src-${idx}`"
              class="footer-panel__preview-line"
            >
              {{ line }}
            </p>
          </div>
          <div class="footer-panel__preview-group">
            <div class="footer-panel__preview-label">{{ $t('outreach-byo.footerFrPreviewFallback') }}</div>
            <p
              v-for="(line, idx) in settings.frPreviewFallback"
              :key="`fb-${idx}`"
              class="footer-panel__preview-line"
            >
              {{ line }}
            </p>
          </div>
        </div>
      </div>

      <div v-if="isAdmin" class="footer-panel__actions">
        <Button
          :disabled="loading"
          :loading="saving"
          data-gs="footer-save-btn"
          type="primary"
          @click="saveSettings"
        >
          {{ $t('outreach-byo.footerSaveBtn') }}
        </Button>
      </div>
    </Form>
  </GsCard>
</template>

<style scoped>
.footer-panel__sub {
  margin: 0 0 14px;
  color: var(--gs-fg-muted);
  font-size: 13px;
  line-height: 1.5;
}

.footer-panel__section {
  padding: 12px 0;
  border-top: 1px solid var(--gs-border-subtle, rgba(15, 23, 42, 0.08));
}

.footer-panel__section:first-of-type {
  border-top: none;
  padding-top: 0;
}

.footer-panel__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}

.footer-panel__heading {
  font-size: 14px;
  font-weight: 600;
  color: var(--gs-fg);
}

.footer-panel__help {
  margin: 0 0 8px;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--gs-fg-muted);
}

.footer-panel__inline-actions {
  display: flex;
  gap: 8px;
  margin-bottom: 8px;
}

.footer-panel__preview {
  margin-top: 10px;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--gs-surface-subtle, rgba(15, 23, 42, 0.03));
  border: 1px solid var(--gs-border-subtle, rgba(15, 23, 42, 0.08));
}

.footer-panel__preview-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--gs-fg);
  margin-bottom: 8px;
}

.footer-panel__preview-group + .footer-panel__preview-group {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px dashed var(--gs-border-subtle, rgba(15, 23, 42, 0.1));
}

.footer-panel__preview-label {
  font-size: 11.5px;
  color: var(--gs-fg-muted);
  margin-bottom: 4px;
}

.footer-panel__preview-line {
  margin: 0 0 3px;
  font-size: 12px;
  line-height: 1.45;
  color: var(--gs-fg);
  word-break: break-word;
}

.footer-panel__actions {
  display: flex;
  justify-content: flex-end;
  padding-top: 8px;
}
</style>
