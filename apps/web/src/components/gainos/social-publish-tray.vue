<script lang="ts" setup>
/**
 * 全局右下角「后台内容发布托盘」（非阻塞）。
 *
 * - 挂载于 BasicLayout（脱离 <RouterView>），确认发布后立即关闭弹窗并释放页面焦点；
 * - 用户可继续编写下一条内容或自由切换至系统任意页面，上传与建批在后台静默推进；
 * - 失败稿件受 beforeunload 保护且禁止静默关闭，提供原幂等键重试、恢复编辑与二次确认放弃；
 * - 若文档上传队列托盘（UploadQueueTray）同时可见，桌面横向并排、窄屏协同折叠避免重叠。
 */
import type { GainosUserInfo } from '#/api/core/user';
import type { SocialPublishJob } from '#/stores/social-publish-queue';

import { computed, onMounted, onUnmounted, watch } from 'vue';
import { useRouter } from 'vue-router';
import { Button } from 'ant-design-vue';

import { IconifyIcon } from '@vben/icons';
import { useMediaQuery } from '@vueuse/core';
import { useUserStore } from '@vben/stores';

import { AUTH_SESSION_CHANGING_KEY } from '#/api/core/auth';
import { feedback } from '#/feedback';
import { $t } from '#/locales';
import { useSocialPublishQueueStore } from '#/stores/social-publish-queue';
import { useUploadQueueStore } from '#/stores/upload-queue';
import ChannelPlatformIcon from '#/views/settings/channel-platform-icon.vue';

defineOptions({ name: 'SocialPublishTray' });

const router = useRouter();
const userStore = useUserStore();
const queue = useSocialPublishQueueStore();
const uploadQueue = useUploadQueueStore();
const isNarrowViewport = useMediaQuery('(max-width: 820px)');

function onCrossTabAuthChange(event: StorageEvent): void {
  if (event.key === AUTH_SESSION_CHANGING_KEY && event.newValue) queue.invalidateSession();
}

function onBeforeUnload(event: BeforeUnloadEvent): void {
  if (!queue.needsUnloadGuard) return;
  event.preventDefault();
  event.returnValue = '';
}

onMounted(() => {
  window.addEventListener('storage', onCrossTabAuthChange);
  window.addEventListener('beforeunload', onBeforeUnload);
});

onUnmounted(() => {
  window.removeEventListener('storage', onCrossTabAuthChange);
  window.removeEventListener('beforeunload', onBeforeUnload);
});

watch(
  () => {
    const user = userStore.userInfo as GainosUserInfo | null;
    return user?.workspaceId && user.userId
      ? JSON.stringify([user.workspaceId, user.userId])
      : null;
  },
  (scope) => {
    queue.setSessionScope(scope);
  },
  { immediate: true },
);

const shouldRender = computed(() => queue.jobs.length > 0);
const uploadTrayVisible = computed(() => uploadQueue.items.length > 0 && !uploadQueue.trayDismissed);

// 窄屏双向协同：任一托盘展开时自动收起另一托盘，避免重叠遮挡（N3）。
watch(
  [isNarrowViewport, shouldRender, () => queue.collapsed, uploadTrayVisible],
  ([narrow, visible, collapsed, hasUpload]) => {
    if (narrow && visible && !collapsed && hasUpload && !uploadQueue.trayCollapsed) {
      uploadQueue.setTrayCollapsed(true);
    }
  },
  { immediate: true },
);

watch(
  () => uploadQueue.trayCollapsed,
  (uploadCollapsed) => {
    if (isNarrowViewport.value && !uploadCollapsed && shouldRender.value && !queue.collapsed) {
      queue.setCollapsed(true);
    }
  },
);

const canCloseTray = computed(() => !queue.hasActiveJobs && queue.failedCount === 0);

const headerTone = computed<'active' | 'done' | 'failed'>(() => {
  if (queue.hasActiveJobs) return 'active';
  if (queue.failedCount > 0) return 'failed';
  return 'done';
});

