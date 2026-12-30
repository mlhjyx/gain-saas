<script setup lang="ts">
import SettingsReadError from './SettingsReadError.vue';
import MailboxSyncDialog from './MailboxSyncDialog.vue';
import { errorFormatter } from '@/utils/api-error';
import { formatDateTime as displayTime } from '@/utils/format';
import { safeExternalHref } from '@/utils/url';
import { useWriteIntent } from '@/composables/useWriteIntent';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import {
  CheckCircle2,
  ExternalLink,
  KeyRound,
  LogOut,
  Pencil,
  PlugZap,
  Plus,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Trash2,
  Unplug,
  XCircle,
} from '@lucide/vue';
import { computed, onUnmounted, reactive, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useSettingsStatus } from './useSettingsStatus';
import {
  checkT1DomainDns,
  configureMailboxCredentials,
  createMailbox,
  createWhatsappAccount,
  deleteMailbox,
  disableChannelAccount,
  disconnectWhatsappAccount,
  getMailboxUsage,
  getOutreachHealth,
  getWarmupChecklist,
  getWhatsappDeviceStatus,
  listMailboxes,
  listSeedTests,
  listSenderDomains,
  logoutWhatsappAccount,
  mailboxTestPassed,
  parseDomainDns,
  readWhatsappQr,
  recordSeedTest,
  requestWhatsappQr,
  rescanWhatsappAccount,
  startMailboxOAuth,
  syncChannelAccounts,
  testMailboxConnection,
  unbindChannelAccount,
  updateMailbox,
  verifySenderDomainDns,
  type MailboxOAuthProvider,
  type MailboxState,
  type MailboxSync,
  type MailboxTestResult,
  type MailboxWarmupStage,
  type OutreachMailboxView,
  type SenderDomainView,
} from '@/api/domains/settings';
import { RouterLink, useRoute } from 'vue-router';
import { ROUTES } from '@/router/navigation';
import { getChannelCapabilities, listSocialAccounts, NO_DESTINATIONS_AVAILABLE, type SocialChannelAccount } from '@/api/domains/social';
import { queryKeys } from '@/api/query-keys';
import { ChannelBrandIcon, GainosOpticalIcon } from '@/assets/brand';
import { GainIcon, IridescentBadge } from '@/components/visual';
import {
  toast,
  UiBadge,
  UiButton,
  UiDialog,
  UiInput,
  UiSelect,
  UiTabs,
  type SelectOption,
  type TabOption,
} from '@/components/ui';
import { useSessionStore } from '@/stores/session';

const write = useWriteIntent();
const { t } = useI18n();
const statusLabel = useSettingsStatus();
const queryClient = useQueryClient();
const sessionStore = useSessionStore();
const isAdmin = computed(() => sessionStore.isAdmin);

// The reconnection link from Inbox opens this route without a tab parameter.
const activeSubtab = ref<'whatsapp' | 'mailboxes' | 'domains' | 'social'>('whatsapp');
const route = useRoute();
watch(() => route.query.tab, tab => {
  if (tab === 'mailboxes' || tab === 'domains' || tab === 'whatsapp') activeSubtab.value = tab;
  if (tab === 'social' && isAdmin.value) activeSubtab.value = tab;
}, { immediate: true });

const subtabItems = computed<TabOption[]>(() => [
  { value: 'domains', label: t('settings.channels.subtabs.domains') },
  { value: 'mailboxes', label: t('settings.channels.subtabs.mailboxes') },
  ...(showWhatsapp.value ? [{ value: 'whatsapp', label: t('settings.channels.subtabs.whatsapp') }] : []),
  ...(isAdmin.value ? [{ value: 'social', label: t('settings.channels.subtabs.social') }] : []),
]);

const formatError = errorFormatter(() => t('common.unknownError'), { [NO_DESTINATIONS_AVAILABLE]: () => t('settings.channels.noDestinations') });

const formatDateTime = (raw: unknown) => displayTime(raw, t('settings.common.none'));

async function computeSha256Hex(input: string): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const encoded = new TextEncoder().encode(input);
    const buf = await crypto.subtle.digest('SHA-256', encoded);
    return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
  }
  throw new Error(t('settings.channels.domains.seedHashUnavailable'));
}

// ============================================================================
// 1. 个人 WhatsApp 接入 + 二维码轮询 + 两阶段安全解绑
// ============================================================================

const accountsQuery = useQuery({
  queryKey: queryKeys.social.accounts(),
  queryFn: ({ signal }) => listSocialAccounts(signal),
  enabled: isAdmin,
  staleTime: 15_000,
});

const capabilitiesQuery = useQuery({
  queryKey: queryKeys.social.capabilities(),
  queryFn: ({ signal }) => getChannelCapabilities(signal),
  enabled: isAdmin,
});
const syncDialogOpen = ref(false);
const generation = sessionStore.sessionGeneration;
const enabledPlatforms = computed(() => {
  const publishing = capabilitiesQuery.data.value?.publishing;
  if (!isAdmin.value || !capabilitiesQuery.isSuccess.value || !publishing?.enabled) return [];
  return (['facebook', 'instagram', 'linkedin', 'x', 'tiktok'] as const)
    .filter(name => publishing.providers.some(platform => platform.provider === name));
});
const linkedInCount = computed(() => accountsQuery.isSuccess.value && enabledPlatforms.value.includes('linkedin')
  ? accountsQuery.data.value?.filter(row => row.provider === 'linkedin' && row.connectionStatus === 'connected' &&
    !row.unbindPending && row.riskStatus !== 'disabled' && !row.profileMissing).length : undefined);
const canSyncAccounts = computed(() => generation === sessionStore.sessionGeneration && isAdmin.value &&
  enabledPlatforms.value.length > 0 &&
  accountsQuery.isSuccess.value && accountsQuery.data.value?.some(account =>
    enabledPlatforms.value.some(provider => provider === account.provider) &&
    !account.unbindPending && account.riskStatus !== 'disabled' &&
    !account.profileMissing &&
    ['connected', 'action_required', 'disconnected'].includes(account.connectionStatus)));
const syncAccountsMutation = useMutation({
  mutationFn: () => {
    if (!canSyncAccounts.value) throw new Error(t('common.unverifiedCheck'));
    return syncChannelAccounts();
  },
  retry: false,
  onSettled: async (receipt, error) => {
    if (generation !== sessionStore.sessionGeneration || !isAdmin.value) return;
    syncDialogOpen.value = false;
    await queryClient.invalidateQueries({ queryKey: queryKeys.social.accounts() });
    if (generation !== sessionStore.sessionGeneration || !isAdmin.value) return;
    if (error || !receipt || !Array.isArray(receipt.unverifiedAccountIds) || accountsQuery.isError.value) {
      toast.warning(t('settings.channels.syncUnverified'));
      return;
    }
    const unknown = receipt.unverifiedAccountIds.length;
    const summary = t('settings.channels.syncSummary', { checked: receipt.checked, changed: receipt.changed, unknown });
    if (unknown || !receipt.checked) toast.warning(summary);
    else toast.success(summary);
  },
});

const whatsappAccounts = computed<SocialChannelAccount[]>(() => {
  const list = accountsQuery.data.value ?? [];
  return list.filter((acc) => acc.provider.toLowerCase().includes('whatsapp'));
});

const canConnectWhatsapp = computed(() => isAdmin.value && generation === sessionStore.sessionGeneration &&
  capabilitiesQuery.isSuccess.value && capabilitiesQuery.data.value?.personalWhatsApp?.enabled === true);
const showWhatsapp = computed(() => canConnectWhatsapp.value ||
  (accountsQuery.isSuccess.value && whatsappAccounts.value.length > 0));
watch([showWhatsapp, activeSubtab, accountsQuery.isPending, capabilitiesQuery.isPending],
  ([available, tab, loadingAccounts, loadingCapabilities]) => {
    if (tab === 'whatsapp' && !available && !loadingAccounts && !loadingCapabilities) activeSubtab.value = 'mailboxes';
  }, { immediate: true });

const waCreateOpen = ref(false);
const waDisplayName = ref('');

const createWaMutation = useMutation({
  mutationFn: () => {
    if (!canConnectWhatsapp.value) throw new Error(t('common.unverifiedCheck'));
    return createWhatsappAccount(waDisplayName.value.trim() || undefined);
  },
  onSuccess: () => {
    waCreateOpen.value = false;
    waDisplayName.value = '';
    toast.success(t('settings.channels.wa.createdToast'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.social.accounts() });
  },
  onError: (err) => toast.error(t('settings.common.actionFailed', { reason: formatError(err) })),
});

// QR 弹窗与自动倒计时/轮询
const qrDialogOpen = ref(false);
const qrAccount = ref<SocialChannelAccount | null>(null);
const qrStatus = ref('');
const qrDataUrl = ref<string | null>(null);
const qrExpiresAt = ref<string | null>(null);
const qrLoading = ref(false);
const qrChanged = ref(false);
let qrRead: AbortController | undefined;
const qrNowMs = ref(Date.now());
let qrPollTimer: ReturnType<typeof setTimeout> | null = null;
let qrTickTimer: ReturnType<typeof setInterval> | null = null;

const qrRemainingSeconds = computed(() => {
  if (!qrExpiresAt.value) return null;
  const diff = Math.floor((new Date(qrExpiresAt.value).getTime() - qrNowMs.value) / 1000);
  return Math.max(0, diff);
});

const isQrConnected = computed(() => {
  const s = qrStatus.value.toLowerCase();
  return s === 'connected' || s === 'active' || s === 'paired';
});

function stopQrTimers() {
  if (qrPollTimer) {
    clearTimeout(qrPollTimer);
    qrPollTimer = null;
  }
  if (qrTickTimer) {
    clearInterval(qrTickTimer);
    qrTickTimer = null;
  }
}

function qrStillCurrent(signal: AbortSignal) {
  return !signal.aborted && qrDialogOpen.value && canConnectWhatsapp.value;
}

