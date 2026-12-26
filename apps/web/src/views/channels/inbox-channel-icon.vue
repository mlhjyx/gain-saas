<script setup lang="ts">
defineProps<{ channel: string }>();
</script>

<template>
  <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <g v-if="channel === 'email'">
      <rect x="2" y="4" width="20" height="16" rx="3" />
      <path d="m3 6 9 6 9-6" />
    </g>
    <g v-else-if="channel === 'whatsapp'">
      <path d="M4 17a10 10 0 1 1 3 3L2 22Z" />
      <path fill="currentColor" stroke="none" d="M7 7q1-1 2 0l1.5 3-1.2 1.4q1 2.2 3.5 3.1l1.4-1.4 3.2 1.5q.2 3.2-3 3Q9 16 6.6 10 6 8 7 7Z" />
    </g>
    <path v-else-if="channel === 'batches'" d="M22 2 2 10l8 3 4 9 8-20-12 11" />
    <path v-else-if="channel === 'compose'" d="m20 2 2 2-11 11-4 1 1-4ZM12 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-8" />
    <path v-else d="M4 3h11q2 0 2 2v7q0 2-2 2H8l-5 4V5q0-2 1-2Zm17 6v12l-5-3H9" />
  </svg>
</template>