const headerTitle = computed(() => {
  if (queue.hasActiveJobs) {
    return $t('gainosChannels.publishing.bgTrayActive', { count: queue.activeCount });
  }
  if (queue.failedCount > 0) {
    return $t('gainosChannels.publishing.bgTrayFailed', { count: queue.failedCount });
  }
  return $t('gainosChannels.publishing.bgTrayDone', { count: queue.acceptedCount });
});

function stageLabel(job: SocialPublishJob): string {
  if (job.stage === 'uploading') {
    return $t('gainosChannels.publishing.bgStageUploading', {
      done: job.uploadedFiles,
      total: Math.max(1, job.totalFiles),
    });
  }
  if (job.stage === 'submitting') {
    return $t('gainosChannels.publishing.bgStageSubmitting');
  }
  if (job.stage === 'accepted') {
    return $t('gainosChannels.publishing.bgStageAccepted');
  }
  return $t('gainosChannels.publishing.bgStageFailed');
}

function isDeterminateUpload(job: SocialPublishJob): boolean {
  return job.stage === 'uploading' && job.totalFiles > 0;
}

function uploadPercent(job: SocialPublishJob): number {
  return Math.max(12, Math.round((job.uploadedFiles / Math.max(1, job.totalFiles)) * 80));
}

/** 先等待路由导航真正成功后再清除已受理回执，避免在离开确认框点取消后回执丢失（N2）。 */
async function goHistory(jobId: string) {
  await router.push('/publishing/history');
  if (router.currentRoute.value.path === '/publishing/history') {
    queue.dismiss(jobId);
  }
}

/** 失败稿件恢复到内容发布页继续编辑（同页由发布页响应式消费，跨页导航取消时自动清理待恢复状态，B2）。 */
async function recoverToEditor(job: SocialPublishJob) {
  const req = queue.requestRecovery(job.id);
  if (!req) return;
  if (router.currentRoute.value.path !== '/publishing') {
    await router.push('/publishing');
    if (router.currentRoute.value.path !== '/publishing') {
      queue.clearRecovery(req.seq);
    }
  }
}

/** 放弃失败稿件前弹出明确二次确认，防止误关永久丢稿（B2）。 */
function askDiscardFailed(job: SocialPublishJob) {
  feedback.confirm({
    cancelText: $t('gainosChannels.cancel'),
    content: $t('gainosChannels.publishing.bgDiscardConfirmContent'),
    okText: $t('gainosChannels.publishing.bgDiscard'),
    okType: 'danger',
    title: $t('gainosChannels.publishing.bgDiscardConfirmTitle'),
    onOk: () => {
      queue.dismiss(job.id, true);
    },
  });
}
</script>

