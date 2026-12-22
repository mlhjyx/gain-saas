<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRoute } from 'vue-router';
import { ChevronDown, Search } from '@lucide/vue';
import { allowed, domains, groups, link, type Domain } from '../../api/support';

const route = useRoute();
const expanded = ref(false);
const sections = computed(() => groups.map(([title, keys]) => ({
  title, items: keys.filter(allowed),
})).filter(group => group.items.length));
const current = computed(() => String(route.params.domain ?? 'desk') as Domain);
</script>

<template>
  <nav class="sections" aria-label="业务导航">
    <RouterLink class="inline lookup" :to="link('search')" data-testid="support-search"><Search :size="15" />查找</RouterLink>
    <div class="inline links">
      <template v-for="section in sections" :key="section.title">
        <template v-if="expanded || section.items.length === 1">
          <RouterLink v-for="key in section.items" :key="key" :data-testid="'go-'+key" :to="link(key)"
            :class="{chosen:current===key}">{{ domains[key] }}</RouterLink>
        </template>
        <details v-else name="admin-domains">
          <summary :class="{chosen: section.items.some(key => key === current)}">
            {{ section.title }}<ChevronDown :size="14" />
          </summary>
          <div class="panel">
            <RouterLink v-for="key in section.items" :key="key" :to="link(key)" :data-testid="'go-'+key"
              @click="($event.currentTarget as HTMLElement).closest('details')?.removeAttribute('open')">{{ domains[key] }}</RouterLink>
          </div>
        </details>
      </template>
    </div>
    <button v-if="sections.some(s=>s.items.length>1)" type="button" :aria-pressed="expanded" data-testid="toggle-domains"
      @click="expanded=!expanded">{{ expanded ? '分组显示' : '展开业务域' }}</button>
  </nav>
</template>

<style scoped>
.sections,.links,summary{display:flex;align-items:center;flex-wrap:wrap;gap:4px}
.sections{border-bottom:1px solid var(--edge);padding-bottom:14px;margin-bottom:24px}
.links{flex:1;gap:4px}
summary,.sections a,.sections button{font-size:13px;color:var(--ink);padding:7px 10px;border-radius:7px;cursor:pointer;list-style:none}
.sections .lookup{background:var(--accent);color:white;gap:6px;margin-right:8px}
.sections .chosen,summary:hover,.links a:hover{background:var(--wash);color:var(--accent);text-decoration:none}
.sections button{color:var(--accent)}
details{position:relative}
details div{position:absolute;top:100%;left:0;min-width:146px;z-index:3;padding:6px;box-shadow:0 6px 22px #1a304016}
details a{display:block}
@media(max-width:800px){
 .sections{gap:8px}.links{flex-basis:100%;order:3}.sections button{margin-left:auto}
 details{position:static}.links{position:relative}details div{width:100%}
}
</style>