async function pollQrSnapshot(accountId: string, expectedGeneration: number, signal: AbortSignal) {
  try {
    const snap = await readWhatsappQr(accountId, signal);
    if (!qrStillCurrent(signal)) return;
    if ((snap.accountId && snap.accountId !== accountId) || snap.generation !== expectedGeneration) {
      qrDataUrl.value = null;
      qrStatus.value = '';
      qrExpiresAt.value = null;
      qrChanged.value = true;
      stopQrTimers();
      return;
    }
    qrStatus.value = snap.status || '';
    if (snap.qrDataUrl !== undefined) qrDataUrl.value = snap.qrDataUrl;
    if (snap.expiresAt !== undefined) qrExpiresAt.value = snap.expiresAt;
    if (isQrConnected.value) {
      stopQrTimers();
      void queryClient.invalidateQueries({ queryKey: queryKeys.social.accounts() });
      return;
    }
  } catch {
    // A QR can be briefly unavailable before the device is ready. The next poll checks again.
  }
  if (qrStillCurrent(signal)) {
    qrPollTimer = setTimeout(() => { void pollQrSnapshot(accountId, expectedGeneration, signal); }, 3000);
  }
}

async function startQrFlow(acc: SocialChannelAccount, forceRescan = false) {
  if (!canConnectWhatsapp.value || qrLoading.value) return;
  qrRead?.abort();
  qrRead = new AbortController();
  const { signal } = qrRead;
  stopQrTimers();
  qrAccount.value = acc;
  qrStatus.value = '';
  qrDataUrl.value = null;
  qrExpiresAt.value = null;
  qrNowMs.value = Date.now();
  qrChanged.value = false;
  qrDialogOpen.value = true;
  qrLoading.value = true;
  try {
    if (forceRescan) await rescanWhatsappAccount(acc.id);
    if (!qrStillCurrent(signal)) return;
    const req = await requestWhatsappQr(acc.id);
    if (!qrStillCurrent(signal)) return;
    qrStatus.value = req.status || '';
    qrExpiresAt.value = req.expiresAt ?? null;
    qrTickTimer = setInterval(() => { qrNowMs.value = Date.now(); }, 1000);
    await pollQrSnapshot(acc.id, req.generation, signal);
  } catch (err) {
    if (qrStillCurrent(signal)) toast.error(t('settings.common.actionFailed', { reason: formatError(err) }));
  } finally {
    if (!signal.aborted) qrLoading.value = false;
  }
}

function closeQrFlow() {
  qrRead?.abort();
  qrRead = undefined;
  stopQrTimers();
  qrLoading.value = false;
  qrDataUrl.value = null;
}

watch(qrDialogOpen, (open) => { if (!open) closeQrFlow(); }, { flush: 'sync' });
onUnmounted(closeQrFlow);

const deviceDialogOpen = ref(false);
const deviceSnapshot = ref<Record<string, unknown> | null>(null);
const deviceLoading = ref(false);

async function openDeviceStatus(acc: SocialChannelAccount) {
  deviceDialogOpen.value = true;
  deviceSnapshot.value = null;
  deviceLoading.value = true;
  try {
    deviceSnapshot.value = await getWhatsappDeviceStatus(acc.id);
  } catch (err) {
    toast.error(t('settings.common.actionFailed', { reason: formatError(err) }));
  } finally {
    deviceLoading.value = false;
  }
}

// 登出 / 断连确认弹窗
const waConfirmMode = ref<'logout' | 'disconnect'>('logout');
const waConfirmAccount = ref<SocialChannelAccount | null>(null);
const waConfirmOpen = ref(false);

function openWaConfirm(acc: SocialChannelAccount, mode: 'logout' | 'disconnect') {
  waConfirmAccount.value = acc;
  waConfirmMode.value = mode;
  waConfirmOpen.value = true;
}

const waConfirmMutation = useMutation({
  mutationFn: () => {
    const acc = waConfirmAccount.value;
    if (!acc) throw new Error('missing account');
    return waConfirmMode.value === 'logout'
      ? logoutWhatsappAccount(acc.id)
      : disconnectWhatsappAccount(acc.id);
  },
  onSuccess: () => {
    waConfirmOpen.value = false;
    toast.success(
      waConfirmMode.value === 'logout'
        ? t('settings.channels.wa.logoutSuccess')
        : t('settings.channels.wa.disconnectSuccess'),
    );
    void queryClient.invalidateQueries({ queryKey: queryKeys.social.accounts() });
  },
  onError: (err) => toast.error(t('settings.common.actionFailed', { reason: formatError(err) })),
});

// 两阶段安全解绑弹窗（第 1 步 disable -> 第 2 步 DELETE unbind）
const unbindDialogOpen = ref(false);
const unbindAccount = ref<SocialChannelAccount | null>(null);
const unbindStage = ref<1 | 2>(1);
const unbindResourceVersion = ref<number>(1);

function openUnbindDialog(acc: SocialChannelAccount) {
  unbindAccount.value = acc;
  const ver = Number.isSafeInteger(acc.resourceVersion) && acc.resourceVersion >= 1 ? acc.resourceVersion : 1;
  unbindResourceVersion.value = ver;
  unbindStage.value = acc.connectionStatus.toLowerCase() === 'disabled' ? 2 : 1;
  unbindDialogOpen.value = true;
}

const disableAccountMutation = useMutation({
  mutationFn: () => {
    const acc = unbindAccount.value;
    if (!acc) throw new Error('missing account');
    return write(`wa:disable:${acc.id}`, unbindResourceVersion.value, (version, key) => disableChannelAccount(acc.id, version, key));
  },
  onSuccess: (res) => {
    const nextVer = typeof res?.resourceVersion === 'number' && Number.isSafeInteger(res.resourceVersion) && res.resourceVersion >= 1
      ? res.resourceVersion
      : unbindResourceVersion.value + 1;
    unbindResourceVersion.value = nextVer;
    unbindStage.value = 2;
    toast.success(t('settings.channels.wa.unbindStep1Done'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.social.accounts() });
  },
  onError: (err) => toast.error(t('settings.common.actionFailed', { reason: formatError(err) })),
});

const unbindAccountMutation = useMutation({
  mutationFn: () => {
    const acc = unbindAccount.value;
    if (!acc) throw new Error('missing account');
    return write(`wa:unbind:${acc.id}`, unbindResourceVersion.value, (version, key) => unbindChannelAccount(acc.id, version, key));
  },
  onSuccess: (res) => {
    unbindDialogOpen.value = false;
    if (res?.unbindPending === true) {
      toast.info(t('settings.channels.wa.unbindPendingToast'));
    } else {
      toast.success(t('settings.channels.wa.unbindDoneToast'));
    }
    void queryClient.invalidateQueries({ queryKey: queryKeys.social.accounts() });
  },
  onError: (err) => toast.error(t('settings.common.actionFailed', { reason: formatError(err) })),
});

// ============================================================================
// 2. 外联发信邮箱 CRUD / SMTP-IMAP 加密凭据 / OAuth / 连通性测试 / 删除
// ============================================================================

const syncMailboxId = ref('');
function refreshMailboxSync() {
  if (generation === sessionStore.sessionGeneration && isAdmin.value) {
    void queryClient.invalidateQueries({ queryKey: queryKeys.settings.mailboxes() });
  }
}

const mailboxesQuery = useQuery({
  queryKey: queryKeys.settings.mailboxes(),
  queryFn: ({ signal }) => listMailboxes(signal),
  enabled: computed(() => isAdmin.value && activeSubtab.value === 'mailboxes'),
  staleTime: 20_000,
});

const mailboxUsageQuery = useQuery({
  queryKey: queryKeys.settings.mailboxUsage(),
  queryFn: ({ signal }) => getMailboxUsage(signal),
  enabled: computed(() => isAdmin.value && activeSubtab.value === 'mailboxes'),
  staleTime: 30_000,
});

function syncLabel(sync: MailboxSync) {
  if (sync.error) return t('settings.channels.mailboxes.syncError');
  if (sync.backoffUntil && Date.parse(sync.backoffUntil) > Date.now()) {
    return t('settings.channels.mailboxes.syncPaused');
  }
  if (sync.repairAt || sync.hasMore) return t('settings.channels.mailboxes.syncPending');
  return sync.lastPolledAt
    ? t('settings.channels.mailboxes.syncChecked', { time: formatDateTime(sync.lastPolledAt) })
    : t('settings.channels.mailboxes.syncWaiting');
}

const mailboxes = computed(() => (mailboxesQuery.data.value ?? []).map(mb => ({
  ...mb,
  configured: mb.hasCredentials ?? (mb.credentialsConfigured || mb.oauthConnected),
  testedAt: mb.lastVerifiedAt ?? mb.lastTestedAt,
  testPassed: mb.lastVerifyStatus === 'OK' ? true : mb.lastVerifyStatus === 'FAILED' ? false : mb.lastTestOk,
})));

const usageEntries = computed(() => {
  const summary = mailboxUsageQuery.data.value;
  if (!summary) return [];
  const { mailbox, usage, warmupCaps } = summary;
  const entries: [string, string | number][] = [];
  if (mailbox?.address) entries.push([t('settings.channels.mailboxes.fieldAddress'), mailbox.address]);
  if (mailbox?.warmupStage) entries.push([t('settings.channels.mailboxes.fieldWarmupStage'), statusLabel(mailbox.warmupStage)]);
  if (usage) entries.push(
    [t('settings.channels.mailboxes.sentToday'), usage.dailySent],
    [t('settings.channels.mailboxes.sentWeek'), usage.weeklySent],
  );
  if (warmupCaps) entries.push(
    [t('settings.channels.mailboxes.warmupDaily'), warmupCaps.daily],
    [t('settings.channels.mailboxes.warmupWeekly'), warmupCaps.weekly],
  );
  return entries;
});

const warmupStageOptions = computed<SelectOption[]>(() =>
  ['W1', 'W2', 'W3', 'MATURE'].map(value => ({ value, label: statusLabel(value) })),
);
const mailboxStateOptions = computed<SelectOption[]>(() =>
  ['ACTIVE', 'PAUSED', 'RETIRED'].map(value => ({ value, label: statusLabel(value) })),
);

const mailboxDialogOpen = ref(false);
const editingMailbox = ref<OutreachMailboxView | null>(null);
const mailboxForm = reactive({
  address: '',
  displayName: '',
  provider: '',
  warmupStage: 'W1' as MailboxWarmupStage,
  dailyCap: '30',
  weeklyCap: '150',
  timezone: 'UTC',
  state: 'ACTIVE' as MailboxState,
});

function openCreateMailbox() {
  editingMailbox.value = null;
  mailboxForm.address = '';
  mailboxForm.displayName = '';
  mailboxForm.provider = '';
  mailboxForm.warmupStage = 'W1';
  mailboxForm.dailyCap = '30';
  mailboxForm.weeklyCap = '150';
  mailboxForm.timezone = 'UTC';
  mailboxForm.state = 'ACTIVE';
  mailboxDialogOpen.value = true;
}

