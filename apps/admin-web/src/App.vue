<script setup lang="ts">
import { Building2, ChevronRight, LogOut, ShieldCheck } from '@lucide/vue';
import { ref, watch } from 'vue';
import SupportNavigation from './views/support/Navigation.vue';
import { reloadDesk } from './router';
import { useRoute, useRouter } from 'vue-router';
import logo from '../../web/public/logo-gainos.svg?url';
import {
  busy, grant, logout, readNotice, rehearsal, saving, scope, scopes, session, switchScope, writeNotice,
} from './api/admin';

const revision = ref(0);
function refresh() {
  revision.value++;
  reloadDesk();
}
const router = useRouter();
const route = useRoute();
const roles = { support: '客服', operator: '运营', reviewer: '审批', finance: '财务' };
watch(session, (value, previous) => {
  if (!value && previous) void router.replace('/login');
});
function changeScope(event: Event) {
  switchScope((event.target as HTMLSelectElement).value);
  if (route.path === '/') reloadDesk();
  else void router.replace('/');
}
</script>

<template>
  <header v-if="session" class="bar">
    <nav class="frame nav" aria-label="主导航">
      <RouterLink class="brand" to="/" data-testid="home">
        <img :src="logo" width="32" height="32" alt="" />GainOS
      </RouterLink>
      <span class="divider"></span>
      <RouterLink class="nav-home" to="/">运营工作台</RouterLink>
      <template v-if="route.path !== '/'">
        <ChevronRight class="crumb" :size="15" />
        <span class="crumb">{{ route.meta.title }}</span>
      </template>
      <span class="grow"></span>
      <label class="switch">
        <Building2 :size="16" />
        <select data-testid="scope" :disabled="saving" aria-label="工作空间" :value="scope" @change="changeScope">
          <option v-if="rehearsal" value="">全部授权空间</option>
          <option v-for="c in scopes" :key="c.id" :value="c.id">{{ c.name }}</option>
        </select>
      </label>
      <span class="demo"><ShieldCheck :size="14" />{{ rehearsal ? '隔离演示 · 只读' : grant && roles[grant.role] }}</span>
      <button v-if="!rehearsal && (grant?.actions.includes('diagnose') || route.meta.support)" class="small-button" data-testid="refresh"
        :disabled="busy || saving" @click="refresh">刷新</button>
      <span class="person" :title="session.label">{{ session.label }}</span>
      <button class="icon-button" data-testid="logout" aria-label="退出" title="退出" @click="logout"><LogOut :size="17" /></button>
    </nav>
  </header>
  <main v-if="session" class="frame content">
    <SupportNavigation v-if="!rehearsal && grant && route.path !== '/login'" />
    <p v-if="writeNotice" role="status" class="notice feedback">{{ writeNotice }}</p>
    <section v-if="busy" class="panel blank" role="status">正在读取空间记录…</section>
    <section v-else-if="readNotice" class="panel blank" role="alert">
      <h2>{{ readNotice }}</h2><RouterLink v-if="route.path !== '/'" to="/">返回工作台</RouterLink>
    </section>
    <RouterView v-else :key="scope + route.fullPath + revision" />
  </main>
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
p,dt,small,.muted,.crumb{color:var(--muted)}
small{font-size:12px}
a{color:var(--accent);text-decoration:none}
a:hover{text-decoration:underline;text-underline-offset:4px}
button,select,input{font:inherit;color:inherit}
button,select{cursor:pointer}
button{border:none;background:none}
a:focus-visible,button:focus-visible,select:focus-visible{outline:3px solid #25867e;outline-offset:3px}
button:disabled{cursor:default;opacity:.6}
.frame{width:min(1160px,calc(100% - 72px));margin:0 auto}
.bar{background:var(--sheet);border-bottom:1px solid var(--edge)}
.nav,.brand,.demo,.switch,.icon-button,.inline,.title,.actions,.back,.rowlink{display:flex;align-items:center;gap:10px}
.nav{min-height:68px}
.brand{color:var(--ink);font-size:21px;font-weight:730;letter-spacing:-.75px}
.brand:hover,.back:hover{text-decoration:none}
.divider{height:20px;width:1px;background:var(--edge);margin:0 8px}
.nav-home{color:var(--ink);font-weight:600}
.grow{flex:1}
.switch{gap:6px;color:var(--muted);min-width:0}
.switch select{border:0;background:transparent;max-width:166px;text-overflow:ellipsis}
.demo{background:var(--wash);color:var(--accent);font-size:12px;font-weight:600;gap:5px;border-radius:5px;padding:5px 9px;margin:0 10px}
.person{font-size:13px;color:var(--muted)}
.icon-button{padding:7px;border-radius:6px;color:var(--muted)}
.icon-button:hover{background:var(--canvas);color:var(--ink)}
.content{padding:36px 0 56px}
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
@media(max-width:960px){
 .frame{width:calc(100% - 40px)}.crumb,.person{display:none}.columns{grid-template-columns:1fr}
}
@media(max-width:700px){
 .frame{width:calc(100% - 28px)}.content{padding-top:22px}
 .nav{flex-wrap:wrap;padding:12px 0;gap:8px}.nav-home,.divider{display:none}
 .demo{margin:0}.switch{order:5;width:100%;padding-top:8px;border-top:1px solid var(--edge)}
 .switch select{flex:1;max-width:100%;padding:4px 0}
 h1{font-size:22px}.title{gap:12px;margin-bottom:18px}.pad{padding:18px}.meta{gap:16px}
}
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
