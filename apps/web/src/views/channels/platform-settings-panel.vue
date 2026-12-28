<script lang="ts" setup>
import type { PlatformPublishForm, PublishOptionValue } from '#/api/channels';
import type { PanelView } from './publish-shared';

import { computed, ref } from 'vue';
import { Alert, Button, Input, Select, Switch } from 'ant-design-vue';

import { IconifyIcon } from '@vben/icons';
import { preferences } from '@vben/preferences';

import GsTag from '#/components/gainos/ui/gs-tag.vue';
import { $t } from '#/locales';

import {
  countrySelectOptions,
  platformLabel,
  summarizePlatformOptions,
} from './publish-shared';

defineOptions({ name: 'PlatformSettingsPanel' });

const props = defineProps<{
  acceptMimes: string;
  allowsImages: boolean;
  busy: boolean;
  formLabelOf: (form: PlatformPublishForm | null) => string;
  hasSharedMedia: boolean;
  igNeedsCrop?: boolean;
  mediaHint: string;
  multipleMedia: boolean;
  panel: PanelView;
  rawCustomText: string;
  rawOptions: Record<string, PublishOptionValue>;
  xOfficialLinkHint: string;
}>();

const emit = defineEmits<{
  chooseMedia: [event: Event];
  inputCustomText: [value: string];
  moveMedia: [index: number, delta: -1 | 1];
  openIgCrop: [];
  refreshTikTokSettings: [];
  removeMedia: [index: number];
  restoreSharedMedia: [];
  selectForm: [formKey: string];
  setOption: [key: string, value: PublishOptionValue];
  toggleCustomText: [enabled: boolean];
}>();

const moreExpanded = ref(false);
const fileInputRef = ref<HTMLInputElement | null>(null);

const countryChoices = computed(() => countrySelectOptions());
const xReplyChoices = computed(() => [
  { label: $t('gainosChannels.publishing.xReplyEveryone'), value: 'everyone' },
  { label: $t('gainosChannels.publishing.xReplyFollowing'), value: 'following' },
  { label: $t('gainosChannels.publishing.xReplyMentioned'), value: 'mentionedUsers' },
  { label: $t('gainosChannels.publishing.xReplyVerified'), value: 'verified' },
  { label: $t('gainosChannels.publishing.xReplySubscribers'), value: 'subscribers' },
]);

/** 折叠栏上展示的高级设置摘要（不包含已常显的 TikTok 可见范围）。 */
const collapsedSummaryChips = computed(() =>
  summarizePlatformOptions(props.panel.provider, props.panel.options, false),
);

const isOverCharLimit = computed(() => props.panel.textSize > props.panel.maxText);
const fbSponsorValue = computed(() =>
  typeof props.rawOptions.sponsorId === 'string' ? props.rawOptions.sponsorId : '',
);
const fbTargetCountries = computed(() =>
  Array.isArray(props.rawOptions.targetCountries) ? props.rawOptions.targetCountries : [],
);
const fbFeedTargetCountries = computed(() =>
  Array.isArray(props.rawOptions.feedTargetCountries) ? props.rawOptions.feedTargetCountries : [],
);
const xReplyValue = computed(() =>
  typeof props.rawOptions.replySettings === 'string' && props.rawOptions.replySettings
    ? props.rawOptions.replySettings
    : 'everyone',
);

function onPrivacyChange(val: unknown) {
  emit('setOption', 'privacyLevel', typeof val === 'string' ? val : '');
}

function onCountriesChange(key: 'feedTargetCountries' | 'targetCountries', val: unknown) {
  const list = Array.isArray(val)
    ? [...new Set(val.filter((item): item is string => typeof item === 'string').map((item) => item.trim().toUpperCase()).filter((item) => /^[A-Z]{2}$/.test(item)))]
    : [];
  emit('setOption', key, list);
}

function onSponsorInput(val: string) {
  emit('setOption', 'sponsorId', val);
}

function onXReplyChange(val: unknown) {
  emit('setOption', 'replySettings', typeof val === 'string' ? val : 'everyone');
}

function triggerMediaPicker() {
  fileInputRef.value?.click();
}
</script>

