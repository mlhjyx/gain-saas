<script setup lang="ts">
import { Building2, ChevronRight, LogOut, Menu, Search, PanelLeftClose, PanelLeftOpen, RefreshCw, ShieldCheck, X } from '@lucide/vue';
import { computed, onUnmounted, ref, watch } from 'vue';
import ScopePicker from './views/ScopePicker.vue';
import { clearOverview, returnPath, searchAll } from './api/directory';
import SupportNavigation from './views/support/Navigation.vue';
import { allowed, domains, type Domain } from './api/support';
import { reloadDesk } from './router';
import { platformWorkspaceListPath } from './api/workspace-ops';
import { useRoute, useRouter } from 'vue-router';
import logo from '../../web/public/logo-gainos.svg?url';
import {
  busy, canManagePlatformWorkspaces, consoleRoleLabel, grant, grants, intakeRole, intakeOnly, logout, platformOnly, platformRole, readNotice, rehearsal, roleLabel, saving, scope, scopes, session, switchScope, writeNotice,
} from './api/admin';

const revision = ref(0);
function refresh() {
  revision.value++;
  reloadDesk();
}
const router = useRouter();
const route = useRoute();
const searchTerm = ref('');
const workspaceHome = computed(() => rehearsal || grant.value?.actions.includes('diagnose'));
const isPlatformRoute = computed(() => Boolean(route.meta.platformCooperation || route.meta.platformGovernance || route.meta.platformOperations || route.meta.platformResources || route.meta.platformProviderHealth || route.meta.platformWorkspaceOps));
const platformHome = computed(() => canManagePlatformWorkspaces.value ? platformWorkspaceListPath : '/cooperation-intents');
const role = computed(() => {
  if (isPlatformRoute.value || platformOnly.value) {
    return platformRole.value === 'super_admin' ? '平台超管' : '平台客服';
  }
  if (route.meta.intake || intakeOnly.value) return intakeRole.value === 'handler' ? '企业受理' : '企业复核';
  if (grant.value) return roleLabel(grant.value);
  const all = new Set(grants.value.map(g => consoleRoleLabel(g.consoleRole)));
  if (all.size === 1) {
    const exact = new Set(grants.value.map(roleLabel));
    return exact.size === 1 ? [...exact][0] : [...all][0];
  }
  return '多岗位';
});
function find() {
  if (saving.value) return;
  searchAll(searchTerm.value);
  searchTerm.value = '';
  void router.push('/directory/all');
}
function choose(id:string) {
  if (saving.value) return;
  returnPath.value = '';
  if (!id) {
    clearOverview();
    return void router.push('/platform');
  }
  switchScope(id);
  if (grant.value?.actions.includes('diagnose')) {
    return void router.push('/support/' + id + '/customers');
  }
  if (grant.value?.actions.includes('cost.read')) {
    return void router.push('/support/' + id + '/quality');
  }
  if (grant.value?.actions.includes('audit.read')) {
    return void router.push('/support/' + id + '/governance');
  }
  void router.push('/platform');
}
const narrow = window.matchMedia('(max-width: 860px)');
const mobile = ref(narrow.matches);
const collapsed = ref(false);
const sidebar = ref<HTMLElement>();
const toggleLabel = computed(() => mobile.value ? '打开菜单' : collapsed.value ? '展开菜单' : '收起菜单');
const pageTitle = computed(() => {
  if (!route.meta.support) return route.meta.title;
  const key = String(route.params.domain) as Domain;
  return route.params.workspace === scope.value && Object.hasOwn(domains, key) && allowed(key)
    ? domains[key] : '业务详情';
});

function closeMenu() {
  if (sidebar.value instanceof HTMLDialogElement) sidebar.value.close();
}
function toggleMenu() {
  if (sidebar.value instanceof HTMLDialogElement) {
    if (!sidebar.value.open) sidebar.value.showModal();
  } else collapsed.value = !collapsed.value;
}
function resize() {
  closeMenu();
  mobile.value = narrow.matches;
}
narrow.addEventListener('change', resize);
onUnmounted(() => narrow.removeEventListener('change', resize));
watch(() => route.fullPath, () => {
  closeMenu();
  searchTerm.value = '';
});
watch(session, (value, previous) => {
  searchTerm.value = '';
  if (!value && previous) void router.replace('/login');
});
function changeScope(event: Event) {
  switchScope((event.target as HTMLSelectElement).value);
  if (route.path === '/') reloadDesk();
  else void router.replace('/');
}
</script>

