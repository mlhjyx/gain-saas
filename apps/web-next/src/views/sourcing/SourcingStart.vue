<script setup lang="ts">
import { ArrowRight, Building2, Check, ChevronDown, Clock3, MapPin, Package, Search } from '@lucide/vue';
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { BuyerProfile, CreateBuyerProfileInput } from '@/api/domains/sourcing';
import { useSourcingProducts } from './use-sourcing-products';
import { CountryFlagSvg, GainIcon, IridescentBadge, VisualPrismArt } from '@/components/visual';
import { ROUTES } from '@/router/navigation';
import { UiButton, UiDialog, UiInput, UiSelect, type SelectOption } from '@/components/ui';
import { countryFlag, countryName } from '@/utils/country';
import { buyerRoles, maxMarkets, maxProducts, profileScope, scenarios, type SearchRecord } from './scope';
import SearchHistory from './SearchHistory.vue';

const props = defineProps<{
  companyId: string;
  profile: BuyerProfile | null;
  profiles: SelectOption[];
  markets: { code: string; name: string; rationale: string | null }[];
  recent: SearchRecord[];
  loading: boolean;
  busy: boolean;
  error: boolean;
  historyLoading: boolean;
  historyError: boolean;
}>();
const emit = defineEmits<{
  profile: [id: string];
  create: [input: CreateBuyerProfileInput];
  preview: [];
  retry: [];
  history: [];
  leads: [];
  strategy: [];
  result: [record: SearchRecord];
}>();
const { t, locale } = useI18n();
const fields = [
  { id: 'product', icon: Package },
  { id: 'market', icon: MapPin },
  { id: 'buyer', icon: Building2 },
] as const;
type Field = typeof fields[number]['id'];
type Scope = ReturnType<typeof profileScope>;
const panel = ref<Field | 'review'>();
const open = computed({ get: () => !!panel.value, set: (value) => { if (!value) panel.value = undefined; } });
const search = ref('');
const name = ref('');
const original = computed(() => profileScope(props.profile));
const draft = ref<Scope>();
const selection = computed(() => draft.value ?? original.value);
const editing = ref<Scope>(profileScope());
const freeText = ref('');
const newProfile = computed(() => !!draft.value || !props.profile);
const inactive = computed(() => !newProfile.value && props.profile?.status.toLowerCase() !== 'active');

watch([() => props.companyId, () => props.profile?.id], () => {
  reset();
  panel.value = undefined;
});
function reset() {
  draft.value = undefined;
  name.value = '';
}

const { offerings, products, manualAllowed, checking, inScope, confirmProducts } =
  useSourcingProducts(() => props.companyId, () => !props.profile || panel.value === 'product' || panel.value === 'review');
const validProducts = computed(() => inScope(selection.value.ids, selection.value.products));
const term = computed(() => search.value.trim().toLowerCase());
const filteredProducts = computed(() => products.value.filter(item => [item.name, item.description]
  .some(value => value?.toLowerCase().includes(term.value))));
const manual = computed(() => [...new Set(freeText.value.split(/[,，、\n]/).map(item => item.trim()).filter(Boolean))]);

// The existing country formatter accepts only assigned ISO codes. Generate its menu lazily.
const markets = computed(() => {
  const options: SelectOption[] = [];
  for (let i = 0; i < 26 * 26; i++) {
    const code = String.fromCharCode(65 + Math.floor(i / 26), 65 + i % 26);
    if (countryFlag(code)) options.push({ value: code, label: countryName(code, locale.value) });
  }
  const collator = new Intl.Collator(locale.value);
  return options.sort((a, b) => collator.compare(a.label, b.label));
});
const filteredMarkets = computed(() => markets.value.filter(option =>
  (option.value + ' ' + option.label).toLowerCase().includes(term.value)));
function toggle(values: string[], value: string) {
  const index = values.indexOf(value);
  if (index >= 0) values.splice(index, 1);
  else values.push(value);
}