<template>
  <div class="psp-root">
    <!-- 顶部形态切换 + 字数计数 -->
    <div class="psp-topbar">
      <div v-if="panel.forms.length > 1 || !panel.currentForm" class="psp-forms" role="group" :aria-label="$t('gainosChannels.publishing.chooseForm')">
        <button
          v-for="form in panel.forms"
          :key="form.form"
          type="button"
          :disabled="busy"
          :aria-pressed="panel.currentForm?.form === form.form"
          class="psp-form-pill"
          :class="{ 'is-active': panel.currentForm?.form === form.form }"
          @click="emit('selectForm', form.form)"
        >
          {{ formLabelOf(form) }}
        </button>
      </div>
      <div v-else-if="panel.currentForm" class="psp-form-static">
        <GsTag tone="neutral">{{ formLabelOf(panel.currentForm) }}</GsTag>
      </div>

      <span class="psp-char tabular-nums" :class="{ 'is-over': isOverCharLimit }">
        {{ panel.textSize.toLocaleString(preferences.app.locale) }} / {{ panel.maxText.toLocaleString(preferences.app.locale) }}
      </span>
    </div>

    <!-- 阻塞错误 / 待补全提示（永远外显） -->
    <div v-if="panel.problem" class="grid gap-2">
      <Alert :message="panel.problem" type="error" show-icon />
      <div v-if="panel.provider === 'instagram' && igNeedsCrop" class="flex justify-start">
        <Button size="small" type="primary" :disabled="busy" @click="emit('openIgCrop')">
          {{ $t('gainosChannels.publishing.igOpenCropPreview') }}
        </Button>
      </div>
    </div>
    <Alert v-else-if="panel.requirement" :message="panel.requirement" type="warning" show-icon />

    <!-- X 链接提示（官网白名单或禁止链接提示） -->
    <Alert
      v-if="panel.provider === 'x'"
      :message="xOfficialLinkHint || $t('gainosChannels.publishing.xLinkStripNote')"
      type="info"
      show-icon
    />

    <!-- 第一层：TikTok 必填可见范围（图片帖与视频帖均必填，永远外显） -->
    <div v-if="panel.provider === 'tiktok'" class="psp-block psp-block--required">
      <div class="psp-block__head">
        <label :for="`tt-privacy-${panel.provider}`" class="psp-label">
          {{ $t('gainosChannels.publishing.visibility') }}
          <span class="psp-required-dot" aria-hidden="true">*</span>
        </label>
        <Button
          size="small"
          type="link"
          :loading="panel.settings?.mode === 'loading'"
          :disabled="busy"
          @click="emit('refreshTikTokSettings')"
        >
          {{ $t('gainosChannels.publishing.tiktokSettingsRefresh') }}
        </Button>
      </div>

      <Alert
        v-if="panel.settings?.mode === 'fallback' && panel.settings.errorText"
        :message="panel.settings.errorText"
        type="warning"
        show-icon
      />

      <div class="psp-select-wrap">
        <Select
          :id="`tt-privacy-${panel.provider}`"
          :value="typeof rawOptions.privacyLevel === 'string' && rawOptions.privacyLevel ? rawOptions.privacyLevel : undefined"
          :options="panel.privacyChoices"
          :disabled="busy || panel.settings?.mode === 'loading' || panel.settings?.mode === 'blocked'"
          :placeholder="$t('gainosChannels.publishing.privacyRequired')"
          @change="onPrivacyChange"
        />
      </div>
    </div>

    <!-- 分平台正文覆盖 -->
    <div class="psp-block">
      <div class="psp-block__head">
        <span class="psp-label">
          {{ panel.customText ? $t('gainosChannels.publishing.usingCustomText') : $t('gainosChannels.publishing.usingSharedText') }}
        </span>
        <div class="psp-inline-actions">
          <Switch
            size="small"
            :checked="panel.customText"
            :disabled="busy"
            @change="(checked) => emit('toggleCustomText', checked === true)"
          />
          <span class="psp-switch-label">{{ $t('gainosChannels.publishing.customText', { platform: platformLabel(panel.provider) }) }}</span>
        </div>
      </div>

      <template v-if="panel.customText">
        <textarea
          :value="rawCustomText"
          :disabled="busy"
          rows="4"
          class="psp-textarea"
          :placeholder="$t('gainosChannels.publishing.textRequired')"
          @input="(e) => emit('inputCustomText', (e.target as HTMLTextAreaElement).value)"
        ></textarea>
      </template>
    </div>

    <!-- 分平台素材区（继承共用素材或单独覆盖） -->
    <div v-if="panel.currentForm && (panel.contentType === 'video' || allowsImages)" class="psp-block">
      <div class="psp-block__head">
        <div class="flex flex-wrap items-center gap-2">
          <span class="psp-label">{{ $t('gainosChannels.publishing.mediaPreview') }}</span>
          <GsTag v-if="panel.media.some((m) => m.igCropped)" tone="info">
            {{ $t('gainosChannels.publishing.usingIgCroppedCopy') }}
          </GsTag>
          <GsTag v-else-if="panel.customMedia" tone="warning">
            {{ $t('gainosChannels.publishing.usingCustomMedia') }}
          </GsTag>
          <GsTag v-else-if="panel.media.length > 0" tone="neutral">
            {{ $t('gainosChannels.publishing.usingSharedMedia') }}
          </GsTag>
        </div>

        <div class="psp-inline-actions">
          <Button
            v-if="panel.customMedia && hasSharedMedia"
            size="small"
            type="link"
            :disabled="busy"
            @click="emit('restoreSharedMedia')"
          >
            {{ $t('gainosChannels.publishing.restoreSharedMedia') }}
          </Button>
          <Button size="small" :disabled="busy || panel.probing" @click="triggerMediaPicker">
            {{ panel.contentType === 'video'
              ? $t('gainosChannels.publishing.chooseVideo')
              : (panel.media.length ? $t('gainosChannels.publishing.overridePlatformMedia') : $t('gainosChannels.publishing.chooseImages')) }}
          </Button>
          <input
            ref="fileInputRef"
            type="file"
            class="sr-only"
            :accept="acceptMimes"
            :multiple="multipleMedia"
            :disabled="busy"
            @change="(e) => emit('chooseMedia', e)"
          />
        </div>
      </div>

      <p v-if="mediaHint" class="psp-hint">{{ mediaHint }}</p>
      <p v-if="panel.provider === 'instagram' && panel.contentType === 'photos'" class="psp-hint">
        {{ $t('gainosChannels.publishing.instagramImageHint') }}
      </p>
      <Alert v-if="panel.mediaError" :message="panel.mediaError" type="error" show-icon />
      <p v-if="panel.probing" role="status" class="psp-hint">{{ $t('gainosChannels.publishing.videoProbing') }}</p>

      <div v-if="panel.media.length" class="psp-media-grid">
        <div v-for="(item, idx) in panel.media" :key="`${item.url}-${idx}`" class="psp-media-item">
          <video
            v-if="item.kind === 'video'"
            :src="item.url"
            controls
            muted
            playsinline
            class="psp-media-thumb"
          />
          <img
            v-else
            :src="item.url"
            :alt="item.fileName"
            class="psp-media-thumb"
          />
          <div class="psp-media-bar">
            <span class="psp-media-name" :title="item.fileName">
              <GsTag v-if="item.available === false" tone="danger" class="mr-1">
                {{ $t('gainosChannels.drafts.assetUnavailableTag') }}
              </GsTag>
              {{ item.fileName }}
            </span>
            <div class="psp-media-ops">
              <Button v-if="panel.media.length > 1 && idx > 0" size="small" type="text" :disabled="busy" @click="emit('moveMedia', idx, -1)">
                {{ $t('gainosChannels.publishing.moveUp') }}
              </Button>
              <Button v-if="panel.media.length > 1 && idx < panel.media.length - 1" size="small" type="text" :disabled="busy" @click="emit('moveMedia', idx, 1)">
                {{ $t('gainosChannels.publishing.moveDown') }}
              </Button>
              <Button size="small" type="text" danger :disabled="busy" @click="emit('removeMedia', idx)">
                {{ $t('gainosChannels.remove') }}
              </Button>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 第二层：默认折叠的「更多平台设置」，折叠条上直接呈现当前生效的设置摘要 -->
    <div v-if="panel.provider !== 'linkedin'" class="psp-more">
      <button
        type="button"
        class="psp-more__toggle"
        :aria-expanded="moreExpanded"
        @click="moreExpanded = !moreExpanded"
      >
        <span class="psp-more__title">
          <IconifyIcon
            :icon="moreExpanded ? 'lucide:chevron-down' : 'lucide:chevron-right'"
            class="size-4 text-[var(--gs-fg-muted)]"
          />
          <span>{{ $t('gainosChannels.publishing.moreSettings') }}</span>
          <span v-if="collapsedSummaryChips.length === 0" class="psp-more__default">
            {{ $t('gainosChannels.publishing.settingsDefaultSummary') }}
          </span>
        </span>
        <span v-if="collapsedSummaryChips.length > 0" class="psp-more__chips">
          <GsTag v-for="chip in collapsedSummaryChips" :key="chip.key" tone="info">
            {{ chip.label }}
          </GsTag>
        </span>
      </button>

      <div v-if="moreExpanded" class="psp-more__body">
        <!-- TikTok 高级设置 -->
        <template v-if="panel.provider === 'tiktok'">
          <div class="psp-toggle-list">
            <label class="psp-toggle-row">
              <Switch
                size="small"
                :checked="panel.settings?.data?.disableComment === true || rawOptions.disableComment === true"
                :disabled="busy || panel.settings?.data?.disableComment === true"
                @change="(v) => emit('setOption', 'disableComment', v === true)"
              />
              <span>
                {{ panel.settings?.data?.disableComment
                  ? $t('gainosChannels.publishing.disableCommentsClosed')
                  : $t('gainosChannels.publishing.disableComments') }}
              </span>
            </label>

            <!-- D3：合拍、拼接仅视频形态显示 -->
            <template v-if="panel.contentType === 'video'">
              <label class="psp-toggle-row">
                <Switch
                  size="small"
                  :checked="panel.settings?.data?.disableDuet === true || rawOptions.disableDuet === true"
                  :disabled="busy || panel.settings?.data?.disableDuet === true"
                  @change="(v) => emit('setOption', 'disableDuet', v === true)"
                />
                <span>
                  {{ panel.settings?.data?.disableDuet
                    ? $t('gainosChannels.publishing.disableDuetClosed')
                    : $t('gainosChannels.publishing.disableDuet') }}
                </span>
              </label>

              <label class="psp-toggle-row">
                <Switch
                  size="small"
                  :checked="panel.settings?.data?.disableStitch === true || rawOptions.disableStitch === true"
                  :disabled="busy || panel.settings?.data?.disableStitch === true"
                  @change="(v) => emit('setOption', 'disableStitch', v === true)"
                />
                <span>
                  {{ panel.settings?.data?.disableStitch
                    ? $t('gainosChannels.publishing.disableStitchClosed')
                    : $t('gainosChannels.publishing.disableStitch') }}
                </span>
              </label>
            </template>

            <label v-if="panel.settings?.data?.isAigcField !== false" class="psp-toggle-row">
              <Switch
                size="small"
                :checked="rawOptions.isAiGenerated === true"
                :disabled="busy"
                @change="(v) => emit('setOption', 'isAiGenerated', v === true)"
              />
              <span>{{ $t('gainosChannels.publishing.aiGenerated') }}</span>
            </label>
          </div>

          <!-- D2：图片与视频均支持商业内容披露 -->
          <div class="psp-subgroup">
            <span class="psp-sublabel">{{ $t('gainosChannels.publishing.brandDisclosure') }}</span>
            <label class="psp-toggle-row">
              <Switch
                size="small"
                :checked="rawOptions.brandOrganic === true"
                :disabled="busy"
                @change="(v) => emit('setOption', 'brandOrganic', v === true)"
              />
              <span>{{ $t('gainosChannels.publishing.brandOrganic') }}</span>
            </label>
            <label class="psp-toggle-row">
              <Switch
                size="small"
                :checked="rawOptions.brandContent === true"
                :disabled="busy"
                @change="(v) => emit('setOption', 'brandContent', v === true)"
              />
              <span>{{ $t('gainosChannels.publishing.brandContent') }}</span>
            </label>
          </div>
        </template>

        <!-- Instagram 高级设置 -->
        <template v-else-if="panel.provider === 'instagram'">
          <div class="psp-toggle-list">
            <label class="psp-toggle-row">
              <Switch
                size="small"
                :checked="rawOptions.isAiGenerated === true"
                :disabled="busy"
                @change="(v) => emit('setOption', 'isAiGenerated', v === true)"
              />
              <span>{{ $t('gainosChannels.publishing.aiGenerated') }}</span>
            </label>
            <p class="psp-hint">{{ $t('gainosChannels.publishing.igAiImmutableHint') }}</p>

            <label v-if="panel.contentType === 'video'" class="psp-toggle-row">
              <Switch
                size="small"
                :checked="rawOptions.shareToFeed !== false"
                :disabled="busy"
                @change="(v) => emit('setOption', 'shareToFeed', v === true)"
              />
              <span>{{ $t('gainosChannels.publishing.shareToFeed') }}</span>
            </label>
          </div>
          <p class="psp-hint">{{ $t('gainosChannels.publishing.igPaidAppOnlyNote') }}</p>
        </template>

        <!-- Facebook Page 高级设置 -->
        <template v-else-if="panel.provider === 'facebook'">
          <div class="psp-field">
            <label for="fb-target-countries" class="psp-sublabel">{{ $t('gainosChannels.publishing.fbTargetCountries') }}</label>
            <div class="psp-select-wrap">
              <Select
                id="fb-target-countries"
                mode="tags"
                :value="fbTargetCountries"
                :options="countryChoices"
                :disabled="busy"
                :placeholder="$t('gainosChannels.publishing.fbTargetCountriesPlaceholder')"
                allow-clear
                @change="(v) => onCountriesChange('targetCountries', v)"
              />
            </div>
          </div>

          <div class="psp-field">
            <label for="fb-feed-target-countries" class="psp-sublabel">{{ $t('gainosChannels.publishing.fbFeedTargetCountries') }}</label>
            <div class="psp-select-wrap">
              <Select
                id="fb-feed-target-countries"
                mode="tags"
                :value="fbFeedTargetCountries"
                :options="countryChoices"
                :disabled="busy"
                :placeholder="$t('gainosChannels.publishing.fbFeedTargetCountriesPlaceholder')"
                allow-clear
                @change="(v) => onCountriesChange('feedTargetCountries', v)"
              />
            </div>
          </div>

          <div class="psp-field">
            <label for="fb-sponsor-id" class="psp-sublabel">{{ $t('gainosChannels.publishing.fbSponsorId') }}</label>
            <Input
              id="fb-sponsor-id"
              :value="fbSponsorValue"
              :disabled="busy"
              :maxlength="32"
              :placeholder="$t('gainosChannels.publishing.fbSponsorIdPlaceholder')"
              allow-clear
              @update:value="(v) => onSponsorInput(String(v ?? ''))"
            />
          </div>

          <p v-if="panel.contentType === 'video'" class="psp-hint">
            {{ $t('gainosChannels.publishing.fbVideoAiNote') }}
          </p>
        </template>

        <!-- X 高级设置 -->
        <template v-else-if="panel.provider === 'x'">
          <div class="psp-field">
            <label for="x-reply-settings" class="psp-sublabel">{{ $t('gainosChannels.publishing.xReplySettings') }}</label>
            <div class="psp-select-wrap">
              <Select
                id="x-reply-settings"
                :value="xReplyValue"
                :options="xReplyChoices"
                :disabled="busy"
                @change="onXReplyChange"
              />
            </div>
          </div>

          <div class="psp-toggle-list">
            <label v-if="panel.contentType !== 'text'" class="psp-toggle-row">
              <Switch
                size="small"
                :checked="rawOptions.isAiGenerated === true"
                :disabled="busy"
                @change="(v) => emit('setOption', 'isAiGenerated', v === true)"
              />
              <span>{{ $t('gainosChannels.publishing.aiGenerated') }}</span>
            </label>
            <p v-else class="psp-hint">{{ $t('gainosChannels.publishing.xAiMediaOnlyNote') }}</p>

            <label class="psp-toggle-row">
              <Switch
                size="small"
                :checked="rawOptions.paidPartnership === true"
                :disabled="busy"
                @change="(v) => emit('setOption', 'paidPartnership', v === true)"
              />
              <span>{{ $t('gainosChannels.publishing.xPaidPartnership') }}</span>
            </label>
          </div>
        </template>
      </div>
    </div>
  </div>
