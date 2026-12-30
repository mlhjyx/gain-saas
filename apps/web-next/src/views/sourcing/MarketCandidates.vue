<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { UiButton } from '@/components/ui';
import { useSessionStore } from '@/stores/session';
import MarketCandidatePanel from './MarketCandidatePanel.vue';

const props = defineProps<{ companyId: string; icpId?: string }>();
const emit = defineEmits<{ select: [code: string] }>();
const { t } = useI18n();
const session = useSessionStore();
const available = computed(() => session.isAuthenticated && !session.isIdentityOnly && !!session.workspaceId
  && !!props.companyId && props.companyId === session.companyId);
const expanded = ref(false);
const opened = ref(false);
</script>

<template>
  <section v-if="available" class="min-w-0 space-y-3" data-gs="sourcing-market-candidates">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <strong class="text-sm text-ink-primary">{{ t('markets.title') }}</strong>
      <UiButton variant="outline" size="xs" :aria-expanded="expanded" @click="opened = true; expanded = !expanded">
        {{ t(expanded ? 'markets.hide' : 'markets.show') }}
      </UiButton>
    </div>
    <MarketCandidatePanel v-if="opened" v-show="expanded" :key="session.sessionGeneration + ':' + companyId"
      :company-id="companyId" @select="emit('select', $event)" />
  </section>
</template>