function describe(value: Scope) {
  const labels = value.roles.map(role => buyerRoles.find(code => code === role))
    .map(code => code ? t('sourcing.start.roles.' + code) : t('sourcing.start.otherRole'));
  if (value.scenario) labels.push(t('sourcing.start.scenarios.' + value.scenario));
  return {
    product: value.products.join(' · '),
    market: value.markets.map(market => countryName(market, locale.value)).join(' · '),
    buyer: labels.join(' · '),
  };
}
const summary = computed(() => describe(selection.value));
const directions = computed(() => {
  const profileChoices = props.profiles.filter(item => item.value !== props.profile?.id).map(item => ({
    id: 'profile-' + item.value, title: item.label, hint: t('sourcing.suite.saved'), icon: 'building' as const,
    choose: () => emit('profile', String(item.value)),
  }));
  const markets = props.markets.filter(m => countryFlag(m.code)).map(item => ({
    id: 'market-' + item.code, title: countryName(item.code, locale.value) || item.name,
    hint: item.rationale || t('sourcing.suite.market'), icon: 'globe' as const,
    choose: () => { edit('market'); editing.value.markets = [item.code.toUpperCase()]; },
  }));
  const defaults = [
    { id: 'product', title: t('sourcing.start.product'), hint: summary.value.product || t('sourcing.start.pick'), icon: 'catalog' as const, choose: () => edit('product') },
    { id: 'buyer', title: t('sourcing.suite.choose'), hint: summary.value.buyer || t('sourcing.start.companyType'), icon: 'customers' as const, choose: () => edit('buyer') },
    { id: 'market', title: t('sourcing.start.market'), hint: summary.value.market || t('sourcing.start.searchMarket'), icon: 'globe' as const, choose: () => edit('market') },
    { id: 'strategy', title: t('sourcing.suite.explore'), hint: t('sourcing.start.manage'), icon: 'analytics' as const, choose: () => emit('strategy') },
  ];
  return [...profileChoices.slice(0, 2), ...markets, ...profileChoices.slice(2), ...defaults].slice(0, 4);
});
function edit(field: Field) {
  const selected = selection.value;
  editing.value = {
    ...selected, products: [...selected.products], ids: [...selected.ids],
    markets: [...selected.markets], roles: [...selected.roles],
  };
  freeText.value = selected.ids.length ? '' : selected.products.join(', ');
  search.value = '';
  panel.value = field;
}
const chosenOfferings = computed(() => products.value.filter(product => editing.value.ids.includes(product.id)));
const unsupportedRoles = computed(() => editing.value.roles.filter(value => !buyerRoles.some(code => code === value)));
const canSave = computed(() => {
  const current = editing.value;
  switch (panel.value) {
    case 'product': {
      const count = manualAllowed.value ? manual.value.length : chosenOfferings.value.length;
      return !offerings.isFetching.value && !offerings.isError.value && count > 0 && count <= maxProducts;
    }
    case 'market': return current.markets.length > 0 && current.markets.length <= maxMarkets &&
      current.markets.every(code => !!countryFlag(code));
    case 'buyer': return !!(current.roles.length || current.scenario) && (!current.strict || !!current.roles.length) &&
      current.roles.every(role => buyerRoles.some(code => code === role));
    default: return false;
  }
});
function save() {
  if (!canSave.value) return;
  const next = editing.value;
  if (panel.value === 'product') {
    next.ids = chosenOfferings.value.map(item => item.id);
    next.products = manualAllowed.value ? manual.value : chosenOfferings.value.map(item => item.name);
  }
  draft.value = JSON.stringify(next) === JSON.stringify(original.value) ? undefined : next;
  panel.value = undefined;
}
const missing = computed<Field | undefined>(() => {
  const { products, ids, markets, roles, strict, scenario } = selection.value;
  if (!products.length || (ids.length || products.length) > maxProducts) return 'product';
  if (!markets.length || markets.length > maxMarkets || !markets.every(code => !!countryFlag(code))) return 'market';
  if ((!roles.length && (!scenario || strict)) || roles.some(role => !buyerRoles.some(code => code === role))) return 'buyer';
  return undefined;
});
function review() {
  if (props.loading || props.busy || props.error || (!newProfile.value && props.historyLoading)) return;
  if (inactive.value) return emit('strategy');
  if (!newProfile.value) return emit('preview');
  if (missing.value) return edit(missing.value);
  panel.value = 'review';
}
async function create() {
  if (props.loading || props.error || props.busy || !newProfile.value || missing.value || panel.value !== 'review') return;
  const reviewed = selection.value;
  const { products, ids, markets, roles, strict, scenario } = reviewed;
  if (!await confirmProducts(ids, products) || panel.value !== 'review' || selection.value !== reviewed ||
      props.loading || props.error || props.busy) return;
  emit('create', {
    productLines: ids.length ? [...ids] : [...products], confirmedTargetMarkets: [...markets],
    ...(name.value.trim() ? { name: name.value.trim() } : {}),
    ...(scenario ? { procurementScenario: scenario } : {}),
    ...(roles.length ? { buyerRoles: [...roles], ...(strict ? { strictBuyerRoles: true } : {}) } : {}),
  });
  panel.value = undefined;
}
</script>

