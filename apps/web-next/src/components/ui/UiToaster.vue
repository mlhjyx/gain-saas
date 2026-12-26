<script setup lang="ts">
import { Toaster } from 'vue-sonner';
import 'vue-sonner/style.css';
</script>

<template>
  <Toaster class="gs-toaster" position="top-right" :duration="3500" rich-colors />
</template>

<style>
.gs-toaster[data-sonner-toaster] {
  font-family: var(--gs-font-sans);
  --border-radius: var(--gs-radius-md);
}

.gs-toaster[data-sonner-toaster][data-sonner-theme='light'],
.gs-toaster[data-sonner-toaster][data-sonner-theme='dark'],
.gs-toaster[data-sonner-toaster] {
  --normal-bg: var(--gs-bg-elevated);
  --normal-bg-hover: var(--gs-bg-surface-hover);
  --normal-border: var(--gs-border-default);
  --normal-border-hover: var(--gs-border-strong);
  --normal-text: var(--gs-ink-primary);

  --success-bg: var(--gs-pine-bg);
  --success-border: var(--gs-pine-border);
  --success-text: var(--gs-pine-ink);

  --info-bg: var(--gs-maritime-bg);
  --info-border: var(--gs-maritime-border);
  --info-text: var(--gs-maritime-ink);

  --warning-bg: var(--gs-brass-bg);
  --warning-border: var(--gs-brass-border);
  --warning-text: var(--gs-brass-ink);

  --error-bg: var(--gs-cinnabar-bg);
  --error-border: var(--gs-cinnabar-border);
  --error-text: var(--gs-cinnabar-ink);
}

.gs-toaster[data-sonner-toaster] [data-sonner-toast][data-styled='true'] {
  padding: 13px 15px;
  border-width: 1px;
  border-style: solid;
  box-shadow: var(--gs-shadow-warm-float);
  font-size: var(--gs-text-compact);
  line-height: 1.45;
  backdrop-filter: blur(12px);
}

.gs-toaster[data-sonner-toaster] [data-sonner-toast][data-styled='true'] [data-title] {
  font-weight: 600;
  letter-spacing: -0.01em;
}

.gs-toaster[data-sonner-toaster] [data-sonner-toast][data-styled='true'] [data-description] {
  color: var(--gs-ink-secondary);
}

.gs-toaster[data-sonner-toaster]
  [data-rich-colors='true'][data-sonner-toast][data-styled='true']
  [data-description] {
  color: inherit;
  opacity: 0.9;
}

.gs-toaster[data-sonner-toaster] [data-sonner-toast]:focus-visible {
  outline: 2px solid var(--gs-focus-ring);
  outline-offset: 2px;
  box-shadow: var(--gs-shadow-warm-float), 0 0 0 4px var(--gs-focus-ring-halo);
}
</style>
