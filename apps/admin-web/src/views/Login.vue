<script setup lang="ts">
import { ArrowRight, LockKeyhole, ShieldCheck } from '@lucide/vue';
import { ref } from 'vue';
import { useRouter } from 'vue-router';
import logo from '../../../web/public/logo-gainos.svg?url';
import { authenticate, busy, disabled, loginNotice, openSession, profiles, unavailable } from '../api/admin';

const router = useRouter();
const email = ref('');
const password = ref('');
const code = ref('');
async function login() {
  const ok = await authenticate({ email: email.value.trim(), password: password.value, code: code.value });
  password.value = code.value = '';
  if (ok) await router.replace('/');
}
async function enter(id: string) {
  if (await openSession(id)) await router.replace('/');
}
</script>

<template>
  <main class="entry">
    <section class="gate panel">
      <div class="brand"><img :src="logo" alt="" width="36" height="36" />GainOS</div>
      <h1>运营工作台</h1>
      <template v-if="profiles.length">
        <p class="inline"><ShieldCheck :size="17" />隔离演示 · 合成数据 · 仅可查看</p>
        <div class="choices">
          <button v-for="profile in profiles" :key="profile.id" :data-testid="profile.id"
            :disabled="busy" @click="enter(profile.id)">
            <strong>{{ profile.label }}</strong><small>{{ profile.scope }}</small><ArrowRight :size="17" />
          </button>
        </div>
        <p v-if="unavailable" role="alert">演示服务不可用，请确认隔离环境已启动后重试。</p>
      </template>
      <p v-else-if="disabled" class="inline" role="status"><LockKeyhole :size="18" />管理身份尚未启用，当前无法登录。</p>
      <form v-else class="stack" @submit.prevent="login">
        <p class="inline"><LockKeyhole :size="17" />管理账号登录</p>
        <label class="field">邮箱<input v-model="email" name="email" type="email" required autocomplete="username" /></label>
        <label class="field">密码<input v-model="password" name="password" type="password" required autocomplete="current-password" /></label>
        <label class="field">动态验证码<input v-model="code" name="code" inputmode="numeric" pattern="[0-9]{6}"
          required maxlength="6" autocomplete="one-time-code" placeholder="6 位数字" /></label>
        <p v-if="loginNotice" role="alert" data-testid="login-notice">{{ loginNotice }}</p>
        <button class="primary" type="submit" :disabled="busy" data-testid="login">{{ busy ? '请稍候…' : '登录' }}</button>
      </form>
    </section>
  </main>
</template>
<style scoped>
.entry{min-height:100dvh;display:grid;place-items:center;padding:20px;background:linear-gradient(125deg,#eef4f6,#f7fafb)}
.gate{width:min(420px,100%);padding:36px;box-shadow:0 16px 48px #1325410a}
h1{margin:30px 0 8px}.choices{display:grid;gap:12px;margin:28px 0 8px}
.choices button{display:flex;align-items:center;gap:14px;padding:16px;border:1px solid var(--edge);border-radius:8px}
.choices button:hover{background:var(--wash);border-color:var(--accent)}
button svg{margin-left:auto;color:var(--accent)}
[role=alert]{color:var(--alert);margin-top:16px}
</style>