<template>
  <div v-if="session" class="shell" :class="{ compact: collapsed && !mobile }">
    <component :is="mobile ? 'dialog' : 'aside'" id="sidebar" ref="sidebar" class="sidebar"
      aria-label="管理菜单" @click.self="closeMenu">
      <div class="side-body">
        <div class="side-head">
          <RouterLink class="brand" :to="platformOnly ? platformHome : intakeOnly ? '/applications' : '/'" aria-label="GainOS 管理后台" @click="closeMenu">
            <img :src="logo" width="34" height="34" alt="" />
            <span>GainOS</span><small>管理后台</small>
          </RouterLink>
          <button v-if="mobile" class="icon-button" aria-label="关闭菜单" @click="closeMenu"><X :size="19" /></button>
        </div>
        <SupportNavigation v-if="!rehearsal && route.path !== '/login'"
          :compact="collapsed && !mobile" @navigate="closeMenu" />
        <RouterLink v-else-if="rehearsal" class="sample-home" to="/" @click="closeMenu">工作台</RouterLink>
      </div>
    </component>
    <div class="workspace-body">
      <header class="bar">
        <button type="button" class="icon-button" :aria-label="toggleLabel" :title="toggleLabel"
          aria-controls="sidebar" :aria-expanded="mobile ? undefined : !collapsed" @click="toggleMenu">
          <Menu v-if="mobile" :size="20" />
          <PanelLeftOpen v-else-if="collapsed" :size="19" />
          <PanelLeftClose v-else :size="19" />
        </button>
        <nav class="trail" aria-label="面包屑">
          <RouterLink v-if="route.meta.platformWorkspaceOps" :to="platformWorkspaceListPath" data-testid="home">客户与开通</RouterLink>
          <RouterLink v-else-if="route.meta.platformGovernance" to="/governance/audit" data-testid="home">审计日志与应急开关</RouterLink>
          <RouterLink v-else-if="route.meta.platformOperations" to="/operations/overview" data-testid="home">平台运维与报表</RouterLink>
          <RouterLink v-else-if="route.meta.platformResources" to="/resources/providers" data-testid="home">数据源与渠道运维</RouterLink>
          <RouterLink v-else-if="route.meta.platformProviderHealth" to="/provider-health" data-testid="home">服务商健康</RouterLink>
          <RouterLink v-else-if="route.meta.platformCooperation || platformOnly" to="/cooperation-intents" data-testid="home">合作意向</RouterLink>
          <RouterLink v-else-if="route.meta.intake || intakeOnly" to="/applications" data-testid="home">企业核实</RouterLink>
          <RouterLink v-else :to="workspaceHome ? '/' : '/platform'" data-testid="home">{{ workspaceHome ? '工作台' : '平台概览' }}</RouterLink>
          <template v-if="route.meta.platformWorkspaceOps || (route.path !== '/' && !route.meta.platform && !isPlatformRoute && (!route.meta.intake || route.params.reference))">
            <ChevronRight :size="14" /><span aria-current="page">{{ pageTitle }}</span>
          </template>
        </nav>
        <span class="grow"></span>
        <form v-if="grants.length && !route.meta.intake && !isPlatformRoute" class="global-search" role="search" @submit.prevent="find">
          <button aria-label="全局搜索" title="全局搜索" :disabled="saving"><Search :size="16" /></button>
          <input v-model="searchTerm" type="search" aria-label="搜索全部授权空间" placeholder="搜索企业、邮箱或编号"
            maxlength="254" autocomplete="off" data-testid="global-search" />
        </form>
        <ScopePicker v-if="grants.length && !route.meta.intake && !isPlatformRoute" @choose="choose" />
        <label v-else-if="rehearsal" class="switch">
          <Building2 :size="16" />
          <select data-testid="scope" :disabled="saving" aria-label="工作空间" :value="scope" @change="changeScope">
            <option v-if="rehearsal" value="">全部授权空间</option>
            <option v-for="c in scopes" :key="c.id" :value="c.id">{{ c.name }}</option>
          </select>
        </label>
        <button v-if="!rehearsal"
          class="icon-button" data-testid="refresh" aria-label="刷新" title="刷新" :disabled="busy || saving" @click="refresh">
          <RefreshCw :size="16" />
        </button>
        <span class="divider"></span>
        <span class="demo" data-testid="role-badge" :title="session.label"><ShieldCheck :size="15" />{{ rehearsal ? '隔离演示 · 只读' : role }}</span>
        <span class="person" :title="session.label">{{ session.label }}</span>
        <button class="icon-button" data-testid="logout" aria-label="退出" title="退出" @click="logout"><LogOut :size="17" /></button>
      </header>
      <main class="content">
        <RouterLink v-if="scope && returnPath" class="back" data-testid="back-to-directory" :to="returnPath">← 返回原列表</RouterLink>
        <p v-if="writeNotice" role="status" class="notice feedback">{{ writeNotice }}</p>
        <section v-if="busy" class="panel blank" role="status">正在读取空间记录…</section>
        <section v-else-if="readNotice" class="panel blank" role="alert">
          <h2>{{ readNotice }}</h2><RouterLink v-if="route.path !== '/'" to="/">返回工作台</RouterLink>
        </section>
        <RouterView v-else :key="scope + route.fullPath + revision" />
      </main>
    </div>
  </div>
  <RouterView v-else-if="route.path === '/login'" />