function openEditMailbox(mb: OutreachMailboxView) {
  editingMailbox.value = mb;
  mailboxForm.address = mb.address;
  mailboxForm.displayName = mb.displayName;
  mailboxForm.provider = mb.provider ?? '';
  mailboxForm.warmupStage = (mb.warmupStage as MailboxWarmupStage) || 'W1';
  mailboxForm.dailyCap = String(mb.dailyCap ?? 30);
  mailboxForm.weeklyCap = String(mb.weeklyCap ?? 150);
  mailboxForm.timezone = mb.timezone ?? 'UTC';
  mailboxForm.state = (mb.state as MailboxState) || 'ACTIVE';
  mailboxDialogOpen.value = true;
}

const saveMailboxMutation = useMutation({
  mutationFn: () => {
    const payload = {
      address: mailboxForm.address.trim(),
      displayName: mailboxForm.displayName.trim(),
      ...(mailboxForm.provider.trim() ? { provider: mailboxForm.provider.trim() } : {}),
      warmupStage: mailboxForm.warmupStage,
      dailyCap: Number(mailboxForm.dailyCap),
      weeklyCap: Number(mailboxForm.weeklyCap),
      timezone: mailboxForm.timezone.trim() || 'UTC',
      state: mailboxForm.state,
    };
    if (editingMailbox.value) {
      return updateMailbox(editingMailbox.value.id, payload);
    }
    return createMailbox(payload);
  },
  onSuccess: () => {
    mailboxDialogOpen.value = false;
    toast.success(t('settings.channels.mailboxes.savedToast'));
    void Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.settings.mailboxes() }),
      queryClient.invalidateQueries({ queryKey: queryKeys.settings.mailboxUsage() }),
      queryClient.invalidateQueries({ queryKey: queryKeys.settings.senderDomains() }),
    ]);
  },
  onError: (err) => toast.error(t('settings.common.actionFailed', { reason: formatError(err) })),
});

// SMTP / IMAP 凭据弹窗（密码框始终掩码、默认置空、永不回显明文）
const credDialogOpen = ref(false);
const credMailbox = ref<OutreachMailboxView | null>(null);
const credForm = reactive({
  smtpHost: '',
  smtpPort: '465',
  smtpSecure: true,
  username: '',
  password: '',
  imapHost: '',
  imapPort: '993',
  imapSecure: true,
  imapMailbox: 'INBOX',
  imapUsername: '',
  imapPassword: '',
});

function openCredentialsDialog(mb: OutreachMailboxView) {
  credMailbox.value = mb;
  credForm.smtpHost = '';
  credForm.smtpPort = '465';
  credForm.smtpSecure = true;
  credForm.username = mb.address;
  credForm.password = '';
  credForm.imapHost = '';
  credForm.imapPort = '993';
  credForm.imapSecure = true;
  credForm.imapMailbox = 'INBOX';
  credForm.imapUsername = mb.address;
  credForm.imapPassword = '';
  credDialogOpen.value = true;
}

function clearPasswords() {
  credForm.password = '';
  credForm.imapPassword = '';
}
watch(credDialogOpen, open => { if (!open) clearPasswords(); }, { flush: 'sync' });
onUnmounted(clearPasswords);

const saveCredentialsMutation = useMutation({
  mutationFn: () => {
    const mb = credMailbox.value;
    if (!mb) throw new Error('missing mailbox');
    const smtpPort = Number(credForm.smtpPort) || 465;
    const imapPort = credForm.imapHost.trim() ? Number(credForm.imapPort) || 993 : null;
    return configureMailboxCredentials(mb.id, {
      authMode: 'password',
      smtpHost: credForm.smtpHost.trim(),
      smtpPort,
      smtpSecure: credForm.smtpSecure,
      ...(credForm.username.trim() ? { username: credForm.username.trim() } : {}),
      ...(credForm.password ? { password: credForm.password } : {}),
      ...(credForm.imapHost.trim()
        ? {
            imapHost: credForm.imapHost.trim(),
            imapPort,
            imapSecure: credForm.imapSecure,
            imapMailbox: credForm.imapMailbox.trim() || 'INBOX',
            ...(credForm.imapUsername.trim() ? { imapUsername: credForm.imapUsername.trim() } : {}),
            ...(credForm.imapPassword ? { imapPassword: credForm.imapPassword } : {}),
          }
        : {}),
    });
  },
  onSuccess: () => {
    credDialogOpen.value = false;
    credForm.password = '';
    credForm.imapPassword = '';
    toast.success(t('settings.channels.mailboxes.credSavedToast'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.settings.mailboxes() });
  },
  onError: (err) => toast.error(t('settings.common.actionFailed', { reason: formatError(err) })),
});

// 一键启动 Google / M365 OAuth
const oauthLaunchingId = ref<string | null>(null);
async function launchMailboxOAuth(mb: OutreachMailboxView, provider: MailboxOAuthProvider) {
  oauthLaunchingId.value = `${mb.id}:${provider}`;
  try {
    const res = await startMailboxOAuth(mb.id, provider);
    const raw = res?.authorizeUrl?.trim();
    const url = raw && /^\/[^/\\]/.test(raw) ? new URL(raw, window.location.origin).href : safeExternalHref(raw);
    if (!url || (!url.startsWith('https://') && new URL(url).origin !== window.location.origin)) {
      toast.error(t('settings.channels.mailboxes.oauthMissingUrl'));
      return;
    }
    toast.info(t('settings.channels.mailboxes.oauthStarting'));
    window.location.assign(url);
  } catch (err) {
    toast.error(t('settings.common.actionFailed', { reason: formatError(err) }));
  } finally {
    oauthLaunchingId.value = null;
  }
}

// 连通性测试与安全删除
function testFailureMessage(result: MailboxTestResult) {
  const failures: string[] = [];
  for (const side of ['smtp', 'imap'] as const) {
    const check = result[side];
    if (check?.ok !== false || check.skipped) continue;
    const reason = check.error === 'AUTH' ? t('settings.channels.mailboxes.checkAccess')
      : check.error === 'BLOCKED' ? t('settings.channels.mailboxes.checkPermission')
      : check.error === 'DNS' || check.error === 'TLS' ? t('settings.channels.mailboxes.checkServer')
      : t('settings.channels.mailboxes.checkConnection');
    failures.push(side === 'smtp' ? t('settings.channels.mailboxes.sendFailed', { reason })
      : t('settings.channels.mailboxes.receiveFailed', { reason }));
  }
  return failures.join(' ') || t('settings.channels.mailboxes.testFailedToast');
}

const testingMailboxId = ref<string | null>(null);
async function handleTestMailbox(mb: OutreachMailboxView) {
  testingMailboxId.value = mb.id;
  try {
    const res = await testMailboxConnection(mb.id);
    if (mailboxTestPassed(res)) toast.success(t('settings.channels.mailboxes.testSuccessToast'));
    else toast.warning(testFailureMessage(res));
    void queryClient.invalidateQueries({ queryKey: queryKeys.settings.mailboxes() });
  } catch (err) {
    toast.error(t('settings.common.actionFailed', { reason: formatError(err) }));
  } finally {
    testingMailboxId.value = null;
  }
}

const deleteMailboxTarget = ref<OutreachMailboxView | null>(null);
const deleteMailboxOpen = ref(false);
const deleteMailboxMutation = useMutation({
  mutationFn: () => {
    if (!deleteMailboxTarget.value) throw new Error('missing mailbox');
    return deleteMailbox(deleteMailboxTarget.value.id);
  },
  onSuccess: () => {
    deleteMailboxOpen.value = false;
    deleteMailboxTarget.value = null;
    toast.success(t('settings.channels.mailboxes.deletedToast'));
    void Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.settings.mailboxes() }),
      queryClient.invalidateQueries({ queryKey: queryKeys.settings.mailboxUsage() }),
    ]);
  },
  onError: (err) => toast.error(t('settings.common.actionFailed', { reason: formatError(err) })),
});

// ============================================================================
// 3. 发信域 DNS 核验 + T1 即时体检 + 预热清单 + 种子测试记录
// ============================================================================

const domainsQuery = useQuery({
  queryKey: queryKeys.settings.senderDomains(),
  queryFn: ({ signal }) => listSenderDomains(signal),
  enabled: computed(() => isAdmin.value && activeSubtab.value === 'domains'),
  staleTime: 20_000,
});

const domainHealthQuery = useQuery({
  queryKey: queryKeys.settings.health(),
  queryFn: ({ signal }) => getOutreachHealth(signal),
  enabled: computed(() => isAdmin.value && activeSubtab.value === 'domains'),
  staleTime: 15_000,
});
const domainProtection = computed(() => {
  const rows = domainHealthQuery.data.value?.breakers;
  if (!Array.isArray(rows) || domainHealthQuery.isError.value) return new Map<string, string>();
  return new Map(rows
    .filter(row => row.scope === 'domain' && ['OPEN', 'HALF_OPEN'].includes(row.state))
    .map(row => [row.scopeRef.toLowerCase(), row.state]));
});
const protectionUnknown = computed(() => domainHealthQuery.isError.value ||
  (domainHealthQuery.isSuccess.value && !Array.isArray(domainHealthQuery.data.value?.breakers)));
const warmupQuery = useQuery({
  queryKey: queryKeys.settings.warmupChecklist(),
  queryFn: ({ signal }) => getWarmupChecklist(signal),
  enabled: computed(() => isAdmin.value && activeSubtab.value === 'domains'),
  staleTime: 30_000,
});

const seedTestsQuery = useQuery({
  queryKey: queryKeys.settings.seedTests(),
  queryFn: ({ signal }) => listSeedTests(undefined, signal),
  enabled: computed(() => isAdmin.value && activeSubtab.value === 'domains'),
  staleTime: 20_000,
});

function dnsCheckLabel(passed?: boolean) {
  if (passed === undefined) return t('settings.channels.domains.neverChecked');
  return passed ? t('settings.channels.domains.pass') : t('settings.channels.domains.fail');
}

const senderDomains = computed(() => (domainsQuery.data.value ?? []).map(row => ({
  ...row, dns: parseDomainDns(row),
})));
const seedTests = computed(() => seedTestsQuery.data.value ?? []);
const domainSelectorMap = reactive<Record<string, string>>({});
const verifyingDomainId = ref<string | null>(null);