</template>

<style scoped>
.psp-root {
  display: grid;
  gap: 14px;
  min-width: 0;
}

.psp-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.psp-forms {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px;
  border-radius: 9px;
  background: var(--gs-surface-2);
  border: 1px solid var(--gs-border);
}

.psp-form-pill {
  height: 30px;
  padding: 0 12px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--gs-fg-muted);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 140ms ease, color 140ms ease, box-shadow 140ms ease;
}

.psp-form-pill:hover:not(:disabled) {
  color: var(--gs-fg);
}

.psp-form-pill.is-active {
  background: var(--gs-surface);
  color: var(--gs-fg);
  font-weight: 600;
  box-shadow: var(--gs-shadow-xs);
}

.psp-form-pill:focus-visible {
  outline: 2px solid var(--gs-accent);
  outline-offset: 1px;
}

.psp-char {
  font-size: 12px;
  font-weight: 500;
  color: var(--gs-fg-muted);
}

.psp-char.is-over {
  color: var(--gs-danger-fg);
  font-weight: 600;
}

.psp-block {
  display: grid;
  gap: 8px;
  padding: 12px 14px;
  border: 1px solid var(--gs-border);
  border-radius: 10px;
  background: var(--gs-surface-3);
}

.psp-block--required {
  background: var(--gs-surface);
}

