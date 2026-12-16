import type {
  PublishMediaKind,
  PublishOptionsMap,
} from '#/api/channels';
import type { PublishingProvider } from '#/views/channels/publish-shared';

import { computed, ref } from 'vue';
import { defineStore } from 'pinia';

import { channelError, channelsApi } from '#/api/channels';
import { $t } from '#/locales';

export interface QueuedMediaFile {
  /** 已落库校验完成的素材编号（草稿导入或已保存草稿的素材直接复用，零重复上传）。 */
  assetId?: string;
  durationSec?: number;
  file?: File;
  height?: number;
  kind: PublishMediaKind;
  width?: number;
}

export interface QueuedPlatformPayload {
  accountIds: string[];
  media: QueuedMediaFile[];
  options: PublishOptionsMap;
  provider: PublishingProvider;
}

export interface EnqueueSocialPublishInput {
  commonText: string;
  evidenceDraftId?: string;
  idempotencyKey: string;
  platforms: QueuedPlatformPayload[];
  previewText: string;
  uploads?: Map<File, { id: string; verified: boolean }>;
}

export type SocialPublishJobStage = 'accepted' | 'failed' | 'submitting' | 'uploading';

export interface SocialPublishJob {
  batchId?: string;
  commonText: string;
  createdAt: number;
  errorText: string;
  evidenceDraftId?: string;
  id: string;
  platforms: QueuedPlatformPayload[];
  previewText: string;
  providers: PublishingProvider[];
  stage: SocialPublishJobStage;
  totalFiles: number;
  totalTargets: number;
  uploadedFiles: number;
}

interface InternalJobMeta {
  sessionGeneration: number;
  uploads: Map<File, { id: string; verified: boolean }>;
}

async function sha256Hex(file: File): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()));
  return [...digest].map((part) => part.toString(16).padStart(2, '0')).join('');
}

export interface PendingRecoveryRequest {
  jobId: string;
  provider?: PublishingProvider;
  seq: number;
  text: string;
}