async function handleVerifyDomain(dom: SenderDomainView) {
  verifyingDomainId.value = dom.id;
  try {
    const result = await verifySenderDomainDns(dom.id, domainSelectorMap[dom.id]?.trim() || undefined);
    const dns = parseDomainDns(result);
    if (dns.ready === false) toast.warning(t('settings.channels.domains.needsWork', { domain: dom.domain }));
    else if (dns.ready === true) toast.success(t('settings.channels.domains.verifiedToast', { domain: dom.domain }));
    else toast.info(t('settings.channels.domains.neverChecked'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.settings.senderDomains() });
  } catch (err) {
    toast.error(t('settings.common.actionFailed', { reason: formatError(err) }));
  } finally {
    verifyingDomainId.value = null;
  }
}

const quickDnsDomain = ref('');
const quickDnsSelector = ref('');
const quickDnsResult = ref<ReturnType<typeof parseDomainDns> | null>(null);
const quickDnsMutation = useMutation({
  mutationFn: () =>
    checkT1DomainDns(quickDnsDomain.value.trim(), quickDnsSelector.value.trim() || undefined),
  onSuccess: (res) => {
    quickDnsResult.value = parseDomainDns(res);
    toast.success(t('settings.channels.domains.quickCheckDone'));
  },
  onError: (err) => toast.error(t('settings.common.actionFailed', { reason: formatError(err) })),
});

const warmupItems = computed<Array<Record<string, unknown>>>(() => {
  const data = warmupQuery.data.value;
  if (!data || typeof data !== 'object') return [];
  const list = (data.domains ?? data.items ?? data.checklist) as unknown;
  if (Array.isArray(list)) return list as Array<Record<string, unknown>>;
  return Object.entries(data).map(([k, v]): Record<string, unknown> => ({
    label: k,
    value: typeof v === 'object' ? JSON.stringify(v) : String(v),
  }));
});

const seedDialogOpen = ref(false);
const seedProviderOptions: SelectOption[] = [
  { value: 'glockapps', label: 'GlockApps' },
  { value: 'inboxally', label: 'InboxAlly' },
  { value: 'mailtester', label: 'Mail-Tester' },
  { value: 'manual', label: 'Manual' },
];
const seedRates = [
  { field: 'inboxPct', label: 'settings.channels.domains.seedInboxPct' },
  { field: 'spamPct', label: 'settings.channels.domains.seedSpamPct' },
  { field: 'missingPct', label: 'settings.channels.domains.seedMissingPct' },
  { field: 'gmailInboxPct', label: 'settings.channels.domains.seedGmailPct' },
  { field: 'outlookInboxPct', label: 'settings.channels.domains.seedOutlookPct' },
] as const;
const emptySeedForm = () => ({
  domain: '', provider: 'glockapps', reportRef: '', contentHash: '',
  inboxPct: '', spamPct: '', missingPct: '', gmailInboxPct: '', outlookInboxPct: '',
});
const seedForm = reactive(emptySeedForm());

function openSeedDialog() {
  Object.assign(seedForm, emptySeedForm(), { domain: senderDomains.value[0]?.domain ?? '' });
  seedDialogOpen.value = true;
}

async function autoDeriveSeedHash() {
  const source = `${seedForm.domain.trim()}|${seedForm.provider}|${seedForm.reportRef.trim()}|${seedForm.inboxPct}`;
  try {
    seedForm.contentHash = await computeSha256Hex(source);
  } catch {
    toast.error(t('settings.channels.domains.seedHashUnavailable'));
  }
}

const recordSeedMutation = useMutation({
  mutationFn: async () => {
    const hash = seedForm.contentHash.trim() || (await computeSha256Hex(`${seedForm.domain}|${seedForm.reportRef}`));
    return recordSeedTest({
      domain: seedForm.domain.trim(),
      provider: seedForm.provider,
      testedAt: new Date().toISOString(),
      // An unmeasured rate is not a zero-percent result.
      ...Object.fromEntries(seedRates
        .filter(({ field }) => String(seedForm[field]).trim() !== '')
        .map(({ field }) => [field, Number(seedForm[field])])),
      reportRef: seedForm.reportRef.trim(),
      contentHash: hash,
    });
  },
  onSuccess: () => {
    seedDialogOpen.value = false;
    toast.success(t('settings.channels.domains.seedSavedToast'));
    void Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.settings.seedTests() }),
      queryClient.invalidateQueries({ queryKey: queryKeys.settings.warmupChecklist() }),
    ]);
  },
  onError: (err) => toast.error(t('settings.common.actionFailed', { reason: formatError(err) })),
});
function refreshChannels() {
  void accountsQuery.refetch();
  void capabilitiesQuery.refetch();
}

function refreshSubtab() {
  refreshChannels();
  if (activeSubtab.value === 'mailboxes') {
    void mailboxesQuery.refetch();
    void mailboxUsageQuery.refetch();
  } else if (activeSubtab.value === 'domains') {
    void domainsQuery.refetch();
    void domainHealthQuery.refetch();
    void warmupQuery.refetch();
    void seedTestsQuery.refetch();
  }
}
</script>