<template>
  <aside
    v-if="shouldRender"
    class="spt-host"
    :class="{ 'is-shifted': uploadTrayVisible }"
    aria-live="polite"
    :aria-label="$t('gainosChannels.publishing.bgTrayTitle')"
  >
    <!-- 折叠态：极简右下角胶囊，完全不占主屏空间 -->
    <button
      v-if="queue.collapsed"
      type="button"
      class="spt-pill"
      :class="`is-${headerTone}`"
      @click="queue.setCollapsed(false)"
    >
      <span class="spt-dot" :class="`is-${headerTone}`" aria-hidden="true" />
      <span class="spt-pill__text">{{ headerTitle }}</span>
      <IconifyIcon icon="lucide:chevron-up" class="size-3.5 text-[var(--gs-fg-muted)]" />
    </button>

    <!-- 展开态：轻巧非阻塞后台任务浮卡 -->
    <div v-else class="spt-card">
      <div class="spt-head">
        <div class="spt-head__title">
          <span class="spt-dot" :class="`is-${headerTone}`" aria-hidden="true" />
          <span>{{ headerTitle }}</span>
        </div>
        <div class="spt-head__actions">
          <button
            type="button"
            class="spt-icon-btn"
            :title="$t('gainosChannels.publishing.bgTrayCollapse')"
            :aria-label="$t('gainosChannels.publishing.bgTrayCollapse')"
            @click="queue.setCollapsed(true)"
          >
            <IconifyIcon icon="lucide:chevron-down" class="size-4" />
          </button>
          <button
            v-if="canCloseTray"
            type="button"
            class="spt-icon-btn"
            :title="$t('gainosChannels.publishing.bgTrayClose')"
            :aria-label="$t('gainosChannels.publishing.bgTrayClose')"
            @click="queue.clearAccepted()"
          >
            <IconifyIcon icon="lucide:x" class="size-4" />
          </button>
        </div>
      </div>

      <ul class="spt-list">
        <li v-for="job in queue.jobs" :key="job.id" class="spt-item">
          <div class="spt-item__top">
            <div class="spt-icons">
              <ChannelPlatformIcon
                v-for="provider in job.providers"
                :key="provider"
                :provider="provider"
                size="sm"
              />
            </div>
            <div class="spt-item__info">
              <div class="spt-item__summary">
                <span class="spt-item__targets">
                  {{ $t('gainosChannels.publishing.bgJobTargets', { count: job.totalTargets }) }}
                </span>
                <span class="spt-item__stage" :class="`is-${job.stage}`">
                  {{ stageLabel(job) }}
                </span>
              </div>
              <p v-if="job.previewText" class="spt-item__excerpt">
                {{ job.previewText }}
              </p>
            </div>
          </div>

          <!-- 无障碍进度条：不确定阶段不报固定百分比，提供清晰 aria-label（N4） -->
          <div
            v-if="job.stage === 'uploading' || job.stage === 'submitting'"
            class="spt-progress"
            role="progressbar"
            :aria-label="stageLabel(job)"
            :aria-valuenow="isDeterminateUpload(job) ? uploadPercent(job) : undefined"
            :aria-valuemin="isDeterminateUpload(job) ? 0 : undefined"
            :aria-valuemax="isDeterminateUpload(job) ? 100 : undefined"
          >
            <span
              class="spt-progress__bar"
              :class="{ 'is-indeterminate': !isDeterminateUpload(job) }"
              :style="isDeterminateUpload(job) ? { width: `${uploadPercent(job)}%` } : undefined"
            />
          </div>

          <p v-if="job.stage === 'failed' && job.errorText" class="spt-error">
            {{ job.errorText }}
          </p>

          <div v-if="job.stage === 'accepted'" class="spt-item__actions">
            <Button
              size="small"
              type="link"
              @click="goHistory(job.id)"
            >
              {{ $t('gainosChannels.publishing.bgViewHistory') }}
            </Button>
            <Button
              size="small"
              type="text"
              @click="queue.dismiss(job.id)"
            >
              {{ $t('gainosChannels.publishing.bgTrayClose') }}
            </Button>
          </div>

          <div v-else-if="job.stage === 'failed'" class="spt-item__actions">
            <Button
              size="small"
              type="primary"
              @click="queue.retry(job.id)"
            >
              {{ $t('gainosChannels.publishing.bgRetry') }}
            </Button>
            <Button
              size="small"
              @click="recoverToEditor(job)"
            >
              {{ $t('gainosChannels.publishing.bgRecover') }}
            </Button>
            <Button
              size="small"
              type="text"
              danger
              @click="askDiscardFailed(job)"
            >
              {{ $t('gainosChannels.publishing.bgDiscard') }}
            </Button>
          </div>
        </li>
      </ul>
    </div>
  </aside>
</template>

<style scoped>
.spt-host {
  position: fixed;
  right: 24px;
  bottom: calc(68px + var(--gs-flow-bar-h, 0px));
  z-index: 230;
  pointer-events: auto;
}

.spt-host.is-shifted {
  right: 420px;
}

@media (max-width: 820px) {
  .spt-host.is-shifted {
    right: 20px;
    bottom: calc(122px + var(--gs-flow-bar-h, 0px));
  }
}

