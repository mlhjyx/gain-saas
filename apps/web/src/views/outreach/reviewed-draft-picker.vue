<script setup lang="ts">
import type { ReviewedDraft } from '#/api/reviewed-drafts';

defineProps<{
  purpose: ReviewedDraft['purpose'];
  options: ReviewedDraft[];
  active?: ReviewedDraft;
  edited: boolean;
  disabled?: boolean;
}>();
const emit = defineEmits<{ choose: [id: string]; clear: [] }>();
const names = { email: '邮件', whatsapp: 'WhatsApp 回复', social: '公开社媒' };
</script>

<template>
  <section v-if="options.length || active || edited" class="reviewed" data-gs="reviewed-draft">
    <details>
      <summary>{{ names[purpose] }} · 选择已复核稿件（{{ options.length }}）</summary>
      <p>填入会替换现有正文，仍需按原流程提交。</p>
      <article v-for="draft in options" :key="draft.id">
        <strong>{{ draft.products.join('、') || '公司资料' }} · 卖家 {{ draft.companyId.slice(-8) }}</strong>
        <small>事实版本 {{ draft.versions.join('、') }} · 稿件 {{ draft.id.slice(-8) }}</small>
        <p>{{ draft.text.slice(0, 120) }}{{ draft.text.length > 120 ? '…' : '' }}</p>
        <button type="button" :disabled="disabled" @click="emit('choose', draft.id)">填入此稿</button>
      </article>
    </details>
    <p v-if="active" role="status">已选 {{ active.products.join('、') || '公司资料' }} · 版本 {{ active.versions.join('、') }} · 稿件 {{ active.id.slice(-8) }}</p>
    <p v-if="edited" role="alert">内容已改，原复核失效。请到公司资料重新核对，或清空后手写。</p>
    <button v-if="active || edited" type="button" :disabled="disabled" @click="emit('clear')">清空稿件</button>
  </section>
</template>

<style scoped>
.reviewed { display: grid; gap: 6px; min-width: 0; padding: 10px 12px; border-radius: 8px; background: var(--gs-surface-2); overflow-wrap: anywhere; font-size: 13px; }
summary { cursor: pointer; font-weight: 600; }
article { display: grid; gap: 4px; margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--gs-divider); }
p { margin: 4px 0 0; }
small { color: var(--gs-fg-muted); }
button { justify-self: start; cursor: pointer; color: var(--gs-accent-strong); }
button:disabled { cursor: not-allowed; opacity: .6; }
</style>
