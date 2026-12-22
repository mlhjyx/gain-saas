<script setup lang="ts">
import { computed } from 'vue';
import { useRoute } from 'vue-router';
import { ArrowLeft, ChevronRight } from '@lucide/vue';
import LimitsPanel from './LimitsPanel.vue';
import { company, inspection, issues, statusLabels } from '../api/admin';

const route = useRoute();
const current = computed(() => company(route.params.id));
const history = computed(() => issues.value.filter(i => i.workspace === current.value?.id));
</script>

<template>
  <RouterLink class="back" to="/"><ArrowLeft :size="16" />工作台</RouterLink>
  <section v-if="!current" class="panel blank" data-testid="denied"><h2>当前范围无法查看该空间</h2><RouterLink to="/">返回工作台</RouterLink></section>
  <template v-else>
    <div class="title">
      <div><h1>{{ current.name }}</h1><p><template v-if="!inspection">{{ current.customer }} · </template>工作空间 {{ current.id }}</p></div>
    </div>
    <LimitsPanel v-if="inspection" :desk="inspection" />
    <div v-else class="columns">
      <div class="stack">
        <section class="panel pad stack" data-testid="limits">
          <h2>资料使用情况</h2>
          <div v-for="item in [
            {name:'空间总份数',used:current.spaceUsed,max:current.spaceLimit},
            {name:'单家公司份数',used:current.companyUsed!,max:current.companyLimit}
          ]" :key="item.name" class="meter">
            <div class="inline">
              <b>{{ item.name }}</b><span class="grow"></span>
              <span v-if="item.used >= item.max" class="flag blocked">已达上限</span>
              <span>{{ item.used }} / {{ item.max }} 份</span>
            </div>
            <progress v-if="item.max>0" :value="item.used" :max="item.max" :aria-label="item.name" :class="{full:item.used>=item.max}"></progress>
          </div>
          <p>计入已登记的资料和待上传占位。空间与单家公司须同时有余量。</p>
        </section>
        <section class="panel pad">
          <h2>近期问题</h2>
          <RouterLink v-for="row in history" :key="row.id" class="rowlink" :to="'/issues/'+row.id">
            <span>{{ row.title }}</span><span class="grow"></span>
            <span :class="['flag',row.state]">{{ statusLabels[row.state] }}</span><ChevronRight :size="16" />
          </RouterLink>
        </section>
      </div>
      <div class="stack">
        <section class="panel pad stack">
          <h2>成员与权限</h2>
          <dl class="meta"><div><dt>发起成员</dt><dd>{{ current.owner }}</dd></div>
            <div><dt>空间角色</dt><dd>{{ current.role }}</dd></div></dl>
        </section>
        <section class="panel pad stack">
          <h2>单家公司上限</h2>
          <dl class="meta"><div><dt>后台设置</dt><dd>{{ current.configured }} 份</dd></div>
            <div><dt>引擎当前执行</dt><dd>{{ current.companyLimit }} 份 · v{{ current.version }}</dd></div></dl>
          <p v-if="current.configured!==current.companyLimit" class="notice">设置与执行值不同。先核对原变更的应用回执，再请客户复验。</p>
          <p v-else>两侧数值一致。历史请求的判定请在对应问题中核对。</p>
        </section>
      </div>
    </div>
  </template>
</template>

<style scoped>
progress{display:block;width:100%;border:0;border-radius:5px;overflow:hidden;height:8px;margin-top:11px;background:#e7eef2;accent-color:var(--accent)}
progress::-webkit-progress-bar{background:#e7eef2}progress::-webkit-progress-value{background:var(--accent);border-radius:5px}
.full::-webkit-progress-value{background:#cd6637}
h2+.rowlink{margin-top:15px}.rowlink:last-child{padding-bottom:0}
</style>
