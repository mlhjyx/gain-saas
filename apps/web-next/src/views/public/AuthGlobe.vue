<script setup lang="ts">
import { atelierMedia } from '@/assets/generated';
</script>

<template>
  <aside class="gs-halftone-stage hidden border-l border-border-subtle lg:block" aria-hidden="true">
    <div class="sticky top-0 grid h-[calc(100dvh-60px)] place-items-center">
      <img
        :src="atelierMedia.loginHalftoneGlobeV2"
        width="1024"
        height="1024"
        loading="lazy"
        decoding="async"
        fetchpriority="low"
        alt=""
        data-halftone-globe
        class="pointer-events-none w-full max-w-[calc(100dvh-60px)] select-none"
      />
    </div>
  </aside>
</template>
