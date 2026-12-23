<script setup lang="ts">
import { Building2, Check, ChevronDown, Globe, Star, X } from '@lucide/vue';
import { computed, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { grant, grants, recentScopes, saving, scope } from '../api/admin';

const emit = defineEmits<{ choose:[id:string] }>();
const route = useRoute();
const panel = ref<HTMLDialogElement>();
const q = ref('');
const limit = ref(20);
const favorites = ref(new Set<string>());
function pin(id:string) {
  if (favorites.value.has(id)) favorites.value.delete(id);
  else favorites.value.add(id);
}
const matches = computed(() => {
  const keyword = q.value.trim().toLowerCase();
  const visible = grants.value.filter(g => !keyword || g.name.toLowerCase().includes(keyword) || g.id.includes(keyword));
  return [...visible.filter(g => favorites.value.has(g.id)), ...visible.filter(g => !favorites.value.has(g.id))];
});
const recent = computed(() => q.value.trim() ? [] : recentScopes.value
  .flatMap(id => grants.value.filter(g => g.id === id && g.id !== scope.value)));
function choose(id:string) {
  panel.value?.close();
  emit('choose', id);
}
watch(() => route.path, () => panel.value?.close());
watch(q, () => limit.value = 20);
</script>

<template>
  <button type="button" class="picker" aria-haspopup="dialog" data-testid="scope" :disabled="saving"
    :title="grant ? grant.name+' · '+grant.id : '切换工作空间'" @click="panel?.showModal()">
    <Building2 v-if="grant" :size="16" /><Globe v-else :size="16" />
    <span>{{ grant?.name ?? '全部授权范围' }}</span><ChevronDown :size="14" />
  </button>
  <button v-if="grant" class="clear" data-testid="all-scopes" :disabled="saving" title="返回平台概览"
    aria-label="返回平台概览" @click="choose('')"><X :size="15" /></button>
  <dialog ref="panel" aria-label="切换工作空间" @click.self="panel?.close()" @close="q=''; limit=20">
    <div class="sheet">
      <div class="inline">
        <h2>切换工作空间</h2><span class="grow"></span>
        <button class="icon-button" aria-label="关闭" @click="panel?.close()"><X :size="18" /></button>
      </div>
      <label class="field"><input v-model="q" autofocus type="search" autocomplete="off" data-testid="scope-filter"
        placeholder="输入空间名称或编号" aria-label="搜索工作空间" /></label>
      <button class="option" @click="choose('')"><Globe :size="17"/>全部授权范围 · {{ grants.length }} 个空间
        <Check v-if="!scope" :size="16" /></button>
      <div class="options">
        <template v-for="group in [{name:'最近访问',items:recent}, {name:'工作空间',items:matches.slice(0,limit)}]" :key="group.name">
          <small v-if="group.items.length">{{ group.name }}</small>
          <div v-for="item in group.items" :key="item.id" class="inline">
            <button class="option" :data-workspace="item.id"
              :data-testid="group.name==='最近访问' ? 'recent-scope':'scope-choice'" @click="choose(item.id)">
              <Building2 :size="17" />
              <span>{{ item.name }}<small class="code">{{ item.id }}</small></span>
              <Check v-if="scope===item.id" :size="16"/>
            </button>
            <button v-if="group.name==='工作空间'" class="icon-button" :aria-pressed="favorites.has(item.id)"
              :aria-label="'置顶 '+item.name+' '+item.id" title="本次登录期间置顶" @click="pin(item.id)">
              <Star :size="16" :fill="favorites.has(item.id) ? 'currentColor' : 'none'" />
            </button>
          </div>
        </template>
        <p v-if="!matches.length" class="blank">未找到匹配的授权空间</p>
        <button v-if="matches.length>limit" class="small-button" @click="limit+=20">显示更多</button>
      </div>
    </div>
  </dialog>
</template>

<style scoped>
.picker,.option,.clear{display:flex;align-items:center;gap:7px;padding:7px 10px;border-radius:6px}
.picker{background:var(--canvas);max-width:188px;min-width:0}
.picker span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.picker svg,.option svg{flex:none}
.clear{padding:6px;color:var(--muted);margin-left:-6px}
dialog{padding:0;border:0;border-radius:12px;width:min(480px,94vw);color:var(--ink);box-shadow:0 18px 60px #142b4130}
dialog::backdrop{background:#0b182960}
.sheet{display:flex;flex-direction:column;gap:12px;max-height:80dvh;padding:20px}
.options{overflow:auto}
.option{min-width:0;width:100%;text-align:left;padding-block:11px;overflow-wrap:anywhere}
.option small{display:block;font-size:12px}
.option span{flex:1}
.clear:hover,.picker:hover,.option:hover{background:var(--wash);color:var(--accent)}
.option:focus-visible{outline-offset:-3px}
.options>small{display:block;padding:9px 0;border-top:1px solid var(--edge)}
@media(max-width:700px){.picker{order:5;max-width:44%}.clear{order:6}.sheet{padding:14px}}
</style>