.spt-pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 38px;
  padding: 0 14px;
  border: 1px solid var(--gs-border-strong);
  border-radius: 9999px;
  background: var(--gs-surface);
  color: var(--gs-fg);
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  box-shadow: var(--gs-shadow-tooltip);
  cursor: pointer;
  transition: border-color 140ms ease, transform 140ms ease;
}

.spt-pill:hover {
  border-color: var(--gs-accent);
}

.spt-pill:focus-visible {
  outline: 2px solid var(--gs-accent);
  outline-offset: 2px;
}

.spt-card {
  width: min(364px, calc(100vw - 32px));
  border: 1px solid var(--gs-border-strong);
  border-radius: 12px;
  background: var(--gs-surface);
  box-shadow: var(--gs-shadow-tooltip);
  overflow: hidden;
}

.spt-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px 10px 14px;
  border-bottom: 1px solid var(--gs-divider);
  background: var(--gs-surface-3);
}

.spt-head__title {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  font-weight: 600;
  color: var(--gs-fg);
}

.spt-head__actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
}

.spt-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--gs-fg-muted);
  cursor: pointer;
  transition: background-color 140ms ease, color 140ms ease;
}

.spt-icon-btn:hover {
  background: var(--gs-surface-2);
  color: var(--gs-fg);
}

.spt-dot {
  width: 8px;
  height: 8px;
  border-radius: 9999px;
  flex-shrink: 0;
}

.spt-dot.is-active {
  background: var(--gs-accent);
  animation: spt-pulse 1.4s ease-in-out infinite;
}

.spt-dot.is-done {
  background: var(--gs-success);
}

.spt-dot.is-failed {
  background: var(--gs-danger);
}

@keyframes spt-pulse {
  0%, 100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.45;
    transform: scale(0.85);
  }
}

.spt-list {
  margin: 0;
  padding: 10px 12px;
  list-style: none;
  display: grid;
  gap: 10px;
  max-height: 280px;
  overflow-y: auto;
}

.spt-item {
  display: grid;
  gap: 8px;
  padding: 10px;
  border: 1px solid var(--gs-border);
  border-radius: 10px;
  background: var(--gs-surface-3);
}

.spt-item__top {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  min-width: 0;
}

.spt-icons {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  padding-top: 1px;
}

.spt-item__info {
  display: grid;
  gap: 2px;
  min-width: 0;
  flex: 1 1 auto;
}

.spt-item__summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.spt-item__targets {
  font-size: 12px;
  font-weight: 600;
  color: var(--gs-fg);
}

.spt-item__stage {
  font-size: 11px;
  font-weight: 500;
  color: var(--gs-fg-muted);
}

.spt-item__stage.is-uploading,
.spt-item__stage.is-submitting {
  color: var(--gs-accent-fg);
}

.spt-item__stage.is-accepted {
  color: var(--gs-success-fg);
}

.spt-item__stage.is-failed {
  color: var(--gs-danger-fg);
}

.spt-item__excerpt {
  margin: 0;
  font-size: 12px;
  color: var(--gs-fg-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.spt-progress {
  position: relative;
  height: 4px;
  border-radius: 9999px;
  background: var(--gs-surface-2);
  overflow: hidden;
}

.spt-progress__bar {
  display: block;
  height: 100%;
  border-radius: 9999px;
  background: var(--gs-accent);
  transition: width 220ms ease;
}

.spt-progress__bar.is-indeterminate {
  width: 45%;
  animation: spt-slide 1.2s ease-in-out infinite;
}

@keyframes spt-slide {
  0% {
    transform: translateX(-100%);
  }
  100% {
    transform: translateX(260%);
  }
}

.spt-error {
  margin: 0;
  font-size: 12px;
  line-height: 1.45;
  color: var(--gs-danger-fg);
  word-break: break-word;
}

.spt-item__actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  flex-wrap: wrap;
}
</style>