</template>

<style>
:root {
  --ink:#162739;--muted:#586b7e;--edge:#dce4eb;--sheet:#fff;--canvas:#f4f7fa;
  --accent:#006c63;--wash:#e1f4ee;--alert:#ad3c24;--warn:#885402;
  font:14px/1.55 Inter,"PingFang SC","Microsoft YaHei","Noto Sans CJK SC",sans-serif;
  font-variant-numeric:tabular-nums;color:var(--ink);background:var(--canvas);
}
*{box-sizing:border-box}
body,h1,h2,h3,p,dl,dd{margin:0}
h1{font-size:26px;line-height:1.35;letter-spacing:-.6px}
h2{font-size:17px;line-height:1.55}
p,dt,small,.muted{color:var(--muted)}
small{font-size:12px}
a{color:var(--accent);text-decoration:none}
a:hover{text-decoration:underline;text-underline-offset:4px}
button,select,input{font:inherit;color:inherit}
button,select{cursor:pointer}
button{border:none;background:none}
a:focus-visible,button:focus-visible,select:focus-visible{outline:3px solid #25867e;outline-offset:3px}
button:disabled{cursor:default;opacity:.6}
.shell{--rail:222px;display:grid;grid-template-columns:var(--rail) minmax(0,1fr);min-height:100dvh}
.shell.compact{--rail:68px}
.sidebar{position:sticky;top:0;align-self:start;height:100dvh;background:#132237;color:#e2eaf4}
dialog.sidebar{position:fixed;inset:0 auto 0 0;margin:0;border:0;padding:0;width:min(282px,90vw);max-height:none}
dialog.sidebar::backdrop{background:#0b182960}
body:has(dialog.sidebar[open]){overflow:hidden}
.side-body{display:flex;flex-direction:column;height:100%}
.side-head,.bar,.trail,.brand,.demo,.switch,.icon-button,.inline,.title,.actions,.back,.rowlink{display:flex;align-items:center;gap:10px}
.side-head{height:62px;flex:none;justify-content:space-between;border-bottom:1px solid #ffffff16;padding-inline:18px}
.brand{color:var(--ink);font-size:21px;font-weight:730;letter-spacing:-.75px}
.side-head .brand,.side-head .icon-button{color:white}
.side-head small{letter-spacing:0;font-weight:500;color:#bfccda}
.compact .side-head{justify-content:center;padding:0}
.compact .brand :is(span,small){display:none}
.brand:hover,.back:hover{text-decoration:none}
.sample-home{color:white;align-self:center;margin-top:20px}
.bar{position:sticky;top:0;z-index:4;min-height:62px;padding:10px 22px;background:var(--sheet);border-bottom:1px solid var(--edge)}
.trail{font-size:14px;color:var(--muted);gap:8px}
.trail a{color:inherit}
.trail a.router-link-exact-active,.trail span{color:var(--ink);font-weight:600}
.global-search{display:flex;align-items:center;min-width:0;max-width:245px;flex:1;border:1px solid var(--edge);border-radius:7px;color:var(--muted)}
.global-search button{display:grid;place-items:center;padding:9px}
.global-search input{border:0;width:100%;min-width:0;padding:5px 5px 5px 0;font-size:13px}
.global-search:focus-within{border-color:var(--accent)}
.divider{height:20px;width:1px;background:var(--edge);margin:0 5px}
.grow{flex:1}
.switch{gap:6px;color:var(--ink);min-width:0;padding:6px 9px;border-radius:6px;background:var(--canvas)}
.switch svg{flex:none;color:var(--muted)}
.switch select{min-width:0;border:0;background:transparent;max-width:170px;text-overflow:ellipsis}
.demo{background:var(--wash);color:var(--accent);font-size:12px;font-weight:600;gap:5px;border-radius:5px;padding:5px 9px;white-space:nowrap}
.person{font-size:13px;color:var(--muted)}
.icon-button{padding:8px;border-radius:6px;color:var(--muted)}
.icon-button:hover{background:var(--canvas);color:var(--ink)}
.side-head .icon-button:hover{background:#ffffff18}
.content{container-type:inline-size;max-width:1600px;margin:0 auto;padding:26px 28px 56px}
html{scroll-padding-top:72px}
.title{justify-content:space-between;gap:18px;margin-bottom:24px;flex-wrap:wrap}
.title p{margin-top:7px}
.actions{flex-wrap:wrap}
.back{width:fit-content;color:var(--muted);font-size:13px;gap:5px;margin-bottom:15px}
.back:hover{color:var(--accent)}
.panel{border:1px solid var(--edge);border-radius:12px;background:var(--sheet);overflow:hidden}
.pad{padding:24px}
.stack{display:grid;gap:18px;align-content:start;min-width:0}
.columns{display:grid;grid-template-columns:minmax(0,1.8fr) minmax(270px,1fr);gap:20px;align-items:start}
.meta{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:20px}
.meta dd{font-weight:600;margin-top:4px;overflow-wrap:anywhere}
.meta dt{font-size:13px}
.code{font:13px/1.5 ui-monospace,SFMono-Regular,Consolas,monospace;letter-spacing:.1px}
.flag{display:inline-flex;align-items:center;gap:6px;font-weight:550;font-size:12px;line-height:24px;border-radius:5px;padding:0 8px;white-space:nowrap;background:#e9f0fa;color:#315c92}
.flag:before{content:'';border-radius:50%;background:currentColor;width:6px;height:6px}
.blocked{color:var(--alert);background:#ffede7}
.verified{color:var(--accent);background:var(--wash)}
.unknown{color:var(--warn);background:#fff3d9}
.blank{text-align:center;padding:52px 18px}
.blank h2{margin-bottom:6px}
.blank a{display:inline-block;margin-top:14px}
.notice{background:#f0f8f6;border-left:3px solid var(--accent);padding:14px 18px;border-radius:4px;line-height:1.75}
.notice p{margin-top:4px;color:#315a56}
.rowlink{padding:16px 0;justify-content:space-between;border-top:1px solid var(--edge);color:var(--ink)}
.rowlink:hover{color:var(--accent)}
@container (max-width:800px){.columns{grid-template-columns:minmax(0,1fr)}}
@media(max-width:1240px){
 .person{display:none}.content{padding:22px 20px 44px}.bar{padding-inline:14px;gap:7px}
}
@media(min-width:701px) and (max-width:1050px){
 .global-search{flex:none}.global-search input{display:none}.bar .grow{min-width:0}
}
@media(max-width:860px){
 .shell{grid-template-columns:minmax(0,1fr)}
}
@media(max-width:700px){
 .content{padding:18px 14px 40px}
 .bar{flex-wrap:wrap;padding:7px 10px;gap:6px}
 .trail{gap:4px;font-size:13px;min-width:0;flex:0 1 auto}
 .trail span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.divider{display:none}
 .global-search{order:4;flex:1 1 110px;max-width:none}
 .switch{order:5;width:100%}.switch select{flex:1;max-width:100%}
 html{scroll-padding-top:100px}
 h1{font-size:22px}.title{gap:12px;margin-bottom:18px}.pad{padding:18px}.meta{gap:16px}
}
@media(max-width:360px){.trail span,.trail svg{display:none}}
.feedback{overflow-wrap:anywhere;margin-bottom:16px}
.small-button,.primary{border:1px solid var(--edge);border-radius:7px;background:white;padding:7px 12px;font-weight:550}
.primary{background:var(--accent);border-color:var(--accent);color:white}
.primary:not(:disabled):hover{background:#00514c}
.small-button:not(:disabled):hover{background:var(--wash)}
.field{display:grid;gap:6px;font-weight:550;min-width:0}
.field input,.field textarea,.query input{border:1px solid #b4c4ce;border-radius:7px;padding:10px 12px;font:inherit;font-weight:400;min-width:0;width:100%}
input:focus-visible,textarea:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
.code,.person,.rowlink,.title,.inline{overflow-wrap:anywhere;min-width:0}
.person{max-width:180px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
</style>
