<script lang="ts">
export type ChannelName =
  'whatsapp' | 'email' | 'phone' | 'linkedin' | 'facebook' | 'instagram' | 'x' | 'tiktok';
const handset =
  'M8 5.5c.7-.1 1 .3 1.3 1l1 2.3c.2.5 0 .9-.4 1.3l-1 1c.8 1.8 2.3 3.1 4.2 4l1-1.3c.4-.5.8-.5 1.4-.3l2.4 1.2c.6.3.6.7.5 1.3-.3 2-2.7 2.9-4.6 2.3-4-1.1-8.2-5.5-8.3-9.3 0-1.6 1.1-3.4 2.5-3.5Z';
const note = 'M12 5h3c.3 2.1 1.4 3.4 4 3.8v3a8 8 0 0 1-4-1.4v4.2a5 5 0 1 1-6-4.9v3.1a2 2 0 1 0 3 1.8Z';
</script>

<script setup lang="ts">
import { useId } from 'vue';
withDefaults(defineProps<{ name: ChannelName; size?: number; title?: string }>(), { size: 20 });
const sunset = useId();
</script>

<template>
  <svg
    :width="size"
    :height="size"
    viewBox="0 0 24 24"
    class="shrink-0"
    fill="var(--gs-icon-white)"
    :role="title ? 'img' : undefined"
    :aria-label="title"
    :aria-hidden="!title"
  >
    <title v-if="title">{{ title }}</title>
    <g v-if="name === 'whatsapp'">
      <path fill="var(--gs-icon-whatsapp)" d="M2.6 17.2a10.7 10.7 0 1 1 4.2 4.1L1 23Z" />
      <path :d="handset" />
    </g>
    <g v-else-if="name === 'email'">
      <rect x="1" y="4" width="22" height="16" rx="3" fill="var(--gs-icon-email)" />
      <path d="m3 6.5 9 7 9-7" fill="none" stroke="var(--gs-icon-white)" stroke-width="1.8" />
    </g>
    <path
      v-else-if="name === 'phone'"
      :d="handset"
      transform="translate(-6 -6) scale(1.5)"
      fill="var(--gs-icon-phone)"
    />
    <g v-else-if="name === 'linkedin'">
      <rect x="1" y="1" width="22" height="22" rx="4" fill="var(--gs-icon-linkedin)" />
      <circle cx="6.4" cy="6.5" r="1.9" />
      <path
        d="M4.8 10H8v9H4.8Zm5.3 0h3v1.2c2.2-2.9 6.4-1.9 6.4 2.4V19h-3.2v-4.8c0-2.6-3-2.5-3 0V19h-3.2Z"
      />
    </g>
    <g v-else-if="name === 'facebook'">
      <circle cx="12" cy="12" r="11" fill="var(--gs-icon-facebook)" />
      <path
        d="M10.5 23v-8.5H8v-3.3h2.5V9c0-3.1 2-4.6 4.7-4.6l2.4.2v3h-1.8c-1.3 0-1.7.7-1.7 1.7v1.9h3.3l-.5 3.3h-2.8V23Z"
      />
    </g>
    <g v-else-if="name === 'instagram'">
      <defs>
        <linearGradient :id="sunset" x1="0" y1="1" x2=".75" y2="0">
          <stop stop-color="var(--gs-icon-sunset)" />
          <stop offset=".5" stop-color="var(--gs-icon-rose)" />
          <stop offset="1" stop-color="var(--gs-icon-violet)" />
        </linearGradient>
      </defs>
      <rect x="1" y="1" width="22" height="22" rx="6" :fill="`url(#${sunset})`" />
      <g fill="none" stroke="var(--gs-icon-white)" stroke-width="1.8">
        <rect x="4.7" y="4.7" width="14.6" height="14.6" rx="4.5" />
        <circle cx="12" cy="12" r="3.55" />
      </g>
      <circle cx="16.8" cy="7.4" r="1" />
    </g>
    <g v-else>
      <rect x="1" y="1" width="22" height="22" rx="5" fill="var(--gs-icon-black)" />
      <path
        v-if="name === 'x'"
        fill-rule="evenodd"
        d="M4 5h5.1l3.9 5.2L17.6 5h2L14 11.4 20 19h-5.1l-4.2-5.4L6 19H4l5.8-6.6ZM7 6.5l8.7 11h1.4l-8.6-11Z"
      />
      <g v-else>
        <path :d="note" transform="translate(-.8 -.7)" fill="var(--gs-icon-aqua)" />
        <path :d="note" transform="translate(.8 .7)" fill="var(--gs-icon-red)" />
        <path :d="note" />
      </g>
    </g>
  </svg>
</template>