<template>
  <div class="space-y-6" data-gs="settings-channels-tab">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <UiTabs v-model="activeSubtab" variant="underline" :items="subtabItems" class="min-w-0 max-w-full overflow-x-auto whitespace-nowrap" />
      <UiButton
        variant="ghost"
        size="xs"
        @click="refreshSubtab"
      >
        <RefreshCw :size="13" />
        {{ t('settings.common.refresh') }}
      </UiButton>
    </div>

    <div v-if="activeSubtab === 'social' && isAdmin"
      class="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border-subtle p-5">
      <RouterLink v-if="enabledPlatforms.length" :to="{ path: ROUTES.SOCIAL, query: { tab: 'accounts' } }"
        class="flex flex-wrap items-center gap-2 text-sm text-ink-secondary hover:text-brand-primary">
        <span class="inline-flex gap-2" aria-hidden="true">
          <ChannelBrandIcon v-for="platform in enabledPlatforms" :key="platform" :name="platform" />
        </span>
        <span>{{ t('settings.channels.socialAccounts') }}</span>
        <span v-if="linkedInCount" class="text-xs">{{ t('settings.channels.linkedin', { count: linkedInCount }) }}</span>
      </RouterLink>
      <UiButton v-if="canSyncAccounts" variant="outline" size="sm" data-gs="settings-sync-accounts"
        :loading="syncAccountsMutation.isPending.value" @click="syncDialogOpen = true">
        <RefreshCw :size="14" />
        {{ t('settings.channels.syncAccounts') }}
      </UiButton>
      <SettingsReadError v-if="accountsQuery.isError.value || capabilitiesQuery.isError.value"
        :busy="accountsQuery.isFetching.value || capabilitiesQuery.isFetching.value"
        :message="t('settings.channels.syncUnverified')" @retry="refreshChannels" />
      <p v-else-if="accountsQuery.isPending.value || capabilitiesQuery.isPending.value" role="status" class="text-sm text-ink-muted">
        {{ t('settings.common.loading') }}
      </p>
      <p v-else-if="!enabledPlatforms.length" class="text-sm text-ink-muted">
        {{ t('settings.channels.socialUnavailable') }}
      </p>
    </div>
    <MailboxSyncDialog v-if="isAdmin && syncMailboxId && mailboxes.some(mb => mb.id === syncMailboxId)"
      :key="syncMailboxId" :mailbox-id="syncMailboxId" @close="syncMailboxId = ''" @saved="refreshMailboxSync" />
    <UiDialog v-if="activeSubtab === 'social' && isAdmin" v-model:open="syncDialogOpen" :title="t('settings.channels.syncAccounts')"
      :description="t('settings.channels.syncDescription')">
      <template #footer>
        <UiButton variant="outline" size="sm" @click="syncDialogOpen = false">{{ t('settings.common.cancel') }}</UiButton>
        <UiButton variant="primary" size="sm" :disabled="!canSyncAccounts" :loading="syncAccountsMutation.isPending.value"
          @click="syncAccountsMutation.mutate()">{{ t('settings.channels.syncAccounts') }}</UiButton>
      </template>
    </UiDialog>
    <!-- 子区 A：个人 WhatsApp 接入 -->
    <p v-if="activeSubtab === 'whatsapp' && !showWhatsapp" role="status" class="py-8 text-center text-sm text-ink-muted">
      {{ t('settings.common.loading') }}
    </p>
    <section
      v-else-if="activeSubtab === 'whatsapp'"
      class="overflow-hidden rounded-xl border border-border-subtle"
      data-gs="settings-channels-whatsapp"
    >
      <div class="flex flex-col gap-3 border-b border-border-subtle px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
        <div class="flex items-start gap-3">
          <div class="inline-flex size-7 shrink-0 items-center justify-center text-brand-ink">
            <ChannelBrandIcon name="whatsapp" :size="24" />
          </div>
          <div class="space-y-0.5">
            <h2 class="font-display text-base font-semibold text-ink-primary">
              {{ t('settings.channels.wa.title') }}
            </h2>
            <p class="text-xs text-ink-secondary">{{ t('settings.channels.wa.desc') }}</p>
          </div>
        </div>
        <UiButton v-if="canConnectWhatsapp" variant="primary" size="sm" data-gs="settings-wa-create-btn" @click="waCreateOpen = true">
          <Plus :size="14" />
          {{ t('settings.channels.wa.createBtn') }}
        </UiButton>
      </div>

      <div v-if="accountsQuery.isPending.value || capabilitiesQuery.isPending.value" role="status" class="p-8 text-center text-sm text-ink-muted">
        {{ t('settings.common.loading') }}
      </div>
      <div v-else-if="accountsQuery.isError.value" role="alert" class="p-4 text-sm text-cinnabar-ink">
        {{ formatError(accountsQuery.error.value) }}
      </div>
      <div v-else-if="whatsappAccounts.length === 0 && canConnectWhatsapp" class="p-10 text-center">
        <div class="mx-auto inline-flex size-12 items-center justify-center rounded-xl border border-brand-border bg-brand-tint">
          <GainosOpticalIcon name="inbox" :size="24" />
        </div>
        <h3 class="mt-3 font-display text-sm font-semibold text-ink-primary">
          {{ t('settings.channels.wa.emptyTitle') }}
        </h3>
        <p class="mx-auto mt-1 max-w-md text-xs text-ink-secondary">
          {{ t('settings.channels.wa.emptyDesc') }}
        </p>
        <UiButton class="mt-4" variant="primary" size="sm" @click="waCreateOpen = true">
          <Plus :size="14" />
          {{ t('settings.channels.wa.createBtn') }}
        </UiButton>
      </div>
      <div v-else class="divide-y divide-border-subtle">
        <div
          v-for="acc in whatsappAccounts"
          :key="acc.id"
          class="flex flex-col gap-3 px-5 py-4 lg:flex-row lg:items-center lg:justify-between"
          data-gs="settings-wa-account-row"
        >
          <div class="space-y-1">
            <div class="flex flex-wrap items-center gap-2">
              <p class="font-medium text-ink-primary">{{ acc.displayName || t('settings.channelDesk.whatsappAccount') }}</p>
              <UiBadge :tone="acc.connectionStatus.toLowerCase() === 'connected' ? 'success' : 'warning'" dot>
                {{ statusLabel(acc.connectionStatus) }}
              </UiBadge>
              <UiBadge v-if="acc.unbindPending" tone="warning">
                {{ t('settings.channels.wa.unbindPendingBadge') }}
              </UiBadge>
            </div>
            <p class="text-xs text-ink-muted">
              {{ t('settings.channels.wa.healthLabel') }}: {{ statusLabel(acc.healthStatus) }}
              <span v-if="acc.externalIdentifier"> · {{ acc.externalIdentifier }}</span>
            </p>
          </div>

          <div class="flex flex-wrap items-center gap-1.5">
            <UiButton v-if="canConnectWhatsapp" variant="primary" size="xs" @click="startQrFlow(acc, false)">
              <QrCode :size="13" />
              {{ t('settings.channels.wa.scanQrBtn') }}
            </UiButton>
            <UiButton variant="outline" size="xs" @click="openDeviceStatus(acc)">
              <Smartphone :size="13" />
              {{ t('settings.channels.wa.deviceBtn') }}
            </UiButton>
            <UiButton v-if="canConnectWhatsapp" variant="outline" size="xs" @click="startQrFlow(acc, true)">
              <RefreshCw :size="13" />
              {{ t('settings.channels.wa.rescanBtn') }}
            </UiButton>
            <UiButton variant="outline" size="xs" @click="openWaConfirm(acc, 'logout')">
              <LogOut :size="13" />
              {{ t('settings.channels.wa.logoutBtn') }}
            </UiButton>
            <UiButton variant="outline" size="xs" @click="openWaConfirm(acc, 'disconnect')">
              <Unplug :size="13" />
              {{ t('settings.channels.wa.disconnectBtn') }}
            </UiButton>
            <UiButton
              variant="danger"
              size="xs"
              data-gs="settings-wa-unbind-btn"
              @click="openUnbindDialog(acc)"
            >
              <Trash2 :size="13" />
              {{ t('settings.channels.wa.unbindBtn') }}
            </UiButton>
          </div>
        </div>
      </div>
    </section>

    <!-- ================================================================ -->
    <!-- 子区 B：外联发信邮箱 -->
    <!-- ================================================================ -->
    <div v-else-if="activeSubtab === 'mailboxes'" class="space-y-5" data-gs="settings-channels-mailboxes">
      <section class="overflow-hidden rounded-xl border border-border-subtle">
        <div class="flex flex-col gap-3 border-b border-border-subtle px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
          <div class="flex items-start gap-3">
            <div class="inline-flex size-7 shrink-0 items-center justify-center text-brand-ink">
              <ChannelBrandIcon name="email" />
            </div>
            <div class="space-y-0.5">
              <h2 class="font-display text-base font-semibold text-ink-primary">
                {{ t('settings.channels.mailboxes.title') }}
              </h2>
              <p class="text-xs text-ink-secondary">{{ t('settings.channels.mailboxes.desc') }}</p>
            </div>
          </div>
          <UiButton variant="primary" size="sm" data-gs="settings-mailbox-add-btn" @click="openCreateMailbox">
            <Plus :size="14" />
            {{ t('settings.channels.mailboxes.addBtn') }}
          </UiButton>
        </div>

        <div v-if="mailboxesQuery.isPending.value" class="p-8 text-center text-sm text-ink-muted">
          {{ t('settings.common.loading') }}
        </div>
        <SettingsReadError v-else-if="mailboxesQuery.isError.value" :busy="mailboxesQuery.isFetching.value"
          :message="formatError(mailboxesQuery.error.value)" @retry="mailboxesQuery.refetch()" />
        <div v-else-if="mailboxes.length === 0" class="p-10 text-center">
          <div class="mx-auto inline-flex size-12 items-center justify-center rounded-xl border border-brand-border bg-brand-tint">
            <GainosOpticalIcon name="outreach" :size="24" />
          </div>
          <h3 class="mt-3 font-display text-sm font-semibold text-ink-primary">
            {{ t('settings.channels.mailboxes.emptyTitle') }}
          </h3>
          <p class="mx-auto mt-1 max-w-md text-xs text-ink-secondary">
            {{ t('settings.channels.mailboxes.emptyDesc') }}
          </p>
          <UiButton class="mt-4" variant="primary" size="sm" @click="openCreateMailbox">
            <Plus :size="14" />
            {{ t('settings.channels.mailboxes.addBtn') }}
          </UiButton>
        </div>
        <div v-else class="divide-y divide-border-subtle">
          <article
            v-for="mb in mailboxes"
            :key="mb.id"
            class="flex flex-col gap-3 px-4 py-4 hover:bg-surface-hover sm:px-5 xl:flex-row xl:items-center xl:justify-between"
            data-gs="settings-mailbox-row"
          >
            <div class="flex min-w-0 gap-3">
              <IridescentBadge icon="email" :size="32" variant="sky" />
              <div class="min-w-0 space-y-1.5">
              <div class="flex flex-wrap items-center gap-2">
                <p class="wrap-anywhere font-medium text-ink-primary">{{ mb.displayName || mb.address }}</p>
                <UiBadge :tone="mb.state === 'ACTIVE' ? 'success' : mb.state === 'PAUSED' ? 'warning' : 'neutral'" dot>
                  {{ statusLabel(mb.state) }}
                </UiBadge>
                <UiBadge tone="info">{{ statusLabel(mb.warmupStage) }}</UiBadge>
              </div>
              <p v-if="mb.displayName" class="wrap-anywhere text-xs text-ink-secondary">{{ mb.address }}</p>
              <div class="flex flex-wrap items-center gap-2 text-xs text-ink-muted">
                <span>{{ t('settings.channels.mailboxes.capSummary', { daily: mb.dailyCap, weekly: mb.weeklyCap }) }}</span>
                <span>·</span>
                <UiBadge :tone="mb.configured ? 'success' : 'warning'">
                  {{
                    mb.configured && mb.oauthConnected
                      ? t('settings.channels.mailboxes.oauthConnected')
                      : mb.configured
                        ? t('settings.channels.mailboxes.credConfigured')
                        : t('settings.channels.mailboxes.credMissing')
                  }}
                </UiBadge>
                <UiBadge v-if="mb.testPassed === true" tone="success">
                  {{ t('settings.channels.mailboxes.lastTestOk') }}
                </UiBadge>
                <UiBadge v-else-if="mb.testPassed === false" tone="danger">
                  {{ t('settings.channels.mailboxes.lastTestFail') }}
                </UiBadge>
                <span v-if="mb.testedAt">{{ t('settings.channels.mailboxes.testedAt', { time: formatDateTime(mb.testedAt) }) }}</span>
                <UiBadge v-if="mb.sentSync?.folder?.trim()" class="whitespace-normal" :tone="mb.sentSync.error ? 'warning' : 'neutral'">
                  {{ t('settings.channels.mailboxes.sentSync', { status: syncLabel(mb.sentSync) }) }}
                </UiBadge>
                <UiBadge v-if="mb.inboxSync" class="whitespace-normal" :tone="mb.inboxSync.error ? 'warning' : 'neutral'">
                  {{ t('settings.channels.mailboxes.inboxSync', { status: syncLabel(mb.inboxSync) }) }}
                </UiBadge>
              </div>
            </div>

              </div>
            <div class="flex flex-wrap items-center gap-1.5">
              <UiButton v-if="isAdmin && (mb.sentSync || mb.inboxSync)" variant="outline" size="xs"
                data-gs="settings-mailbox-sync" @click="syncMailboxId = mb.id">
                <RefreshCw :size="12" />
                {{ t('mailHistory.configureSync') }}
              </UiButton>
              <UiButton variant="outline" size="xs" @click="openEditMailbox(mb)">
                <Pencil :size="12" />
                {{ t('settings.common.edit') }}
              </UiButton>
              <UiButton variant="outline" size="xs" data-gs="settings-mailbox-cred-btn" @click="openCredentialsDialog(mb)">
                <KeyRound :size="12" />
                {{ t('settings.channels.mailboxes.credBtn') }}
              </UiButton>
              <UiButton
                variant="outline"
                size="xs"
                :loading="oauthLaunchingId === `${mb.id}:google`"
                @click="launchMailboxOAuth(mb, 'google')"
              >
                <ExternalLink :size="12" />
                {{ t('settings.channels.mailboxes.oauthGoogleBtn') }}
              </UiButton>
              <UiButton
                variant="outline"
                size="xs"
                :loading="oauthLaunchingId === `${mb.id}:m365`"
                @click="launchMailboxOAuth(mb, 'm365')"
              >
                <ExternalLink :size="12" />
                {{ t('settings.channels.mailboxes.oauthM365Btn') }}
              </UiButton>
              <UiButton
                variant="secondary"
                size="xs"
                :loading="testingMailboxId === mb.id"
                @click="handleTestMailbox(mb)"
              >
                <PlugZap :size="12" />
                {{ t('settings.channels.mailboxes.testBtn') }}
              </UiButton>
              <UiButton
                variant="danger"
                size="xs"
                @click="
                  deleteMailboxTarget = mb;
                  deleteMailboxOpen = true;
                "
              >
                <Trash2 :size="12" />
                {{ t('settings.channels.mailboxes.deleteBtn') }}
              </UiButton>
            </div>
          </article>
        </div>
      </section>
      <SettingsReadError v-if="mailboxUsageQuery.isError.value" :busy="mailboxUsageQuery.isFetching.value"
        :message="t('settings.channels.mailboxes.usageUnavailable')" @retry="mailboxUsageQuery.refetch()" />
      <section v-else-if="usageEntries.length > 0" class="space-y-3 border-b border-border-subtle pb-5">
        <h3 class="font-display text-sm font-semibold text-ink-primary">
          {{ t('settings.channels.mailboxes.usageTitle') }}
        </h3>
        <div class="grid grid-cols-2 gap-3 lg:grid-cols-3">
          <div
            v-for="[key, val] in usageEntries"
            :key="key"
            class="min-w-0 rounded-sm bg-shell p-3"
          >
            <p class="text-xs text-ink-secondary">{{ key }}</p>
            <p class="gs-tabular mt-1 font-display text-sm font-semibold text-ink-primary [overflow-wrap:anywhere]">{{ val }}</p>
          </div>
        </div>
      </section>

    </div>

    <!-- ================================================================ -->
    <!-- 子区 C：发信域 DNS + T1 体检 + 预热检查清单 + 种子测试 -->
    <!-- ================================================================ -->
    <div v-else-if="activeSubtab === 'domains'" class="space-y-6" data-gs="settings-channels-domains">
      <SettingsReadError v-if="protectionUnknown" :busy="domainHealthQuery.isFetching.value"
        :message="t('settings.channelDesk.healthUnavailable')" @retry="domainHealthQuery.refetch()" />
      <section class="overflow-hidden rounded-xl border border-border-subtle">
        <div class="flex flex-wrap items-center justify-between gap-3 border-b border-border-subtle px-4 py-4 sm:px-5">
          <div class="flex items-center gap-3">
            <IridescentBadge icon="globe" :size="32" variant="sky" />
            <div class="space-y-0.5">
              <h2 class="text-base font-semibold text-ink-primary">{{ t('settings.channels.domains.title') }}</h2>
              <p class="text-xs text-ink-secondary">{{ t('settings.channels.domains.desc') }}</p>
            </div>
          </div>
          <RouterLink :to="ROUTES.SETTINGS_COMPLIANCE"
            class="inline-flex items-center gap-1.5 text-xs font-medium text-brand-ink hover:underline focus-visible:outline-focus-ring">
            {{ t('settings.channelDesk.reviewSending') }} <GainIcon name="arrowUpRight" :size="13" />
          </RouterLink>
        </div>

        <div v-if="domainsQuery.isPending.value" class="p-8 text-center text-sm text-ink-muted">
          {{ t('settings.common.loading') }}
        </div>
        <SettingsReadError v-else-if="domainsQuery.isError.value" :busy="domainsQuery.isFetching.value"
          :message="formatError(domainsQuery.error.value)" @retry="domainsQuery.refetch()" />
        <div v-else-if="senderDomains.length === 0" class="p-8 text-center">
          <h3 class="text-sm font-semibold text-ink-primary">{{ t('settings.channels.domains.emptyTitle') }}</h3>
          <p class="mx-auto mt-1 max-w-md text-xs text-ink-secondary">
            {{ t('settings.channels.domains.emptyDesc') }}
          </p>
        </div>
        <div v-else class="divide-y divide-border-subtle">
          <div
            v-for="(dom, index) in senderDomains"
            :key="dom.id"
            class="flex flex-col gap-3 px-5 py-4 lg:flex-row lg:items-center lg:justify-between"
            data-gs="settings-domain-row"
          >
            <div class="min-w-0 space-y-2">
              <div class="flex flex-wrap items-center gap-2">
                <p class="wrap-anywhere text-sm font-semibold text-ink-primary">{{ dom.domain }}</p>
                <UiBadge v-if="domainProtection.has(dom.domain.toLowerCase())" tone="warning" dot>
                  {{ t(domainProtection.get(dom.domain.toLowerCase()) === 'OPEN' ? 'settings.compliance.health.stateOpen' : 'settings.compliance.health.stateHalfOpen') }}
                </UiBadge>
                <span class="text-xs text-ink-muted">
                  {{
                    dom.dns.checkedAt
                      ? t('settings.channels.domains.lastChecked', { time: formatDateTime(dom.dns.checkedAt) })
                      : t('settings.channels.domains.neverChecked')
                  }}
                </span>
              </div>
              <div class="flex flex-wrap gap-2">
                <UiBadge
                  v-for="check in dom.dns.checks"
                  :key="check.name"
                  :tone="check.passed === true ? 'success' : check.passed === false ? 'warning' : 'neutral'"
                >
                  <CheckCircle2 v-if="check.passed === true" :size="12" />
                  <XCircle v-else-if="check.passed === false" :size="12" />
                  {{ check.name }} · {{ dnsCheckLabel(check.passed) }}
                </UiBadge>
              </div>
            </div>

            <div class="flex flex-wrap items-center gap-2">
              <details class="text-xs text-ink-secondary">
                <summary class="cursor-pointer">{{ t('settings.channelDesk.checkOptions') }}</summary>
                <UiInput v-model="domainSelectorMap[dom.id]" class="mt-2 h-8 w-44 max-w-full text-xs"
                  :aria-label="t('settings.channelDesk.dkimSelector')"
                  :placeholder="t('settings.channels.domains.dkimSelectorPlaceholder')" />
              </details>
              <UiButton
                :variant="index === 0 ? 'primary' : 'secondary'"
                size="xs"
                :loading="verifyingDomainId === dom.id"
                @click="handleVerifyDomain(dom)"
              >
                <ShieldCheck :size="13" />
                {{
                  verifyingDomainId === dom.id
                    ? t('settings.channels.domains.verifyingBtn')
                    : t('settings.channels.domains.verifyBtn')
                }}
              </UiButton>
            </div>
          </div>
        </div>
      </section>

      <!-- T1 即时 DNS 体检 -->
      <section class="space-y-4 border-b border-border-subtle py-4" data-gs="settings-t1-dns-check">
        <div class="space-y-0.5">
          <h3 class="font-display text-sm font-semibold text-ink-primary">
            {{ t('settings.channels.domains.quickCheckTitle') }}
          </h3>
          <p class="text-xs text-ink-secondary">{{ t('settings.channels.domains.quickCheckDesc') }}</p>
        </div>
        <form class="grid grid-cols-1 gap-3 sm:grid-cols-12 sm:items-end" @submit.prevent="quickDnsMutation.mutate()">
          <div class="space-y-1 sm:col-span-5">
            <label class="text-xs font-medium text-ink-secondary">
              {{ t('settings.channels.domains.quickCheckDomainLabel') }}
            </label>
            <UiInput
              v-model="quickDnsDomain"
              :placeholder="t('settings.channels.domains.quickCheckDomainPlaceholder')"
              required
            />
          </div>
          <div class="space-y-1 sm:col-span-4">
            <label for="quick-dns-selector" class="text-xs font-medium text-ink-secondary">{{ t('settings.channelDesk.dkimSelector') }}</label>
            <UiInput
              id="quick-dns-selector" v-model="quickDnsSelector"
              :placeholder="t('settings.channels.domains.dkimSelectorPlaceholder')"
            />
          </div>
          <div class="sm:col-span-3">
            <UiButton
              type="submit"
              :variant="senderDomains.length ? 'secondary' : 'primary'"
              size="md"
              class="w-full"
              :loading="quickDnsMutation.isPending.value"
              :disabled="!quickDnsDomain.trim()"
            >
              {{ t('settings.channels.domains.quickCheckBtn') }}
            </UiButton>
          </div>
        </form>

        <div
          v-if="quickDnsResult"
          class="rounded-md border border-border-subtle bg-surface p-3.5 text-xs"
        >
          <p class="mb-2 font-medium">{{ quickDnsResult.domain }} · {{ dnsCheckLabel(quickDnsResult.ready) }}</p>
          <div class="flex flex-wrap gap-2">
            <UiBadge
              v-for="check in quickDnsResult.checks"
              :key="check.name"
              :tone="check.passed === true ? 'success' : check.passed === false ? 'warning' : 'neutral'"
            >
              {{ check.name }} · {{ dnsCheckLabel(check.passed) }}
            </UiBadge>
          </div>
          <details v-if="quickDnsResult.template" class="mt-3">
            <summary class="cursor-pointer">{{ t('settings.channels.domains.template') }}</summary>
            <pre class="mt-2 whitespace-pre-wrap break-all">{{ quickDnsResult.template }}</pre>
          </details>
        </div>
      </section>

      <!-- 预热检查清单 + 种子测试记录 -->
      <div class="grid grid-cols-1 gap-5 lg:grid-cols-12">
        <section class="space-y-4 border-b border-border-subtle py-5 lg:col-span-5" data-gs="settings-warmup-checklist">
          <div class="space-y-0.5">
            <h3 class="font-display text-sm font-semibold text-ink-primary">
              {{ t('settings.channels.domains.warmupTitle') }}
            </h3>
            <p class="text-xs text-ink-secondary">{{ t('settings.channels.domains.warmupDesc') }}</p>
          </div>

          <div v-if="warmupQuery.isPending.value" class="py-6 text-center text-xs text-ink-muted">
            {{ t('settings.common.loading') }}
          </div>
          <SettingsReadError v-else-if="warmupQuery.isError.value" :busy="warmupQuery.isFetching.value"
            :message="formatError(warmupQuery.error.value)" @retry="warmupQuery.refetch()" />
          <div v-else-if="warmupItems.length === 0" class="rounded-md border border-border-subtle bg-shell/60 p-5 text-center">
            <p class="text-xs font-medium text-ink-primary">{{ t('settings.channels.domains.warmupEmptyTitle') }}</p>
            <p class="mt-1 text-xs text-ink-muted">{{ t('settings.channels.domains.warmupEmptyDesc') }}</p>
          </div>
          <ul v-else class="gs-clean-list text-xs">
            <li v-for="(item, idx) in warmupItems" :key="idx" class="py-2.5">
              <p class="font-medium text-ink-primary">
                {{ String(item.domain ?? item.label ?? `#${idx + 1}`) }}
              </p>
              <p class="mt-0.5 break-all text-ink-secondary">
                {{ String(item.status ?? item.summary ?? item.value ?? JSON.stringify(item)) }}
              </p>
            </li>
          </ul>
        </section>

        <section class="space-y-4 border-b border-border-subtle py-5 lg:col-span-7" data-gs="settings-seed-tests">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="space-y-0.5">
              <h3 class="font-display text-sm font-semibold text-ink-primary">
                {{ t('settings.channels.domains.seedTitle') }}
              </h3>
              <p class="text-xs text-ink-secondary">{{ t('settings.channels.domains.seedDesc') }}</p>
            </div>
            <UiButton variant="secondary" size="xs" @click="openSeedDialog">
              <Plus :size="13" />
              {{ t('settings.channels.domains.seedRecordBtn') }}
            </UiButton>
          </div>

          <div v-if="seedTestsQuery.isPending.value" class="py-6 text-center text-xs text-ink-muted">
            {{ t('settings.common.loading') }}
          </div>
          <SettingsReadError v-else-if="seedTestsQuery.isError.value" :busy="seedTestsQuery.isFetching.value"
            :message="formatError(seedTestsQuery.error.value)" @retry="seedTestsQuery.refetch()" />
          <div v-else-if="seedTests.length === 0" class="rounded-md border border-border-subtle bg-shell/60 p-6 text-center">
            <p class="text-xs font-medium text-ink-primary">{{ t('settings.channels.domains.seedEmptyTitle') }}</p>
            <p class="mt-1 text-xs text-ink-muted">{{ t('settings.channels.domains.seedEmptyDesc') }}</p>
          </div>
          <ul v-else class="gs-clean-list text-xs">
            <li
              v-for="(item, idx) in seedTests"
              :key="String(item.id ?? idx)"
              class="flex flex-col gap-1 py-3 sm:flex-row sm:items-center sm:justify-between"
            >
              <div class="space-y-0.5">
                <p class="font-mono font-semibold text-ink-primary">
                  {{ String(item.domain ?? '—') }} · {{ String(item.provider ?? '—') }}
                </p>
                <p class="text-ink-muted">
                  {{ String(item.reportRef ?? '—') }} · {{ formatDateTime(String(item.testedAt ?? '')) }}
                </p>
              </div>
              <div class="flex flex-wrap gap-1.5">
                <UiBadge v-if="item.inboxPct != null" tone="neutral">
                  {{ t('settings.channels.domains.seedInboxPct') }} {{ item.inboxPct }}
                </UiBadge>
                <UiBadge v-if="item.spamPct != null" tone="neutral">
                  {{ t('settings.channels.domains.seedSpamPct') }} {{ item.spamPct }}
                </UiBadge>
              </div>
            </li>
          </ul>
        </section>
      </div>
    </div>

    <!-- ================================================================ -->
    <!-- 弹窗集合（全部走 UiDialog） -->
    <!-- ================================================================ -->

    <!-- 创建 WhatsApp 账号 -->
    <UiDialog
      v-model:open="waCreateOpen"
      :title="t('settings.channels.wa.createDialogTitle')"
      :description="t('settings.channels.wa.createDialogDesc')"
    >
      <div class="space-y-2">
        <label class="text-xs font-medium text-ink-secondary">
          {{ t('settings.channels.wa.displayNameLabel') }}
        </label>
        <UiInput
          v-model="waDisplayName"
          :placeholder="t('settings.channels.wa.displayNamePlaceholder')"
        />
      </div>
      <template #footer>
        <UiButton variant="outline" size="sm" @click="waCreateOpen = false">
          {{ t('settings.common.cancel') }}
        </UiButton>
        <UiButton
          variant="primary"
          size="sm"
          :loading="createWaMutation.isPending.value"
          :disabled="!canConnectWhatsapp"
          @click="createWaMutation.mutate()"
        >
          {{ t('settings.common.create') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- WhatsApp 二维码弹窗 -->
    <UiDialog
      v-model:open="qrDialogOpen"
      :title="t('settings.channels.wa.qrDialogTitle')"
      :description="t('settings.channels.wa.qrDialogDesc')"
    >
      <div class="flex flex-col items-center gap-4 py-2 text-center" data-gs="settings-wa-qr-body">
        <div v-if="qrLoading" class="py-10 text-sm text-ink-muted">
          {{ t('settings.channels.wa.qrGenerating') }}
        </div>
        <div
          v-else-if="isQrConnected"
          class="gs-panel-pine w-full p-5 text-sm font-medium"
        >
          {{ t('settings.channels.wa.qrConnected') }}
        </div>
        <p v-else-if="qrChanged" role="status" class="gs-panel-brass w-full p-4 text-sm">
          {{ t('settings.channelDesk.qrResetHint') }}
        </p>
        <template v-else>
          <div class="flex aspect-square w-56 max-w-full items-center justify-center rounded-xl border border-border-subtle bg-surface p-3">
            <img
              v-if="qrDataUrl && qrRemainingSeconds !== 0"
              :src="qrDataUrl"
              :alt="t('settings.channelDesk.qrAlt')"
              class="size-full object-contain"
            />
            <p v-else class="text-xs text-ink-muted">{{ t('settings.channels.wa.qrUnavailable') }}</p>
          </div>
          <div class="space-y-1">
            <UiBadge :tone="qrRemainingSeconds === 0 ? 'danger' : 'info'" dot>
              {{ t(qrRemainingSeconds === 0 ? 'settings.channels.wa.qrExpired' : 'settings.channels.wa.qrWaitingScan') }}
            </UiBadge>
            <p v-if="qrRemainingSeconds !== null && qrRemainingSeconds > 0" class="gs-tabular text-xs text-ink-secondary">
              {{
                t('settings.channels.wa.qrCountdown', { seconds: qrRemainingSeconds })
              }}
            </p>
          </div>
        </template>
      </div>
      <template #footer>
        <UiButton
          v-if="qrAccount && !isQrConnected"
          variant="outline"
          size="sm"
          :loading="qrLoading"
          @click="startQrFlow(qrAccount, false)"
        >
          <RefreshCw :size="13" />
          {{ t('settings.channels.wa.qrRefreshBtn') }}
        </UiButton>
        <UiButton variant="primary" size="sm" @click="qrDialogOpen = false">
          {{ t('settings.common.close') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- WhatsApp 设备状态弹窗 -->
    <UiDialog
      v-model:open="deviceDialogOpen"
      :title="t('settings.channels.wa.deviceDialogTitle')"
      :description="t('settings.channels.wa.deviceDialogDesc')"
    >
      <div v-if="deviceLoading" class="py-6 text-center text-sm text-ink-muted">
        {{ t('settings.common.loading') }}
      </div>
      <dl v-else-if="deviceSnapshot" class="grid grid-cols-1 gap-2.5 text-xs sm:grid-cols-2">
        <div
          v-for="[k, v] in Object.entries(deviceSnapshot)"
          :key="k"
          class="rounded-md border border-border-subtle bg-shell/60 p-2.5"
        >
          <dt class="font-mono text-[11px] text-ink-muted">{{ k }}</dt>
          <dd class="mt-0.5 break-all font-medium text-ink-primary">
            {{ typeof v === 'object' ? JSON.stringify(v) : String(v) }}
          </dd>
        </div>
      </dl>
      <template #footer>
        <UiButton variant="primary" size="sm" @click="deviceDialogOpen = false">
          {{ t('settings.common.close') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- WhatsApp 登出 / 断连确认 -->
    <UiDialog
      v-model:open="waConfirmOpen"
      :title="
        waConfirmMode === 'logout'
          ? t('settings.channels.wa.logoutConfirmTitle')
          : t('settings.channels.wa.disconnectConfirmTitle')
      "
      :description="
        waConfirmMode === 'logout'
          ? t('settings.channels.wa.logoutConfirmDesc', { name: waConfirmAccount?.displayName || waConfirmAccount?.id || '' })
          : t('settings.channels.wa.disconnectConfirmDesc', { name: waConfirmAccount?.displayName || waConfirmAccount?.id || '' })
      "
    >
      <template #footer>
        <UiButton variant="outline" size="sm" @click="waConfirmOpen = false">
          {{ t('settings.common.cancel') }}
        </UiButton>
        <UiButton
          variant="danger"
          size="sm"
          :loading="waConfirmMutation.isPending.value"
          @click="waConfirmMutation.mutate()"
        >
          {{ t('settings.common.confirm') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- WhatsApp 两阶段安全解绑弹窗 -->
    <UiDialog
      v-model:open="unbindDialogOpen"
      :title="t('settings.channels.wa.unbindDialogTitle')"
      :description="t('settings.channels.wa.unbindDialogDesc')"
    >
      <div class="space-y-3" data-gs="settings-wa-two-stage-unbind">
        <div
          class="rounded-md border p-3.5 text-xs"
          :class="unbindStage === 2 ? 'border-pine-border bg-pine-bg text-pine-ink' : 'border-brand-border bg-brand-tint text-brand-ink'"
        >
          <p class="font-semibold">{{ t('settings.channels.wa.unbindStep1Label') }}</p>
          <p class="mt-1 font-mono text-[11px]">
            expectedResourceVersion = {{ unbindResourceVersion }}
          </p>
        </div>
        <div
          class="rounded-md border p-3.5 text-xs"
          :class="unbindStage === 2 ? 'border-cinnabar-border bg-cinnabar-bg text-cinnabar-ink' : 'border-border-subtle bg-shell text-ink-muted'"
        >
          <p class="font-semibold">{{ t('settings.channels.wa.unbindStep2Label') }}</p>
        </div>
      </div>
      <template #footer>
        <UiButton variant="outline" size="sm" @click="unbindDialogOpen = false">
          {{ t('settings.common.cancel') }}
        </UiButton>
        <UiButton
          v-if="unbindStage === 1"
          variant="primary"
          size="sm"
          :loading="disableAccountMutation.isPending.value"
          data-gs="settings-wa-unbind-step1"
          @click="disableAccountMutation.mutate()"
        >
          {{ t('settings.channels.wa.unbindStep1Btn') }}
        </UiButton>
        <UiButton
          v-else
          variant="danger"
          size="sm"
          :loading="unbindAccountMutation.isPending.value"
          data-gs="settings-wa-unbind-step2"
          @click="unbindAccountMutation.mutate()"
        >
          {{ t('settings.channels.wa.unbindStep2Btn') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 新建 / 编辑发信箱 -->
    <UiDialog
      v-model:open="mailboxDialogOpen"
      :title="
        editingMailbox
          ? t('settings.channels.mailboxes.editDialogTitle')
          : t('settings.channels.mailboxes.createDialogTitle')
      "
    >
      <form id="mailbox-form" class="space-y-3.5" @submit.prevent="saveMailboxMutation.mutate()">
        <div class="space-y-1">
          <label class="text-xs font-medium text-ink-secondary">
            {{ t('settings.channels.mailboxes.fieldAddress') }}
          </label>
          <UiInput
            v-model="mailboxForm.address" maxlength="320"
            type="email"
            :disabled="Boolean(editingMailbox)"
            :placeholder="t('settings.channels.mailboxes.fieldAddressPlaceholder')"
            required
          />
        </div>
        <div class="space-y-1">
          <label class="text-xs font-medium text-ink-secondary">
            {{ t('settings.channels.mailboxes.fieldDisplayName') }}
          </label>
          <UiInput
            v-model="mailboxForm.displayName" maxlength="200"
            :placeholder="t('settings.channels.mailboxes.fieldDisplayNamePlaceholder')"
            required
          />
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div class="space-y-1">
            <label class="text-xs font-medium text-ink-secondary">
              {{ t('settings.channels.mailboxes.fieldWarmupStage') }}
            </label>
            <UiSelect v-model="mailboxForm.warmupStage" :options="warmupStageOptions" class="w-full" />
          </div>
          <div class="space-y-1">
            <label class="text-xs font-medium text-ink-secondary">
              {{ t('settings.channels.mailboxes.fieldState') }}
            </label>
            <UiSelect v-model="mailboxForm.state" :options="mailboxStateOptions" class="w-full" />
          </div>
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div class="space-y-1">
            <label class="text-xs font-medium text-ink-secondary">
              {{ t('settings.channels.mailboxes.fieldDailyCap') }}
            </label>
            <UiInput v-model="mailboxForm.dailyCap" type="number" min="1" max="500" required inputmode="numeric" />
          </div>
          <div class="space-y-1">
            <label class="text-xs font-medium text-ink-secondary">
              {{ t('settings.channels.mailboxes.fieldWeeklyCap') }}
            </label>
            <UiInput v-model="mailboxForm.weeklyCap" type="number" min="1" max="2000" required inputmode="numeric" />
          </div>
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div class="space-y-1">
            <label class="text-xs font-medium text-ink-secondary">
              {{ t('settings.channels.mailboxes.fieldProvider') }}
            </label>
            <UiInput
              v-model="mailboxForm.provider" maxlength="32"
              :placeholder="t('settings.channels.mailboxes.fieldProviderPlaceholder')"
            />
          </div>
          <div class="space-y-1">
            <label class="text-xs font-medium text-ink-secondary">
              {{ t('settings.channels.mailboxes.fieldTimezone') }}
            </label>
            <UiInput v-model="mailboxForm.timezone" maxlength="64" placeholder="UTC" required />
          </div>
        </div>
      </form>
      <template #footer>
        <UiButton variant="outline" size="sm" @click="mailboxDialogOpen = false">
          {{ t('settings.common.cancel') }}
        </UiButton>
        <UiButton
          type="submit"
          form="mailbox-form"
          variant="primary"
          size="sm"
          :loading="saveMailboxMutation.isPending.value"
          :disabled="!mailboxForm.address.trim() || !mailboxForm.displayName.trim()"
        >
          {{ t('settings.common.save') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- SMTP / IMAP 加密凭据配置（密码默认掩码且永不回显明文） -->
    <UiDialog
      v-model:open="credDialogOpen"
      :title="t('settings.channels.mailboxes.credDialogTitle')"
      :description="t('settings.channels.mailboxes.credDialogDesc')"
    >
      <form id="cred-form" class="space-y-3.5" @submit.prevent="saveCredentialsMutation.mutate()">
        <div class="gs-panel-pine px-3.5 py-2.5 text-xs">
          {{ t('settings.channels.mailboxes.credSecurityNotice') }}
        </div>
        <div class="grid grid-cols-3 gap-3">
          <div class="col-span-2 space-y-1">
            <label class="text-xs font-medium text-ink-secondary">
              {{ t('settings.channels.mailboxes.smtpHost') }}
            </label>
            <UiInput v-model="credForm.smtpHost" placeholder="smtp.gmail.com" required />
          </div>
          <div class="space-y-1">
            <label class="text-xs font-medium text-ink-secondary">
              {{ t('settings.channels.mailboxes.smtpPort') }}
            </label>
            <UiInput v-model="credForm.smtpPort" type="number" inputmode="numeric" required />
          </div>
        </div>
        <label class="flex items-center gap-2 text-xs text-ink-secondary">
          <input v-model="credForm.smtpSecure" type="checkbox" class="rounded border-border-default" />
          {{ t('settings.channels.mailboxes.smtpSecure') }}
        </label>
        <div class="grid grid-cols-2 gap-3">
          <div class="space-y-1">
            <label class="text-xs font-medium text-ink-secondary">
              {{ t('settings.channels.mailboxes.smtpUsername') }}
            </label>
            <UiInput v-model="credForm.username" autocomplete="off" />
          </div>
          <div class="space-y-1">
            <label class="text-xs font-medium text-ink-secondary">
              {{ t('settings.channels.mailboxes.smtpPassword') }}
            </label>
            <UiInput
              v-model="credForm.password"
              type="password"
              autocomplete="new-password"
              :placeholder="t('settings.channels.mailboxes.passwordMaskedPlaceholder')"
            />
          </div>
        </div>

        <div class="border-t border-border-subtle pt-3">
          <div class="grid grid-cols-3 gap-3">
            <div class="col-span-2 space-y-1">
              <label class="text-xs font-medium text-ink-secondary">
                {{ t('settings.channels.mailboxes.imapHost') }}
              </label>
              <UiInput v-model="credForm.imapHost" placeholder="imap.gmail.com" />
            </div>
            <div class="space-y-1">
              <label class="text-xs font-medium text-ink-secondary">
                {{ t('settings.channels.mailboxes.imapPort') }}
              </label>
              <UiInput v-model="credForm.imapPort" type="number" inputmode="numeric" />
            </div>
          </div>
          <div class="mt-3 grid grid-cols-2 gap-3">
            <div class="space-y-1">
              <label class="text-xs font-medium text-ink-secondary">
                {{ t('settings.channels.mailboxes.imapUsername') }}
              </label>
              <UiInput v-model="credForm.imapUsername" autocomplete="off" />
            </div>
            <div class="space-y-1">
              <label class="text-xs font-medium text-ink-secondary">
                {{ t('settings.channels.mailboxes.imapPassword') }}
              </label>
              <UiInput
                v-model="credForm.imapPassword"
                type="password"
                autocomplete="new-password"
                :placeholder="t('settings.channels.mailboxes.passwordMaskedPlaceholder')"
              />
            </div>
          </div>
        </div>
      </form>
      <template #footer>
        <UiButton variant="outline" size="sm" @click="clearPasswords(); credDialogOpen = false">
          {{ t('settings.common.cancel') }}
        </UiButton>
        <UiButton
          type="submit"
          form="cred-form"
          variant="primary"
          size="sm"
          :loading="saveCredentialsMutation.isPending.value"
          :disabled="!credForm.smtpHost.trim()"
        >
          {{ t('settings.common.save') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 删除发信箱确认 -->
    <UiDialog
      v-model:open="deleteMailboxOpen"
      :title="t('settings.channels.mailboxes.deleteDialogTitle')"
      :description="t('settings.channels.mailboxes.deleteDialogDesc', { address: deleteMailboxTarget?.address ?? '' })"
    >
      <template #footer>
        <UiButton variant="outline" size="sm" @click="deleteMailboxOpen = false">
          {{ t('settings.common.cancel') }}
        </UiButton>
        <UiButton
          variant="danger"
          size="sm"
          :loading="deleteMailboxMutation.isPending.value"
          @click="deleteMailboxMutation.mutate()"
        >
          {{ t('settings.common.delete') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 录入种子测试 -->
    <UiDialog v-model:open="seedDialogOpen" :title="t('settings.channels.domains.seedDialogTitle')">
      <form id="seed-test-form" class="space-y-3" @submit.prevent="recordSeedMutation.mutate()">
        <div class="grid gap-3 sm:grid-cols-2">
          <div class="min-w-0 space-y-1">
            <label for="seed-domain" class="text-xs font-medium text-ink-secondary">
              {{ t('settings.channels.domains.seedDomain') }}
            </label>
            <UiInput id="seed-domain" v-model="seedForm.domain" maxlength="253" required />
          </div>
          <div class="min-w-0 space-y-1">
            <label for="seed-provider" class="text-xs font-medium text-ink-secondary">
              {{ t('settings.channels.domains.seedProvider') }}
            </label>
            <UiSelect id="seed-provider" v-model="seedForm.provider" :options="seedProviderOptions" class="w-full" />
          </div>
        </div>
        <p class="text-xs leading-relaxed text-ink-secondary">{{ t('settings.channels.domains.seedRatesHint') }}</p>
        <div class="grid gap-3 sm:grid-cols-2">
          <div v-for="rate in seedRates" :key="rate.field" class="min-w-0 space-y-1">
            <label :for="`seed-${rate.field}`" class="text-xs text-ink-secondary">{{ t(rate.label) }}</label>
            <UiInput :id="`seed-${rate.field}`" v-model="seedForm[rate.field]" type="number" min="0" max="100" step="any" />
          </div>
        </div>
        <div class="space-y-1">
          <label for="seed-report" class="text-xs font-medium text-ink-secondary">
            {{ t('settings.channels.domains.seedReportRef') }}
          </label>
          <UiInput id="seed-report" v-model="seedForm.reportRef" maxlength="256" required />
        </div>
        <div class="space-y-1">
          <div class="flex flex-wrap items-center justify-between gap-1">
            <label for="seed-hash" class="text-xs font-medium text-ink-secondary">
              {{ t('settings.channels.domains.seedContentHash') }}
            </label>
            <UiButton type="button" variant="ghost" size="xs" @click="autoDeriveSeedHash">
              {{ t('settings.channels.domains.seedAutoHashBtn') }}
            </UiButton>
          </div>
          <UiInput id="seed-hash" v-model="seedForm.contentHash" class="font-mono text-xs" />
        </div>
      </form>
      <template #footer>
        <UiButton variant="outline" size="sm" @click="seedDialogOpen = false">
          {{ t('settings.common.cancel') }}
        </UiButton>
        <UiButton
          type="submit"
          form="seed-test-form"
          variant="primary"
          size="sm"
          :loading="recordSeedMutation.isPending.value"
          :disabled="!seedForm.domain.trim() || !seedForm.reportRef.trim()"
        >
          {{ t('settings.common.save') }}
        </UiButton>
      </template>
    </UiDialog>
  </div>
</template>
