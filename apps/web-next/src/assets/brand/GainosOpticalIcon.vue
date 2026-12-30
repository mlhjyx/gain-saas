<script lang="ts">
// Paths share a 24-unit grid. Legacy names stay available to existing pages.
const people =
  'M2 20v-1.5c0-2.6 2.8-4.5 6.5-4.5s6.5 1.9 6.5 4.5V20H2ZM5 7.5a3.5 3.5 0 1 0 7 0 3.5 3.5 0 1 0-7 0ZM15 4.2a3.5 3.5 0 0 1 0 6.6M17 14.4c3.2.6 5 2.2 5 4.1V20h-4';
const globe =
  'M2 12a10 10 0 1 0 20 0 10 10 0 1 0-20 0ZM2 12h20M12 2c-5.6 5.2-5.6 14.8 0 20 5.6-5.2 5.6-14.8 0-20Z';
const icons = {
  today: 'M20.5 11v7a2.5 2.5 0 0 1-2.5 2.5H6A2.5 2.5 0 0 1 3.5 18V6A2.5 2.5 0 0 1 6 3.5h9M8 11.5l3.5 3.5L21 4.5',
  sourcing: 'M2 12a10 10 0 1 0 20 0 10 10 0 1 0-20 0ZM17 7l-3.3 6.7L7 17l3.3-6.7L17 7Z',
  customers: people,
  buyers: people,
  contacts:
    'M5 3h14a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H5V3ZM3 8h3m-3 8h3m4-6.5a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0ZM8.5 17c.7-3.4 7.3-3.4 8 0',
  inbox:
    'M3.9 16.5A8.4 8.4 0 0 1 2.5 12a9.5 8.7 0 1 1 9.5 8.7q-2.1 0-4-.8l-5 1.3 1-4.7ZM8 12h.2m3.7 0h.2m3.7 0h.2',
  purchases:
    'M2 10l4-6 5 1.5M22 10l-4-6-4.2 1.2a3 3 0 0 0-2.5.7L8 9.2c1.5 2.1 3 1.5 5-.2l6 5q1.5 1.6-.8 2.7M19 14l3-4M2 10l3 3m10.2 1 2.5 2.3q1 2-1.5 2.4L13 16m3.2 2.7q-.7 2.2-2.7 1L11 18m-1 2q1.4 1.2 2.8-.6M4 15l2-2q1.6-1.4 2.6.9L6 17q-2.3.4-2-2Zm2 2q.2 2.2 2.4 1.8l2.6-3q-.1-2.1-2.4-1.9m-.2 4.9q.4 2.2 2 1l1.8-2q.5-1.6-1.2-2',
  quotes: 'M5 2.5h9l5 5v14H5ZM14 3v5h5M8 12h8m-8 4h5',
  catalog: 'M3 6.5 12 2l9 4.5v11L12 22l-9-4.5ZM3 6.5l9 4.6 9-4.6M12 11v11M7.5 4.3l9 4.5',
  social:
    'M2 12a3 3 0 1 0 6 0 3 3 0 1 0-6 0Zm13-7a3 3 0 1 0 6 0 3 3 0 1 0-6 0Zm0 14a3 3 0 1 0 6 0 3 3 0 1 0-6 0ZM7.7 10.6l7.6-4.2m-7.6 7 7.6 4.2',
  analytics: 'M2 21h20M4 21v-8h3v8m3 0V8h4v13m3 0V3h3v18',
  settings:
    'M19.8 10.2 21.9 10.6 21.9 13.4 19.8 13.8 18.8 16.2 20.0 18.0 18.0 20.0 16.2 18.8 13.8 19.8 13.4 21.9 10.6 21.9 10.2 19.8 7.8 18.8 6.0 20.0 4.0 18.0 5.2 16.2 4.2 13.8 2.1 13.4 2.1 10.6 4.2 10.2 5.2 7.8 4.0 6.0 6.0 4.0 7.8 5.2 10.2 4.2 10.6 2.1 13.4 2.1 13.8 4.2 16.2 5.2 18.0 4.0 20.0 6.0 18.8 7.8ZM8.6 12a3.4 3.4 0 1 0 6.8 0 3.4 3.4 0 1 0-6.8 0Z',
  shield: 'M12 2 4 5v6q0 7 8 11 8-4 8-11V5ZM8.5 12l2.5 2.5 4.7-5',
  proof: 'M14 21H4V3h13v6M8 8h5m-5 4h3m2 3a3.5 3.5 0 1 0 7 0 3.5 3.5 0 1 0-7 0Zm6 2.5 3 3',
  outreach: 'M2 10 22 2l-8 20-3.5-8.5ZM10.5 13.5 22 2',
  handover: 'M3 7h17m-4-4 4 4-4 4m5 6H4m4-4-4 4 4 4',
  rules: 'M3 6h5m4 0h9M3 12h11m4 0h3M3 18h4m4 0h10M8 4h4v4H8Zm6 6h4v4h-4Zm-7 6h4v4H7Z',
  vault: 'M4 10h16v11H4ZM7 10V7a5 5 0 0 1 10 0v3m-5 4v3',
  ai: 'M10 3q.7 8.3 8 9-7.3.7-8 9-.7-8.3-8-9 7.3-.7 8-9ZM19 2v6m-3-3h6',
  customs: 'M2 8l10-6 10 6H2Zm3 3v6m5-6v6m4-6v6m5-6v6M2 21h20',
  web: globe,
  globe,
  verified: 'M12 2l3 2 4 .5.5 4 2 3.5-2 3.5-.5 4-4 .5-3 2-3-2-4-.5-.5-4-2-3.5 2-3.5.5-4L9 4ZM8 12l3 3 5-6',
  bell: 'M5.5 10a6.5 6.5 0 0 1 13 0c0 4 1 5 2 6.5q.8 1.5-1 1.5h-15q-1.8 0-1-1.5c1-1.5 2-2.5 2-6.5ZM12 2v1.5m-2 17q2 2 4 0',
  tasks: 'M3 3h18v18H3ZM7 12l3.5 3.5L17 8.7',
  copy: 'M8 8h13v13H8ZM4 16H3V3h13v1',
  calendar: 'M3 5h18v16H3ZM7 2v6m10-6v6M3 11h18',
  filter: 'M2.5 4h19L14 13v6l-4 2v-8Z',
  sort: 'M7 21V3L3 7m4-4 4 4m6-4v18l-4-4m4 4 4-4',
};
export type GainosOpticalIconName = keyof typeof icons;
</script>

<script setup lang="ts">
withDefaults(
  defineProps<{
    name: GainosOpticalIconName;
    size?: number | string;
    title?: string;
    active?: boolean;
  }>(),
  { size: 20 },
);
</script>

<template>
  <svg
    class="gainos-optical-icon shrink-0"
    :class="active ? 'text-brand-vivid' : 'text-ink-primary'"
    :width="size"
    :height="size"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.6"
    stroke-linecap="round"
    stroke-linejoin="round"
    :role="title ? 'img' : undefined"
    :aria-label="title"
    :aria-hidden="!title"
  >
    <title v-if="title">{{ title }}</title>
    <path :d="icons[name]" vector-effect="non-scaling-stroke" />
  </svg>
</template>
