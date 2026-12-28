import type {
  PublishMediaKind,
  PublishOptionsMap,
} from '#/api/channels';
import type { PublishingProvider } from '#/views/channels/publish-shared';

import { computed, ref } from 'vue';
import { defineStore } from 'pinia';

import { channelError, channelErrorCode, channelsApi } from '#/api/channels';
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
  receiptUnknown?: boolean;
  stage: SocialPublishJobStage;
  totalFiles: number;
  totalTargets: number;
  uploadedFiles: number;
}

type UploadRecord = { id: string; verified: boolean };
type UploadCache = Map<File, UploadRecord> | WeakMap<File, UploadRecord>;

interface InternalJobMeta {
  submission?: Parameters<typeof channelsApi.publish>;
  uploads: Map<File, UploadRecord>;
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
  const sessionInvalidated = ref(false);
  const sessionChecking = ref(false);
  const sessionReady = computed(() => Boolean(sessionScope.value) && !sessionInvalidated.value && !sessionChecking.value);
  const pendingRecovery = ref<null | PendingRecoveryRequest>(null);

  let sessionGeneration = 0;
  let sessionUploads = new AbortController();
  let pendingMedia = Promise.resolve();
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
    resetSession();
  }

  function resetSession(invalidated = false) {
    sessionGeneration += 1;
    sessionUploads.abort();
    sessionUploads = new AbortController();
    sessionInvalidated.value = invalidated;
    sessionChecking.value = false;
    jobs.value = [];
    metaByJobId.clear();
    pendingRecovery.value = null;
    collapsed.value = false;
  }

  function invalidateSession() {
    resetSession(true);
  }

  /** 其他标签页尝试登录时先冻结。已送出的请求只能按完整原单重试。 */
  function suspendSession() {
    if (sessionChecking.value || sessionInvalidated.value) return;
    sessionChecking.value = true;
    sessionGeneration += 1;
    sessionUploads.abort();
    for (const job of jobs.value) {
      if (job.stage !== 'uploading' && job.stage !== 'submitting') continue;
      job.receiptUnknown = Boolean(metaByJobId.get(job.id)?.submission);
      job.errorText = job.receiptUnknown
        ? $t('gainosChannels.errors.resultUnknown')
        : $t('gainosChannels.errors.uploadIncomplete');
      job.stage = 'failed';
    }
  }

  function resumeSession() {
    if (!sessionChecking.value || sessionInvalidated.value) return;
    sessionUploads = new AbortController();
    sessionChecking.value = false;
  }

  /** 将失败稿件正文请求恢复到编辑器（绑定当前会话生命周期，切会话或退出登录自动清空）。 */
  function requestRecovery(jobId: string): null | PendingRecoveryRequest {
    if (!sessionReady.value) return null;
    const job = jobs.value.find((item) => item.id === jobId && item.stage === 'failed');
    if (!job || job.receiptUnknown) return null;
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
    if (!sessionReady.value) return null;
    const current = pendingRecovery.value;
    if (!current || current.seq !== seq) return null;
    pendingRecovery.value = null;
    if (!jobs.value.some((item) => item.id === current.jobId && item.stage === 'failed' && !item.receiptUnknown)) return null;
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
    resetSession();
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

  /** 草稿保存和所有后台稿件共用一次只处理一个本地文件的顺序，避免并行整读大视频。 */
  async function uploadMediaOnce(
    uploads: UploadCache,
    item: QueuedMediaFile,
    signal: AbortSignal,
    checked = new Set<File>(),
  ): Promise<string> {
    signal.throwIfAborted();
    if (!sessionReady.value) throw new Error('SESSION_CHANGED');
    if (item.assetId) return item.assetId;
    if (!item.file) throw new Error($t('gainosChannels.errors.asset'));
    const file = item.file;
    const active = signal === sessionUploads.signal ? signal : AbortSignal.any([signal, sessionUploads.signal]);
    const task = pendingMedia.then(() => uploadFile(uploads, file, item, active, checked));
    // 一条稿件的失败不会阻塞后面的稿件，原始异常仍交给提交方。
    pendingMedia = task.then(() => undefined, () => undefined);
    return task;
  }

  async function uploadFile(
    uploads: UploadCache,
    file: File,
    item: QueuedMediaFile,
    signal: AbortSignal,
    checked: Set<File>,
  ): Promise<string> {
    signal.throwIfAborted();
    let record = uploads.get(file);
    if (record && !checked.has(file)) {
      // 仅本次保存/发布中已验证的文件可直接复用。上次保存失败后的孤立素材可能已被回收。
      const known = await channelsApi.getAsset(record.id, { signal }).catch((error) => {
        if (channelErrorCode(error) === 'CHANNEL_RESOURCE_NOT_FOUND') return null;
        throw error;
      });
      signal.throwIfAborted();
      if (known && known.id !== record.id) throw new Error($t('gainosChannels.errors.asset'));
      if (!known || known.status === 'rejected' || known.status === 'deleted') {
        uploads.delete(file);
        record = undefined;
      } else if (known.status === 'verified') {
        record.verified = true;
      } else if (known.status === 'pending_upload') {
        record.verified = false;
      } else {
        throw new Error($t('gainosChannels.errors.uploadIncomplete'));
      }
    }
    if (!record) {
      const sha = await sha256Hex(file);
      signal.throwIfAborted();
      const metadata = item.kind === 'video'
        ? {
          ...(item.durationSec === undefined ? {} : { durationMs: Math.round(item.durationSec * 1000) }),
          ...(item.height === undefined ? {} : { height: item.height }),
          ...(item.width === undefined ? {} : { width: item.width }),
        }
        : {};
      const asset = await channelsApi.declareAsset(file, sha, item.kind, metadata, { signal });
      signal.throwIfAborted();
      record = { id: asset.id, verified: false };
      uploads.set(file, record);
    }
    if (!record.verified) {
      const uploaded = await channelsApi.uploadAsset(record.id, file, { signal });
      signal.throwIfAborted();
      if (uploaded.id !== record.id || uploaded.status !== 'verified') {
        throw new Error($t('gainosChannels.errors.asset'));
      }
      record.verified = true;
    }
    checked.add(file);
    return record.id;
  }

  async function executeJob(jobId: string) {
    const job = jobs.value.find((item) => item.id === jobId);
    const meta = metaByJobId.get(jobId);
    if (!job || !meta || !sessionReady.value) return;

    const generation = sessionGeneration;
    const { signal } = sessionUploads;
    const isStale = () => generation !== sessionGeneration || !jobs.value.some((item) => item.id === jobId);

    if (pendingRecovery.value?.jobId === jobId) clearRecovery();
    job.errorText = '';
    job.uploadedFiles = meta.submission ? job.totalFiles : 0;
    job.stage = job.totalFiles > 0 && job.uploadedFiles < job.totalFiles ? 'uploading' : 'submitting';

    try {
      if (!meta.submission) {
        const checked = new Set<File>();
        const platformAssetIds: Record<string, string[]> = {};
        const platformOptions: Record<string, PublishOptionsMap> = {};
        for (const platform of job.platforms) {
          const ids: string[] = [];
          for (const item of platform.media) {
            ids.push(await uploadMediaOnce(meta.uploads, item, signal, checked));
            if (isStale()) return;
            job.uploadedFiles = checked.size;
          }
          platformAssetIds[platform.provider] = ids;
          platformOptions[platform.provider] = platform.options;
        }
        if (isStale()) return;
        meta.submission = [
          job.platforms.flatMap((platform) => platform.accountIds),
          job.commonText, platformAssetIds, platformOptions, job.id, job.evidenceDraftId,
        ];
      }

      if (isStale()) return;
      job.stage = 'submitting';
      const receipt = await channelsApi.publish(...meta.submission);

      if (isStale()) return;
      if (!receipt?.batchId) throw new Error('MISSING_PUBLISH_RECEIPT');
      job.batchId = receipt.batchId;
      job.stage = 'accepted';
      job.receiptUnknown = false;
      job.errorText = '';
      // 受理成功后及时释放本地 File 引用，避免大视频驻留浏览器内存。
      job.platforms = [];
      meta.uploads.clear();
      meta.submission = undefined;
    } catch (error) {
      if (isStale()) return;
      const status = (error as { response?: { status?: number } })?.response?.status;
      job.receiptUnknown = job.receiptUnknown === true
        || (Boolean(meta.submission) && (!status || status === 408 || status >= 500));
      if (!job.receiptUnknown) meta.submission = undefined;
      job.stage = 'failed';
      if (job.receiptUnknown) {
        job.errorText = $t('gainosChannels.errors.resultUnknown');
      } else {
        job.errorText = error instanceof Error && [$t('gainosChannels.errors.asset'), $t('gainosChannels.errors.uploadIncomplete')].includes(error.message)
          ? error.message
          : channelError(error);
      }
    }
  }

  function enqueue(input: EnqueueSocialPublishInput): string {
    if (!sessionReady.value) throw new Error('SESSION_CHANGED');
    const existing = jobs.value.find((item) => item.id === input.idempotencyKey);
    if (existing) return existing.id;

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
        media: p.media.map((item) => ({ ...item })),
        options: Object.fromEntries(Object.entries(p.options).map(([key, value]) => [key, Array.isArray(value) ? [...value] : value])),
        provider: p.provider,
      })),
      previewText: input.previewText,
      providers: input.platforms.map((p) => p.provider),
      stage: totalFiles > 0 ? 'uploading' : 'submitting',
      totalFiles,
      totalTargets,
      uploadedFiles: 0,
    };

    metaByJobId.set(job.id, { uploads });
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
    if (!sessionReady.value) return;
    const job = jobs.value.find((item) => item.id === jobId);
    if (!job || job.stage !== 'failed') return;
    void executeJob(jobId);
  }

  /** 移除已受理回执；失败稿件必须显式传 allowFailed=true（经二次确认后放弃）。 */
  function dismiss(jobId: string, allowFailed = false) {
    if (!sessionReady.value) return;
    const job = jobs.value.find((item) => item.id === jobId);
    if (!job || job.stage === 'uploading' || job.stage === 'submitting') return;
    if (job.stage === 'failed' && !allowFailed) return;
    if (pendingRecovery.value?.jobId === jobId) clearRecovery();
    jobs.value = jobs.value.filter((item) => item.id !== jobId);
    metaByJobId.delete(jobId);
  }

  /** 仅清除已明确受理成功的回执，绝不静默清除失败稿件（B2）。 */
  function clearAccepted() {
    if (!sessionReady.value) return;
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
    resumeSession,
    retry,
    sessionChecking,
    sessionInvalidated,
    sessionReady,
    setCollapsed,
    setSessionScope,
    suspendSession,
    uploadMediaOnce,
  };
});