.psp-block__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.psp-label {
  font-size: 13px;
  font-weight: 600;
  color: var(--gs-fg);
}

.psp-required-dot {
  color: var(--gs-danger-fg);
  margin-left: 2px;
}

.psp-sublabel {
  font-size: 12px;
  font-weight: 600;
  color: var(--gs-fg-2);
}

.psp-inline-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.psp-switch-label {
  font-size: 12px;
  color: var(--gs-fg-muted);
}

.psp-select-wrap {
  width: 100%;
  min-width: 0;
}

.psp-select-wrap :deep(.ant-select) {
  width: 100%;
}

.psp-textarea {
  width: 100%;
  min-height: 92px;
  padding: 10px 12px;
  border: 1px solid var(--gs-border);
  border-radius: 8px;
  background: var(--gs-surface);
  color: var(--gs-fg);
  font: inherit;
  font-size: 13px;
  line-height: 1.55;
  resize: vertical;
  transition: border-color 140ms ease, box-shadow 140ms ease;
}

.psp-textarea:focus-visible {
  outline: none;
  border-color: var(--gs-accent);
  box-shadow: var(--gs-shadow-focus);
}

.psp-hint {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--gs-fg-muted);
}

.psp-media-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(148px, 1fr));
  gap: 10px;
}

.psp-media-item {
  display: grid;
  gap: 6px;
  padding: 6px;
  border: 1px solid var(--gs-border);
  border-radius: 8px;
  background: var(--gs-surface);
}

