<script setup lang="ts">
import mist from '@/assets/visual/sourcing-mist-backdrop.webp';
import compass from '@/assets/visual/prism-compass.webp';
import clear from '@/assets/visual/prism-all-clear.webp';
import plane from '@/assets/visual/prism-plane.webp';

const artwork = { mist, compass, 'all-clear': clear, plane };
withDefaults(defineProps<{ variant: keyof typeof artwork; alt?: string }>(), { alt: '' });
</script>

<template>
  <img
    :src="artwork[variant]" :alt="alt" decoding="async" draggable="false"
    :width="variant === 'mist' ? 1344 : 512" :height="variant === 'mist' ? 756 : 512"
    class="pointer-events-none max-w-full select-none mix-blend-multiply dark:mix-blend-screen"
    :class="variant === 'mist'
      ? 'object-cover dark:opacity-60 dark:[filter:invert(1)_hue-rotate(180deg)_saturate(1.45)]'
      : 'object-contain dark:rounded-2xl dark:[mask-image:radial-gradient(ellipse,black_42%,transparent_72%)] dark:[filter:invert(1)_hue-rotate(180deg)_brightness(1.8)_saturate(1.2)]'"
  />
</template>
