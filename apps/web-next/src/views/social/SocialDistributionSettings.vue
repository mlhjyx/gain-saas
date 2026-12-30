<script setup lang="ts">
import { computed, reactive } from 'vue';
import { useI18n } from 'vue-i18n';
import { UiInput, UiSelect } from '@/components/ui';
import { CountryFlagSvg } from '@/components/visual';
import { countryCodes, replyScopes, type DistributionSettings } from '@/domains/social/post-options';
import type { SocialProvider } from '@/api/domains/social';

defineProps<{ providers: SocialProvider[]; textOnly: boolean; summary?: boolean }>();
const settings = defineModel<DistributionSettings>({ required: true });
const { t } = useI18n();
const replies = computed(() => replyScopes.map(value => ({
  value, label: t('social.delivery.replies.' + value),
})));

const countryFields = ['targetCountries', 'feedTargetCountries'] as const;
type CountryField = typeof countryFields[number];

const EDIT_PREVIEW_CAP = 12;
const SUPPORTED_FLAG_SPRITE_CODES = new Set(
  'DE NL GB FR IT ES SE PL CH AT BE DK NO FI CZ PT US CA MX BR AE SA TR AU JP KR SG MY IN CN'.split(' '),
);

const expanded = reactive<Record<CountryField, boolean>>({
  targetCountries: false,
  feedTargetCountries: false,
});

function parsedCodes(raw: string): string[] {
  return countryCodes(raw);
}

function isTwoLetterSyntax(code: string): boolean {
  return /^[A-Z]{2}$/.test(code);
}

function hasFlagIcon(code: string): boolean {
  return SUPPORTED_FLAG_SPRITE_CODES.has(code);
}

function visibleEditCodes(field: CountryField): string[] {
  const all = parsedCodes(settings.value[field]);
  if (expanded[field] || all.length <= EDIT_PREVIEW_CAP) return all;
  return all.slice(0, EDIT_PREVIEW_CAP);
}

function hiddenEditCount(field: CountryField): number {
  const total = parsedCodes(settings.value[field]).length;
  return !expanded[field] && total > EDIT_PREVIEW_CAP ? total - EDIT_PREVIEW_CAP : 0;
}
</script>

<template>
  <section
    v-if="providers.includes('facebook')"
    class="space-y-2.5 rounded-xl border border-border-subtle bg-surface p-3.5 text-xs"
  >
    <h3 class="text-xs font-semibold text-ink-primary">{{ t('social.delivery.facebook') }}</h3>
    <p v-if="!summary" class="leading-relaxed text-ink-secondary">{{ t('social.delivery.countriesHint') }}</p>
    <div v-for="field in countryFields" :key="field" class="space-y-1.5">
      <template v-if="summary">
        <div class="flex flex-wrap items-center gap-1.5" :data-field="field">
          <span class="text-ink-secondary">{{ t('social.delivery.' + field) }} ·</span>
          <template v-if="parsedCodes(settings[field]).length">
            <span
              v-for="code in parsedCodes(settings[field])"
              :key="code"
              class="inline-flex items-center gap-1 rounded-xs border px-1.5 py-0.5 font-mono text-[11px] font-medium"
              :class="isTwoLetterSyntax(code)
                ? 'border-border-subtle bg-surface-subtle text-ink-primary'
                : 'border-cinnabar-border bg-cinnabar-bg/60 text-cinnabar-ink'"
            >
              <CountryFlagSvg v-if="hasFlagIcon(code)" :iso="code" decorative />
              <span>{{ code }}</span>
            </span>
          </template>
          <span v-else class="text-ink-muted">{{ t('social.delivery.unrestricted') }}</span>
        </div>
      </template>

      <template v-else>
        <label :for="'social-' + field" class="block font-medium text-ink-secondary">
          {{ t('social.delivery.' + field) }}
        </label>
        <UiInput :id="'social-' + field" v-model="settings[field]" placeholder="DE, GB, US" autocomplete="off" />
        <div v-if="parsedCodes(settings[field]).length" class="flex flex-wrap items-center gap-1.5 pt-0.5">
          <span
            v-for="code in visibleEditCodes(field)"
            :key="code"
            class="inline-flex items-center gap-1 rounded-xs border px-1.5 py-0.5 font-mono text-[11px] font-medium"
            :class="isTwoLetterSyntax(code)
              ? 'border-border-subtle bg-surface-subtle text-ink-primary'
              : 'border-cinnabar-border bg-cinnabar-bg/60 text-cinnabar-ink'"
          >
            <CountryFlagSvg v-if="hasFlagIcon(code)" :iso="code" decorative />
            <span>{{ code }}</span>
          </span>

          <button
            v-if="hiddenEditCount(field) > 0"
            type="button"
            class="cursor-pointer rounded-xs border border-brand-border bg-brand-tint/60 px-2 py-0.5 font-mono text-[11px] font-semibold text-brand-ink hover:bg-brand-tint"
            @click="expanded[field] = true"
          >
            {{ t('social.delivery.showMoreCodes', { count: hiddenEditCount(field) }) }}
          </button>
          <button
            v-else-if="expanded[field] && parsedCodes(settings[field]).length > EDIT_PREVIEW_CAP"
            type="button"
            class="cursor-pointer rounded-xs border border-border-subtle bg-surface px-2 py-0.5 text-[11px] font-medium text-ink-secondary hover:bg-surface-hover"
            @click="expanded[field] = false"
          >
            {{ t('social.delivery.collapseCodes') }}
          </button>
        </div>
      </template>
    </div>

    <p v-if="summary" class="text-ink-secondary">{{ t('social.delivery.sponsor') }} · {{ settings.sponsorId.trim() || '—' }}</p>
    <div v-else class="space-y-1">
      <label for="social-sponsor" class="block font-medium text-ink-secondary">{{ t('social.delivery.sponsor') }}</label>
      <UiInput id="social-sponsor" v-model="settings.sponsorId" inputmode="numeric" autocomplete="off" />
    </div>
  </section>

  <section
    v-if="providers.includes('x')"
    class="space-y-2.5 rounded-xl border border-border-subtle bg-surface p-3.5 text-xs"
  >
    <h3 class="text-xs font-semibold text-ink-primary">{{ t('social.delivery.x') }}</h3>
    <template v-if="summary">
      <p>{{ t('social.delivery.reply') }} · {{ replies.find(item => item.value === settings.replySettings)?.label }}</p>
      <p v-if="!textOnly">{{ t('social.compose.aiLabel') }} · {{ t(settings.isAiGenerated ? 'social.compose.enabled' : 'social.compose.disabled') }}</p>
      <p>{{ t('social.delivery.paid') }} · {{ t(settings.paidPartnership ? 'social.compose.enabled' : 'social.compose.disabled') }}</p>
    </template>
    <template v-else>
      <label class="block font-medium text-ink-secondary" for="social-x-reply">{{ t('social.delivery.reply') }}</label>
      <UiSelect id="social-x-reply" v-model="settings.replySettings" :options="replies" class="w-full" />
      <label v-if="!textOnly || settings.isAiGenerated" class="flex cursor-pointer items-center gap-2 text-ink-primary">
        <input v-model="settings.isAiGenerated" type="checkbox" class="size-3.5 accent-brand-vivid" />
        {{ t('social.compose.aiLabel') }}
      </label>
      <label class="flex cursor-pointer items-center gap-2 text-ink-primary">
        <input v-model="settings.paidPartnership" type="checkbox" class="size-3.5 accent-brand-vivid" />
        {{ t('social.delivery.paid') }}
      </label>
    </template>
  </section>
</template>