export const useSocialPublishQueueStore = defineStore('gainos-social-publish-queue', () => {
  const jobs = ref<SocialPublishJob[]>([]);
  const collapsed = ref(false);
  const sessionScope = ref<null | string>(null);
  const pendingRecovery = ref<null | PendingRecoveryRequest>(null);

  let sessionGeneration = 0;
  let recoverySeq = 0;
  const metaByJobId = new Map<string, InternalJobMeta>();

  const hasActiveJobs = computed(() =>
    jobs.value.some((job) => job.stage === 'uploading' || job.stage === 'submitting'),
  );
  const activeCount = computed(() =>
    jobs.value.filter((job) => job.stage === 'uploading' || job.stage === 'submitting').length,
  );
  const failedCount = computed(() =>
    jobs.value.filter((job) => job.stage === 'failed').length,
  );
  const acceptedCount = computed(() =>
    jobs.value.filter((job) => job.stage === 'accepted').length,
  );
  /** 存在进行中上传/提交，或存在尚未恢复/放弃的失败稿件时，阻止浏览器静默关闭丢稿。 */
  const needsUnloadGuard = computed(() => hasActiveJobs.value || failedCount.value > 0);

  function setSessionScope(next: null | string) {
    if (sessionScope.value === next) return;
    sessionScope.value = next;
    invalidateSession();
  }

  function invalidateSession() {
    sessionGeneration += 1;
    jobs.value = [];
    metaByJobId.clear();
    pendingRecovery.value = null;
    collapsed.value = false;
  }

  /** 将失败稿件正文请求恢复到编辑器（绑定当前会话生命周期，切会话或退出登录自动清空）。 */
  function requestRecovery(jobId: string): null | PendingRecoveryRequest {
    const job = jobs.value.find((item) => item.id === jobId && item.stage === 'failed');
    if (!job) return null;
    const req: PendingRecoveryRequest = {
      jobId: job.id,
      provider: job.providers[0],
      seq: ++recoverySeq,
      text: job.commonText || job.previewText,
    };
    pendingRecovery.value = req;
    return req;
  }

  function consumeRecovery(seq: number): null | PendingRecoveryRequest {
    const current = pendingRecovery.value;
    if (!current || current.seq !== seq) return null;
    pendingRecovery.value = null;
    return current;
  }

  function clearRecovery(seq?: number) {
    if (seq === undefined || pendingRecovery.value?.seq === seq) {
      pendingRecovery.value = null;
    }
  }

  /** Pinia Setup Store 必须实现 $reset()，供退出登录 resetAllStores() 安全调用（B1）。 */
  function $reset() {
    sessionScope.value = null;
    invalidateSession();
  }

  function setCollapsed(value: boolean) {
    collapsed.value = value;
  }

  function uniqueFileCount(platforms: QueuedPlatformPayload[]): number {
    const unique = new Set<File>();
    for (const p of platforms) {
      for (const item of p.media) {
        if (!item.assetId && item.file) unique.add(item.file);
      }
    }
    return unique.size;
  }

  async function uploadMediaOnce(
    uploads: Map<File, { id: string; verified: boolean }>,
    item: QueuedMediaFile,
    isStale: () => boolean,
    onProgress: () => void,
  ): Promise<string> {
    if (item.assetId) return item.assetId;
    if (!item.file) throw new Error($t('gainosChannels.errors.asset'));
    let record = uploads.get(item.file);
    if (!record) {
      const sha = await sha256Hex(item.file);
      if (isStale()) throw new Error('SESSION_CHANGED');
      const metadata = item.kind === 'video'
        ? {
          ...(item.durationSec === undefined ? {} : { durationMs: Math.round(item.durationSec * 1000) }),
          ...(item.height === undefined ? {} : { height: item.height }),
          ...(item.width === undefined ? {} : { width: item.width }),
        }
        : {};
      const asset = await channelsApi.declareAsset(item.file, sha, item.kind, metadata);
      if (isStale()) throw new Error('SESSION_CHANGED');
      record = { id: asset.id, verified: false };
      uploads.set(item.file, record);
    }
    if (!record.verified) {
      const uploaded = await channelsApi.uploadAsset(record.id, item.file);
      if (isStale()) throw new Error('SESSION_CHANGED');
      if (uploaded.status !== 'verified') {
        throw new Error($t('gainosChannels.errors.asset'));
      }
      record.verified = true;
      onProgress();
    }
    return record.id;
  }

  async function executeJob(jobId: string) {
    const job = jobs.value.find((item) => item.id === jobId);
    const meta = metaByJobId.get(jobId);
    if (!job || !meta) return;

    const generation = meta.sessionGeneration;
    const isStale = () => generation !== sessionGeneration || !jobs.value.some((item) => item.id === jobId);

    const verifiedCount = () => {
      let count = 0;
      for (const entry of meta.uploads.values()) {
        if (entry.verified) count += 1;
      }
      return count;
    };

    job.errorText = '';
    job.uploadedFiles = verifiedCount();
    job.stage = job.totalFiles > 0 && job.uploadedFiles < job.totalFiles ? 'uploading' : 'submitting';

    try {
      const platformAssetIds: Record<string, string[]> = {};
      const platformOptions: Record<string, PublishOptionsMap> = {};
      for (const platform of job.platforms) {
        const ids: string[] = [];
        for (const item of platform.media) {
          ids.push(
            await uploadMediaOnce(meta.uploads, item, isStale, () => {
              if (!isStale()) job.uploadedFiles = verifiedCount();
            }),
          );
        }
        platformAssetIds[platform.provider] = ids;
        platformOptions[platform.provider] = platform.options;
      }

      if (isStale()) return;
      job.stage = 'submitting';

      const accountIds = job.platforms.flatMap((platform) => platform.accountIds);
      const receipt = await channelsApi.publish(
        accountIds,
        job.commonText,
        platformAssetIds,
        platformOptions,
        job.id,
        job.evidenceDraftId,
      );

      if (isStale()) return;
      job.batchId = receipt.batchId;
      job.stage = 'accepted';
      job.errorText = '';
      // 受理成功后及时释放本地 File 引用，避免大视频驻留浏览器内存。
      job.platforms = [];
      meta.uploads.clear();
    } catch (error) {
      if (isStale()) return;
      if (error instanceof Error && error.message === 'SESSION_CHANGED') return;
      job.stage = 'failed';
      job.errorText = error instanceof Error && error.message === $t('gainosChannels.errors.asset')
        ? error.message
        : channelError(error);
    }
  }

  function enqueue(input: EnqueueSocialPublishInput): string {
    const existing = jobs.value.find((item) => item.id === input.idempotencyKey);
    if (existing) {
      if (existing.stage === 'failed') void executeJob(existing.id);
      return existing.id;
    }

    const totalTargets = input.platforms.reduce((sum, p) => sum + p.accountIds.length, 0);
    const totalFiles = uniqueFileCount(input.platforms);
    const uploads = input.uploads ? new Map(input.uploads) : new Map<File, { id: string; verified: boolean }>();

    const job: SocialPublishJob = {
      commonText: input.commonText,
      createdAt: Date.now(),
      errorText: '',
      evidenceDraftId: input.evidenceDraftId,
      id: input.idempotencyKey,
      platforms: input.platforms.map((p) => ({
        accountIds: [...p.accountIds],
        media: [...p.media],
        options: { ...p.options },
        provider: p.provider,
      })),
      previewText: input.previewText,
      providers: input.platforms.map((p) => p.provider),
      stage: totalFiles > 0 ? 'uploading' : 'submitting',
      totalFiles,
      totalTargets,
      uploadedFiles: 0,
    };

    metaByJobId.set(job.id, { sessionGeneration, uploads });
    // 控制最多保留 6 条近期后台任务，仅自动清理最旧的已受理项，绝不静默丢弃失败稿件。
    const trimmed = [job, ...jobs.value];
    while (trimmed.length > 6) {
      const oldestDoneIdx = trimmed.findLastIndex((item) => item.stage === 'accepted');
      if (oldestDoneIdx === -1) break;
      const [removed] = trimmed.splice(oldestDoneIdx, 1);
      if (removed) metaByJobId.delete(removed.id);
    }
    jobs.value = trimmed;
    collapsed.value = false;

    void executeJob(job.id);
    return job.id;
  }

  function retry(jobId: string) {
    const job = jobs.value.find((item) => item.id === jobId);
    if (!job || job.stage !== 'failed') return;
    void executeJob(jobId);
  }

  /** 移除已受理回执；失败稿件必须显式传 allowFailed=true（经二次确认后放弃）。 */
  function dismiss(jobId: string, allowFailed = false) {
    const job = jobs.value.find((item) => item.id === jobId);
    if (!job || job.stage === 'uploading' || job.stage === 'submitting') return;
    if (job.stage === 'failed' && !allowFailed) return;
    jobs.value = jobs.value.filter((item) => item.id !== jobId);
    metaByJobId.delete(jobId);
  }

  /** 仅清除已明确受理成功的回执，绝不静默清除失败稿件（B2）。 */
  function clearAccepted() {
    for (const job of jobs.value) {
      if (job.stage === 'accepted') {
        metaByJobId.delete(job.id);
      }
    }
    jobs.value = jobs.value.filter((item) => item.stage !== 'accepted');
  }

  return {
    $reset,
    acceptedCount,
    activeCount,
    clearAccepted,
    clearRecovery,
    collapsed,
    consumeRecovery,
    dismiss,
    enqueue,
    failedCount,
    hasActiveJobs,
    invalidateSession,
    jobs,
    needsUnloadGuard,
    pendingRecovery,
    requestRecovery,
    retry,
    setCollapsed,
    setSessionScope,
  };
});
