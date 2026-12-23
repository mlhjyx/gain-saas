<script setup lang="ts">
import {
  Building2, ClipboardList, HardDrive, History, PanelsTopLeft, ReceiptText, Boxes, ChartNoAxesCombined, ChevronDown, CreditCard, Database, FileStack, FolderKanban,
  LayoutDashboard, List, Megaphone, Search, Settings2, ShieldCheck, Sparkles, Users, Wallet,
} from '@lucide/vue';
import { computed, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { grants, intakeRole, scope } from '../../api/admin';
import { canList, directoryTitles, type Kind } from '../../api/directory';
import { allowed, domains, groups, link, type Domain } from '../../api/support';

const props = defineProps<{ compact: boolean }>();
defineEmits<{ navigate: [] }>();
const icons = {
  desk: LayoutDashboard, people: Users, acquisition: ChartNoAxesCombined, subscription: Boxes,
  payment: CreditCard, finance: Wallet, model: Sparkles, sources: FileStack, storage: Database,
  channel: Megaphone, rules: Settings2, cases: ShieldCheck, search: Search,
};
const groupIcons = {
  工作台: LayoutDashboard, 客户与成效: Users, 商业与财务: Wallet,
  资源与数据: Database, 内容与渠道: Megaphone, 治理: ShieldCheck,
};
const route = useRoute();
const directoryIcons = {
  all: Search, company: Building2, user: Users, workspace: PanelsTopLeft, task: ChartNoAxesCombined,
  request: ReceiptText, case: ClipboardList, cost: Wallet, source: FileStack, database: HardDrive, backup: History,
};
const directoryGroups = [
  { title:'客户管理', items:['company','user','workspace'] },
  { title:'业务跟进', items:['task','request','case','cost'] },
  { title:'资源与数据', items:['source','database','backup'] },
] satisfies { title:string; items:Kind[] }[];
const visibleGroups = computed(() => directoryGroups.map(g => ({ ...g, items:g.items.filter(canList) }))
  .filter(g => g.items.length));
const expanded = ref(false);
const direct = computed(() => expanded.value || props.compact);
const sections = computed(() => groups.map(([title, keys]) => ({
  title, items: keys.filter(allowed),
})).filter(group => group.items.length));
const current = computed(() => String(route.params.domain ?? 'desk') as Domain);
const opened = ref(new Set<string>());
watch([current, () => props.compact], ([key]) => {
  if (expanded.value) return;
  const active = sections.value.find(section => section.items.some(item => item === key));
  if (active) opened.value.add(active.title);
}, { immediate: true });
function toggleGroup(title: string) {
  if (opened.value.has(title)) opened.value.delete(title);
  else opened.value.add(title);
}
</script>

<template>
  <nav class="sections" :class="{ rail: compact }" aria-label="业务导航">
    <div class="scroll">
      <RouterLink v-if="grants.length" class="overview-link" to="/platform" :class="{ chosen:route.meta.platform }" title="平台概览"
        aria-label="平台概览" data-testid="platform" @click="$emit('navigate')">
        <LayoutDashboard :size="18" /><span>平台概览</span>
      </RouterLink>
      <RouterLink v-if="intakeRole" to="/applications" :class="{ chosen:route.meta.intake }" title="企业核实"
        aria-label="企业核实" data-testid="applications" @click="$emit('navigate')">
        <ClipboardList :size="18" /><span>企业核实</span>
      </RouterLink>
      <template v-if="grants.length && !scope">
        <RouterLink to="/directory/all" :class="{chosen:route.params.kind==='all'}" aria-label="全局搜索"
          title="全局搜索" data-testid="directory-all" @click="$emit('navigate')"><Search :size="18"/><span>全局搜索</span></RouterLink>
        <section v-for="group in visibleGroups" :key="group.title" class="directory-group">
          <small v-if="!compact">{{ group.title }}</small>
          <RouterLink v-for="key in group.items" :key="key" :to="'/directory/'+key" :data-testid="'directory-'+key"
            :class="{chosen:route.params.kind===key}" :title="directoryTitles[key]" :aria-label="directoryTitles[key]" @click="$emit('navigate')">
            <component :is="directoryIcons[key]" :size="18" /><span>{{ directoryTitles[key] }}</span>
          </RouterLink>
        </section>
      </template>
      <template v-else-if="scope">
      <RouterLink v-if="allowed('search')" class="lookup" :to="link('search')" data-testid="support-search"
        :title="domains.search" :aria-label="domains.search" :class="{ chosen: current === 'search' }" @click="$emit('navigate')">
        <Search :size="17" /><span>{{ domains.search }}</span>
      </RouterLink>
      <div class="links">
        <template v-for="section in sections" :key="section.title">
          <template v-if="direct || section.items.length === 1">
            <RouterLink v-for="key in section.items" :key="key" :data-testid="'go-'+key" :to="link(key)"
              :class="{ chosen: current === key }" :title="domains[key]" :aria-label="domains[key]" @click="$emit('navigate')">
              <component :is="icons[key]" :size="18" /><span>{{ domains[key] }}</span>
            </RouterLink>
          </template>
          <details v-else :open="opened.has(section.title)">
            <summary :class="{ active: section.items.some(key => key === current) }" @click.prevent="toggleGroup(section.title)">
              <component :is="groupIcons[section.title]" :size="18" />{{ section.title }}<ChevronDown class="arrow" :size="15" />
            </summary>
            <RouterLink v-for="key in section.items" :key="key" :to="link(key)" :data-testid="'go-'+key"
              :class="{ chosen: current === key }" @click="$emit('navigate')">{{ domains[key] }}</RouterLink>
          </details>
        </template>
      </div>
      </template>
    </div>
    <button v-if="scope && !compact && sections.some(s=>s.items.length>1)" type="button" :aria-pressed="expanded"
      data-testid="toggle-domains" @click="expanded=!expanded">
      <FolderKanban v-if="expanded" :size="17" /><List v-else :size="17" />{{ expanded ? '分组显示' : '展开业务域' }}
    </button>
  </nav>
</template>

<style scoped>
.sections{display:flex;flex-direction:column;flex:1;min-height:0}
.scroll{flex:1;overflow-y:auto;padding:18px 12px;scrollbar-width:thin;scrollbar-color:#486077 transparent}
.sections a,summary,button{display:flex;align-items:center;gap:12px;min-height:42px;padding:0 14px;color:#c8d5e4;border-radius:7px;cursor:pointer}
.sections :is(a,summary,button):focus-visible{outline:2px solid #72ded3;outline-offset:1px}
.sections svg{flex:none}
.sections .lookup{background:#ffffff0c;border:1px solid #ffffff18;min-height:36px;color:#bbcadd;font-size:13px;margin-bottom:20px}
.directory-group{border-top:1px solid #ffffff16;margin-top:12px;padding-top:10px}
.directory-group small{display:block;color:#90a6be;margin:2px 14px 6px}
.directory-group a{min-height:38px}
.overview-link{margin-bottom:5px}
.links{display:grid;gap:5px}
summary{list-style:none}
summary::-webkit-details-marker{display:none}
.arrow{margin-left:auto}
details[open] .arrow{transform:rotate(180deg)}
summary.active{color:#78e5d3}
.sections details a{padding-left:44px;font-size:13px;min-height:38px;margin-top:3px;position:relative}
details a:before{content:'';position:absolute;left:22px;width:1px;height:100%;background:#ffffff24}
.sections a:hover,summary:hover,button:hover{color:white;text-decoration:none;background:#ffffff10}
.sections a.chosen{background:#087c73;color:white;font-weight:600}
.sections button{border-top:1px solid #ffffff18;color:#bccbdd;border-radius:0;min-height:54px;padding-inline:26px;font-size:13px}
.rail a{justify-content:center;padding:0}
.rail span{display:none}
</style>
