<script lang="ts" setup>
import type { ChannelProvider } from '#/api/channels';

import { computed } from 'vue';

defineOptions({ name: 'ChannelPlatformIcon' });

const props = withDefaults(
  defineProps<{
    muted?: boolean;
    provider: ChannelProvider | string;
    size?: 'lg' | 'md' | 'sm';
  }>(),
  {
    muted: false,
    size: 'md',
  },
);

const tileClass = computed(() => {
  switch (props.size) {
    case 'sm': {
      return 'size-6 rounded-[6px]';
    }
    case 'lg': {
      return 'size-11 rounded-[10px]';
    }
    default: {
      return 'size-9 rounded-[8px]';
    }
  }
});

const svgClass = computed(() => {
  switch (props.size) {
    case 'sm': {
      return 'size-3.5';
    }
    case 'lg': {
      return 'size-6';
    }
    default: {
      return 'size-5';
    }
  }
});

const brandClass = computed(() => {
  switch (props.provider) {
    case 'facebook': {
      return 'cpi-tile--facebook';
    }
    case 'instagram': {
      return 'cpi-tile--instagram';
    }
    case 'linkedin': {
      return 'bg-[var(--gs-platform-linkedin)]';
    }
    case 'tiktok': {
      return 'cpi-tile--tiktok';
    }
    case 'whatsapp': {
      return 'cpi-tile--whatsapp';
    }
    case 'x': {
      return 'cpi-tile--x';
    }
    default: {
      return 'cpi-tile--fallback';
    }
  }
});
</script>

<template>
  <span
    aria-hidden="true"
    class="cpi-tile inline-flex shrink-0 items-center justify-center"
    :class="[tileClass, brandClass, muted && 'cpi-tile--muted']"
  >
    <!-- Facebook -->
    <svg
      v-if="provider === 'facebook'"
      :class="svgClass"
      viewBox="0 0 24 24"
      fill="currentColor"
    >
      <path
        d="M14.1 21v-8.1h2.7l.4-3.2h-3.1V7.7c0-.9.3-1.6 1.6-1.6h1.7V3.3c-.3 0-1.3-.1-2.5-.1-2.4 0-4.1 1.5-4.1 4.2v2.3H8.1v3.2h2.7V21h3.3z"
      />
    </svg>

    <!-- Instagram -->
    <svg
      v-else-if="provider === 'instagram'"
      :class="svgClass"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <rect x="3" y="3" width="18" height="18" rx="5" />
      <circle cx="12" cy="12" r="4" />
      <circle cx="17.5" cy="6.5" r="1" fill="currentColor" stroke="none" />
    </svg>

    <!-- LinkedIn -->
    <svg
      v-else-if="provider === 'linkedin'"
      :class="svgClass"
      viewBox="0 0 24 24"
      fill="currentColor"
    >
      <circle cx="5" cy="5" r="2" />
      <path d="M3.2 8.5h3.6V21H3.2zM9.5 8.5H13v1.7c.8-1.3 2.2-2 3.8-2 3.3 0 4.7 2 4.7 5.6V21h-3.7v-6.7c0-1.8-.5-2.9-2.1-2.9-1.7 0-2.5 1.2-2.5 3V21H9.5z" />
    </svg>

    <!-- X -->
    <svg
      v-else-if="provider === 'x'"
      :class="svgClass"
      viewBox="0 0 24 24"
      fill="currentColor"
    >
      <path
        d="M17.8 3.5h2.9l-6.4 7.3 7.5 9.7h-5.9l-4.6-6-5.2 6H3.2l6.8-7.8L2.8 3.5h6l4.1 5.4 4.9-5.4zm-1 15.3h1.6L7.9 5.1H6.2l10.6 13.7z"
      />
    </svg>

    <!-- TikTok -->
    <svg
      v-else-if="provider === 'tiktok'"
      :class="svgClass"
      viewBox="0 0 24 24"
      fill="currentColor"
    >
      <path
        d="M16.6 5.8a4.7 4.7 0 0 1-1.3-2.8h-2.8v12.1a2.3 2.3 0 1 1-1.6-2.2V10a5.1 5.1 0 1 0 4.4 5.1V9a7.4 7.4 0 0 0 4.3 1.4V7.6a4.7 4.7 0 0 1-3-1.8z"
      />
    </svg>

    <!-- WhatsApp -->
    <svg
      v-else-if="provider === 'whatsapp'"
      :class="svgClass"
      viewBox="0 0 24 24"
      fill="currentColor"
    >
      <path
        d="M12 3a8.9 8.9 0 0 0-7.7 13.4L3 21l4.8-1.3A8.9 8.9 0 1 0 12 3zm0 16.3a7.4 7.4 0 0 1-3.8-1l-.3-.2-2.8.7.7-2.7-.2-.3A7.4 7.4 0 1 1 12 19.3zm4.1-5.5c-.2-.1-1.3-.7-1.5-.7-.2-.1-.4-.1-.5.1l-.7.9c-.1.1-.3.2-.5.1a6.1 6.1 0 0 1-1.8-1.1 6.6 6.6 0 0 1-1.2-1.6c-.1-.2 0-.3.1-.4l.3-.4c.1-.1.2-.2.2-.4s0-.3-.1-.4l-.7-1.6c-.2-.4-.4-.4-.5-.4h-.5a.9.9 0 0 0-.6.3 2.7 2.7 0 0 0-.8 2 4.7 4.7 0 0 0 1 2.5 10.7 10.7 0 0 0 4.1 3.6c.6.2 1 .4 1.4.5.6.2 1.1.2 1.5.1.5-.1 1.3-.5 1.5-1.1.2-.5.2-1 .1-1.1-.1-.1-.2-.2-.4-.3z"
      />
    </svg>

    <!-- Fallback -->
    <svg
      v-else
      :class="svgClass"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M3.6 9h16.8M3.6 15h16.8" />
    </svg>
  </span>
</template>

<style scoped>
.cpi-tile {
  color: var(--gs-platform-fg);
  border: 1px solid rgba(15, 23, 42, 0.08);
}

.cpi-tile--facebook {
  background: var(--gs-platform-facebook);
}

.cpi-tile--instagram {
  background: var(--gs-platform-instagram);
}

.cpi-tile--x {
  background: var(--gs-platform-x);
  border-color: rgba(255, 255, 255, 0.14);
}

.cpi-tile--tiktok {
  background: var(--gs-platform-tiktok);
  border-color: rgba(255, 255, 255, 0.14);
}

.cpi-tile--whatsapp {
  background: var(--gs-platform-whatsapp);
}

.cpi-tile--fallback {
  background: var(--gs-surface-2);
  color: var(--gs-fg-2);
  border-color: var(--gs-border);
}

.cpi-tile--muted {
  filter: grayscale(1);
  opacity: 0.45;
}
</style>