<template>
  <div data-gs="sourcing-start" class="relative isolate min-h-[calc(100dvh-8rem)] overflow-hidden px-4 py-6 text-ink-primary sm:px-7 sm:py-10">
    <VisualPrismArt variant="mist" class="absolute inset-x-0 top-0 -z-10 h-[46rem] w-full opacity-75 [mask-image:linear-gradient(black_50%,transparent)]" />
    <div class="mx-auto max-w-[1010px]">
      <section class="rounded-2xl border border-border-subtle bg-surface px-4 py-6 shadow-[0_16px_54px_rgb(53_69_132_/_0.04)] sm:p-8">
        <div class="mb-4 flex items-center gap-2 text-xs font-semibold text-brand-ink">
          <GainIcon name="sparkles" :size="16" />{{ t('sourcing.suite.start') }}
        </div>
        <div v-if="!profile && manualAllowed" class="mb-4 flex flex-wrap items-center gap-3 rounded-xl border border-border-subtle p-3 text-sm">
          <VisualPrismArt variant="compass" class="size-20" />
          <p class="min-w-36 flex-1">{{ t('sourcing.suite.guidance') }}</p>
          <RouterLink :to="ROUTES.CATALOG" class="text-brand-ink">{{ t('sourcing.suite.products') }}</RouterLink>
        </div>
        <h2 class="font-display text-[21px] leading-snug font-semibold tracking-tight sm:text-[27px]">{{ t('sourcing.start.question') }}</h2>
        <p class="mt-2 text-[13px] text-ink-secondary sm:text-sm">{{ t('sourcing.start.hint') }}</p>
        <div class="mt-6 rounded-xl bg-surface-subtle p-4">
        <div class="flex min-w-0 flex-wrap items-center gap-2 text-sm">
          <template v-for="field in fields" :key="field.id">
            <span class="text-ink-secondary">{{ t('sourcing.suite.' + (field.id === 'market' ? 'marketIn' : field.id)) }}</span>
          <button type="button" :aria-label="t('sourcing.start.' + field.id)" :disabled="loading || busy"
            :data-gs="'sourcing-pick-' + field.id" aria-haspopup="dialog" class="min-w-32 flex-1 cursor-pointer rounded-lg border border-border-default bg-surface px-3 py-2 text-left hover:border-brand-vivid"
            @click="edit(field.id)">
            <span class="flex min-w-0 items-center gap-2 text-[13px] font-medium">
              <CountryFlagSvg v-if="field.id === 'market' && selection.markets[0]" :iso="selection.markets[0]" decorative />
              <component v-else :is="field.icon" class="size-[18px] shrink-0" aria-hidden="true" />
              <span class="line-clamp-2 min-w-0 flex-1 leading-5 [overflow-wrap:anywhere]" :class="{ 'font-normal text-ink-secondary': !summary[field.id] }"
                :title="summary[field.id]">{{ loading ? t('common.loading') : summary[field.id] ||
                  t(newProfile ? 'sourcing.start.pick' : 'sourcing.start.seePlan') }}</span>
              <ChevronDown :size="15" class="shrink-0 text-ink-muted" />
            </span>
          </button>
          </template>
        </div>
        <div class="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 text-[13px] text-ink-secondary sm:justify-between">
          <button v-if="draft && profile" type="button" class="mr-auto cursor-pointer font-medium text-brand-ink hover:underline" @click="reset">
            {{ t('sourcing.start.reset') }}
          </button>
          <span>{{ t(inactive ? 'sourcing.start.draft' : newProfile ? 'sourcing.start.newHint' : 'sourcing.start.next') }}</span>
          <UiButton class="h-9 px-3.5" :disabled="loading || error || (!newProfile && historyLoading)" :loading="busy" data-gs="sourcing-start-cta" @click="review">
            {{ t(inactive ? 'sourcing.start.viewProfile' : 'sourcing.start.review') }}<ArrowRight :size="15" />
          </UiButton>
        </div>
        </div>
        <h3 class="mb-3 mt-7 text-sm font-semibold">{{ t('sourcing.suite.directions') }}</h3>
        <div class="grid gap-3 sm:grid-cols-2">
          <button v-for="(item, index) in directions" :key="item.id" type="button" :disabled="loading || busy"
            class="group flex min-w-0 cursor-pointer items-center gap-3 rounded-xl border border-border-subtle p-4 text-left hover:border-brand-border hover:bg-surface-hover"
            @click="item.choose">
            <IridescentBadge :variant="(['lavender', 'sky', 'peach', 'mint'] as const)[index]" :icon="item.icon" />
            <span class="min-w-0 flex-1"><strong class="block truncate text-sm font-semibold">{{ item.title }}</strong>
              <span class="mt-1 block truncate text-xs text-ink-secondary">{{ item.hint }}</span></span>
            <GainIcon name="arrowUpRight" :size="15" class="text-ink-muted group-hover:text-brand-ink" />
          </button>
        </div>
      </section>

      <section class="mx-0.5 mt-7 sm:mt-10" data-gs="sourcing-recent">
        <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 class="mr-auto text-base font-semibold">{{ t('sourcing.start.recent') }}</h2>
          <UiButton variant="ghost" size="xs" data-gs="sourcing-show-history" @click="emit('history')">
            <Clock3 :size="15" />{{ t('sourcing.start.history') }}
          </UiButton>
          <button type="button" class="inline-flex cursor-pointer items-center gap-1.5 text-[13px] font-medium text-brand-ink hover:underline" @click="emit('leads')">
            {{ t('sourcing.start.allLeads') }}<ArrowRight :size="14" />
          </button>
        </div>
        <div v-if="error || historyError" role="alert" class="flex flex-wrap items-center gap-3 text-sm text-cinnabar-ink">
          {{ t(error ? 'sourcing.start.profileError' : 'sourcing.results.historyError') }}
          <UiButton variant="outline" size="xs" @click="emit('retry')">{{ t('sourcing.leads.retryBtn') }}</UiButton>
        </div>
        <p v-else-if="historyLoading" role="status" class="py-6 text-sm text-ink-muted">{{ t('common.loading') }}</p>
        <SearchHistory v-else-if="recent.length" :records="recent.slice(0, 3)" @select="emit('result', $event)" />
        <p v-else class="border-b border-border-subtle py-6 text-sm text-ink-muted">{{ t('sourcing.start.empty') }}</p>
      </section>
      <div class="mt-6 flex min-w-0 flex-wrap items-center gap-3 text-xs text-ink-secondary">
        <template v-if="profiles.length">
          <span id="sourcing-current-profile">{{ t('sourcing.header.profileLabel') }}</span>
          <UiSelect :model-value="profile?.id || ''" :options="profiles" :disabled="busy || loading"
            aria-labelledby="sourcing-current-profile" data-gs="sourcing-profile-select" class="min-w-0 max-w-full sm:max-w-72 [&>span]:truncate"
            @update:model-value="emit('profile', $event)" />
        </template>
        <UiButton variant="ghost" size="sm" @click="emit('strategy')">{{ t('sourcing.start.manage') }}<ArrowRight :size="14" /></UiButton>
      </div>
    </div>
  </div>
  <UiDialog v-model:open="open" :title="t('sourcing.start.' + (panel || 'review'))">
    <div v-if="panel === 'product'" class="space-y-3">
      <p class="text-xs leading-relaxed text-ink-secondary">{{ t('sourcing.start.productHint', { max: maxProducts }) }}</p>
      <p v-if="offerings.isPending.value" role="status">{{ t('common.loading') }}</p>
      <div v-else-if="offerings.isError.value" role="alert" class="flex items-center gap-2">
        {{ t('sourcing.start.productError') }}
        <UiButton variant="outline" @click="offerings.refetch()">{{ t('sourcing.leads.retryBtn') }}</UiButton>
      </div>
      <template v-else-if="products.length">
        <UiInput v-model="search" type="search" :aria-label="t('sourcing.start.searchProduct')" :placeholder="t('sourcing.start.searchProduct')" />
        <div class="max-h-[42dvh] space-y-1 overflow-auto">
          <button v-for="item in filteredProducts" :key="item.id" type="button" class="option"
            :aria-pressed="editing.ids.includes(item.id)" @click="toggle(editing.ids, item.id)">
            <span class="min-w-0 [overflow-wrap:anywhere]">{{ item.name }}
              <span v-if="item.description" class="mt-1 line-clamp-2 text-xs text-ink-muted">{{ item.description }}</span>
            </span>
            <Check v-if="editing.ids.includes(item.id)" :size="16" class="shrink-0" />
          </button>
          <p v-if="!filteredProducts.length" class="text-sm text-ink-muted">{{ t('sourcing.start.noOptions') }}</p>
        </div>
        <p class="text-xs text-ink-secondary">{{ t('sourcing.start.selected', { n: chosenOfferings.length, max: maxProducts }) }}</p>
      </template>
      <template v-else-if="manualAllowed">
        <label for="sourcing-product-lines" class="block text-sm">{{ t('sourcing.start.manual') }}</label>
        <UiInput id="sourcing-product-lines" v-model="freeText" :invalid="manual.length > maxProducts" />
      </template>
      <p v-else role="alert" class="text-sm text-brass-ink">{{ t('sourcing.start.noSelectedProducts') }}</p>
    </div>
    <div v-else-if="panel === 'market'" class="space-y-3">
      <div class="relative">
        <Search :size="16" class="pointer-events-none absolute top-3 left-3 text-ink-muted" />
        <UiInput v-model="search" class="pl-9" type="search" :placeholder="t('sourcing.start.searchMarket')" :aria-label="t('sourcing.start.searchMarket')" />
      </div>
      <p class="text-xs text-ink-secondary">{{ t('sourcing.start.selected', { n: editing.markets.length, max: maxMarkets }) }}</p>
      <div v-if="editing.markets.length" class="flex flex-wrap gap-1">
        <button v-for="code in editing.markets" :key="code" type="button" class="cursor-pointer rounded-md bg-brand-tint px-2 py-1 text-xs text-brand-ink"
          :aria-label="t('sourcing.start.remove', { name: countryName(code, locale) })" @click="toggle(editing.markets, code)">
          {{ countryName(code, locale) }} ×
        </button>
      </div>
      <div class="max-h-[40dvh] space-y-1 overflow-auto">
        <button v-for="item in filteredMarkets" :key="item.value" type="button" class="option"
          :aria-pressed="editing.markets.includes(item.value)" @click="toggle(editing.markets, item.value)">
          <span>{{ countryFlag(item.value) }} {{ item.label }} · {{ item.value }}</span>
          <Check v-if="editing.markets.includes(item.value)" :size="16" />
        </button>
        <p v-if="!filteredMarkets.length" class="text-sm text-ink-muted">{{ t('sourcing.start.noOptions') }}</p>
      </div>
    </div>
    <div v-else-if="panel === 'buyer'" class="space-y-4">
      <div class="space-y-2">
        <h3 class="text-sm font-medium">{{ t('sourcing.start.companyType') }}</h3>
        <div class="grid grid-cols-2 gap-2">
          <button v-for="role in buyerRoles" :key="role" type="button" class="option"
            :aria-pressed="editing.roles.includes(role)" @click="toggle(editing.roles, role)">
            {{ t('sourcing.start.roles.' + role) }}<Check v-if="editing.roles.includes(role)" :size="16" class="shrink-0" />
          </button>
        </div>
        <button v-for="role in unsupportedRoles" :key="role"
          type="button" class="option" @click="toggle(editing.roles, role)">{{ t('sourcing.start.removeOther') }} ×</button>
        <label class="flex items-center gap-2 py-1 text-[13px] text-ink-secondary">
          <input v-model="editing.strict" type="checkbox" class="size-4 accent-brand-vivid" />{{ t('sourcing.start.limitRoles') }}
        </label>
      </div>
      <div class="space-y-2">
        <h3 class="text-sm font-medium">{{ t('sourcing.strategy.createProfileScenarioLabel') }}</h3>
        <button v-for="scenario in scenarios" :key="scenario" type="button" class="option" :aria-pressed="editing.scenario === scenario"
          @click="editing.scenario = editing.scenario === scenario ? undefined : scenario">
          {{ t('sourcing.start.scenarios.' + scenario) }}<Check v-if="editing.scenario === scenario" :size="16" />
        </button>
      </div>
    </div>
    <div v-else-if="panel === 'review'" class="space-y-4">
      <p v-if="offerings.isPending.value" role="status">{{ t('common.loading') }}</p>
      <div v-else-if="!validProducts" role="alert" class="space-y-2 text-sm text-brass-ink">
        <p>{{ t(offerings.isError.value ? 'sourcing.start.productError' : 'sourcing.start.productsChanged') }}</p>
        <UiButton size="xs" variant="outline" @click="edit('product')">{{ t('sourcing.start.reselectProducts') }}</UiButton>
      </div>
      <dl class="divide-y divide-border-subtle">
        <div v-for="field in fields" :key="field.id" class="flex items-start justify-between gap-5 py-3 text-[13px]">
          <dt class="shrink-0 text-ink-muted">{{ t('sourcing.start.' + field.id) }}</dt>
          <dd class="text-right font-medium [overflow-wrap:anywhere]">{{ summary[field.id] }}</dd>
        </div>
      </dl>
      <p v-if="selection.strict" class="text-xs text-ink-secondary">{{ t('sourcing.start.limitRoles') }}</p>
      <label class="block space-y-1.5 text-[13px]">{{ t('sourcing.strategy.createProfileNameLabel') }}
        <UiInput v-model="name" class="mt-1.5" />
      </label>
      <p class="rounded-md bg-tray-warm p-3 text-[13px] leading-relaxed text-ink-secondary">{{ t('sourcing.start.createNote') }}</p>
    </div>
    <template #footer>
      <UiButton variant="outline" @click="open = false">{{ t('sourcing.strategy.cancelBtn') }}</UiButton>
      <UiButton v-if="panel === 'review'" :loading="busy || checking"
        :disabled="!!missing || loading || error || !validProducts || offerings.isFetching.value"
        data-gs="sourcing-create-profile-submit" @click="create">
        {{ t('sourcing.header.newProfileCta') }}
      </UiButton>
      <UiButton v-else :disabled="!canSave" @click="save">{{ t('sourcing.start.apply') }}</UiButton>
    </template>
  </UiDialog>
</template>

<style scoped>
.option {
  display: flex;
  width: 100%;
  align-items: center;
  justify-content: space-between;
  gap: .5rem;
  min-height: 42px;
  padding: .625rem .75rem;
  border: 1px solid var(--gs-border-subtle);
  border-radius: .5rem;
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}
.option:hover { background: var(--gs-bg-surface-hover); }
.option[aria-pressed='true'] {
  background: var(--gs-brand-tint);
  border-color: var(--gs-brand-border);
  color: var(--gs-brand-ink);
}
</style>