.psp-media-thumb {
  width: 100%;
  aspect-ratio: 16 / 10;
  object-fit: cover;
  border-radius: 6px;
  background: var(--gs-surface-2);
}

.psp-media-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.psp-media-name {
  font-size: 11px;
  color: var(--gs-fg-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.psp-media-ops {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.psp-more {
  border: 1px solid var(--gs-border);
  border-radius: 10px;
  background: var(--gs-surface);
  overflow: hidden;
}

.psp-more__toggle {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  width: 100%;
  padding: 11px 14px;
  border: 0;
  background: transparent;
  color: var(--gs-fg);
  font: inherit;
  font-size: 13px;
  font-weight: 600;
  text-align: left;
  cursor: pointer;
  transition: background-color 140ms ease;
}

.psp-more__toggle:hover {
  background: var(--gs-surface-3);
}

.psp-more__toggle:focus-visible {
  outline: 2px solid var(--gs-accent);
  outline-offset: -2px;
}

.psp-more__title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.psp-more__default {
  font-size: 12px;
  font-weight: 400;
  color: var(--gs-fg-muted);
}

.psp-more__chips {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.psp-more__body {
  display: grid;
  gap: 12px;
  padding: 12px 14px 14px;
  border-top: 1px solid var(--gs-border);
  background: var(--gs-surface-3);
}

.psp-toggle-list {
  display: grid;
  gap: 10px;
}

.psp-toggle-row {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  font-size: 13px;
  color: var(--gs-fg);
  cursor: pointer;
}

.psp-subgroup {
  display: grid;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--gs-divider);
}

.psp-field {
  display: grid;
  gap: 6px;
}
</style>
