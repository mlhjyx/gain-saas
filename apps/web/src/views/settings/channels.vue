<script lang="ts" setup>
import type {
  ChannelAccount,
  ChannelProvider,
  ConnectionAttempt,
  PersonalWhatsAppDevice,
  PersonalWhatsAppSession,
} from '#/api/channels';
import type { ConnectablePlatformOption } from './channel-connect-grid.vue';

import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  Alert,
  Button,
  Checkbox,
  Modal,
  Skeleton,
  Tag,
} from 'ant-design-vue';

import { IconifyIcon } from '@vben/icons';

import {
  authorizationPath,
  channelError,
  channelErrorCode,
  channelsApi,
  personalWhatsAppError,
} from '#/api/channels';
import SettingsShell from '#/components/gainos/settings-shell.vue';
import GsStatusIcon from '#/components/gainos/ui/gs-status-icon.vue';
import GsTag from '#/components/gainos/ui/gs-tag.vue';
import { useChannelCapabilities } from '#/composables/use-channel-capabilities';
import { channelEventBus, useChannelRefresh } from '#/composables/use-channel-refresh';
import { useWorkspaceAccess } from '#/composables/use-workspace-access';
import { $t } from '#/locales';
import { useSocialPublishQueueStore } from '#/stores/social-publish-queue';
import { newAttemptId } from '#/utils/attempt-id';

import ChannelConnectGrid from './channel-connect-grid.vue';
import ChannelPlatformIcon from './channel-platform-icon.vue';

defineOptions({ name: 'SettingsChannels' });

type ConfirmAction = 'unbind';
type ConnectModalStep =
  | 'checking'
  | 'choose'
  | 'error'
  | 'incomplete'
  | 'redirecting'
  | 'select_pages'
  | 'success';
type PlatformFilter = 'all' | ChannelProvider;
type ScanMode = 'bind' | 'reconnect' | 'rescan';
type ScanPhase = 'awaiting' | 'connected' | 'device' | 'error' | 'expired' | 'starting' | 'waiting';
type StatusTone = 'danger' | 'info' | 'neutral' | 'success' | 'warning';

interface ScanState {
  session: number;
  accountId: string;
  accountName: string;
  mode: ScanMode;
  phase: ScanPhase;
  generation: number;
  qrDataUrl: string;
  expiresAt: string;
  message: string;
  retryable: boolean;
  device: PersonalWhatsAppDevice | null;
}

const KNOWN_PROVIDERS: ChannelProvider[] = ['facebook', 'instagram', 'x', 'tiktok', 'linkedin', 'whatsapp'];

const route = useRoute();
const router = useRouter();
const { ensureLoaded, isAdmin: workspaceAdmin, loaded } = useWorkspaceAccess();
const {
  capabilities,
  identity: userIdentity,
  maxTargetsOf,
  personalWhatsApp,
  providers,
  publishing,
  refresh: readCapabilities,
} = useChannelCapabilities();

const publishQueue = useSocialPublishQueueStore();
const identity = computed(() => publishQueue.sessionInvalidated ? '' : userIdentity.value);
const activeSession = computed(() => Boolean(identity.value) && !publishQueue.sessionChecking);
const isAdmin = computed(() => activeSession.value && workspaceAdmin.value);
const refreshCapabilities = (force: boolean) => activeSession.value && readCapabilities(force);

const accounts = shallowRef<ChannelAccount[]>([]);
const checking = shallowRef<Map<string, number> | null>(null);
const unverified = shallowRef(new Map<string, number>());
const connection = shallowRef<ConnectionAttempt | null>(null);
const picked = ref<string[]>([]);
const notice = ref('');
const errorText = ref('');
const busy = ref(false);
const loading = ref(false);
const initialLoaded = ref(false);
const ask = shallowRef<{ action: ConfirmAction; account: ChannelAccount } | null>(null);
const scan = shallowRef<ScanState | null>(null);
const now = ref(Date.now());

// 频道管理视图状态：筛选、统一连接与 OAuth 弹窗、批量解绑
const selectedPlatform = ref<PlatformFilter>('all');
const connectModalOpen = ref(false);
const connectStep = ref<ConnectModalStep>('choose');
const connectProvider = ref<ChannelProvider | null>(null);
const connectReauthorizeAccountId = ref<string | null>(null);
const connectError = ref('');
const connectErrorCode = ref<string | undefined>(undefined);
const connectSuccessAccounts = shallowRef<ChannelAccount[]>([]);
const bulkMode = ref(false);
const bulkSelectedIds = ref<string[]>([]);
const bulkAskOpen = ref(false);

const validId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const attemptId = computed(() =>
  typeof route.query.attemptId === 'string' && validId.test(route.query.attemptId)
    ? route.query.attemptId.toLowerCase()
    : null,
);
const authLink = computed(() => (connection.value ? authorizationPath(connection.value) : null));
const activeConnectProvider = computed<ChannelProvider | null>(
  () => connection.value?.provider ?? connectProvider.value,
);
const attemptPlatform = computed(() => platformLabel(activeConnectProvider.value ?? undefined));
const attemptMaxTargets = computed(() => maxTargetsOf(connection.value?.provider));
const multipleTargets = computed(() => attemptMaxTargets.value > 1);
const connectModalWidth = computed(() => (connectStep.value === 'choose' ? 680 : 520));
const connectModalLocked = computed(() => !isAdmin.value || busy.value || connectStep.value === 'redirecting');
const connectModalTitle = computed(() => {
  switch (connectStep.value) {
    case 'select_pages': {
      return $t('gainosChannels.settings.selectPageModalTitle', { provider: attemptPlatform.value });
    }
    case 'redirecting':
    case 'checking':
    case 'incomplete': {
      return activeConnectProvider.value
        ? $t('gainosChannels.settings.authorization', { provider: attemptPlatform.value })
        : $t('gainosChannels.settings.connectNewChannel');
    }
    default: {
      return $t('gainosChannels.settings.connectNewChannel');
    }
  }
});
const pickedSingle = computed({
  get: () => picked.value[0] ?? '',
  set: (value: string) => {
    picked.value = value ? [value] : [];
  },
});

const enabledPublishProviders = computed(() => new Set(providers.value.map(({ provider }) => provider)));
const instagramAccounts = computed(() => accounts.value.filter((account) => account.provider === 'instagram'));
const instagramNeedsReconnect = computed(() =>
  instagramAccounts.value.some(
    (account) => !account.profileMissing
      && (account.connectionStatus === 'action_required' || account.healthStatus === 'degraded'),
  ),
);
const whatsappUnavailable = computed(() =>
  personalWhatsApp.value.state === 'active'
    ? $t('gainosChannels.personalWhatsApp.notEnabled')
    : $t('gainosChannels.personalWhatsApp.unavailable'),
);

const platformCounts = computed(() => {
  const counts = new Map<ChannelProvider, number>();
  for (const account of accounts.value) {
    counts.set(account.provider, (counts.get(account.provider) ?? 0) + 1);
  }
  return counts;
});

function isProviderAvailable(provider: ChannelProvider) {
  if (provider === 'whatsapp') return personalWhatsApp.value.enabled;
  return publishing.value && enabledPublishProviders.value.has(provider);
}

function providerDisabledReason(provider: ChannelProvider) {
  if (provider === 'whatsapp') return whatsappUnavailable.value;
  return $t('gainosChannels.publishing.unavailable');
}

const connectablePlatforms = computed<ConnectablePlatformOption[]>(() => {
  const items: ConnectablePlatformOption[] = KNOWN_PROVIDERS.map((provider) => {
    const available = isProviderAvailable(provider);
    let badge: string | undefined;
    let hint: string | undefined;
    if (!available) {
      badge = $t('gainosChannels.settings.unavailableBadge');
    } else if (provider === 'instagram') {
      badge = $t('gainosChannels.settings.proAccountBadge');
      hint = $t('gainosChannels.settings.instagramHint');
    } else if (provider === 'linkedin') {
      badge = $t('gainosChannels.settings.linkedinPageBadge');
      hint = $t('gainosChannels.settings.linkedinHint');
    } else if (provider === 'whatsapp') {
      badge = $t('gainosChannels.settings.qrBindBadge');
    }
    return {
      provider,
      label: platformLabel(provider),
      available,
      boundCount: platformCounts.value.get(provider) ?? 0,
      badge,
      hint,
      disabledReason: available ? undefined : providerDisabledReason(provider),
    };
  });
  return items.sort((a, b) => Number(b.available) - Number(a.available));
});

const hasAnyConnectablePlatform = computed(() => connectablePlatforms.value.some((item) => item.available));
const boundPlatforms = computed(() => connectablePlatforms.value.filter((item) => item.boundCount > 0));

const filteredAccounts = computed(() => {
  if (selectedPlatform.value === 'all') return accounts.value;
  return accounts.value.filter((account) => account.provider === selectedPlatform.value);
});

const showSyncWarning = computed(() => !checking.value && filteredAccounts.value.some(isUnverified));
const reauthorizeProfileMissing = computed(() =>
  accounts.value.some((account) => account.id === connectReauthorizeAccountId.value && account.profileMissing),
);

const selectableAccounts = computed(() =>
  filteredAccounts.value.filter((account) => !account.unbindPending),
);

const bulkSelectedAccounts = computed(() => {
  const idSet = new Set(bulkSelectedIds.value);
  return accounts.value.filter((account) => idSet.has(account.id) && !account.unbindPending);
});

const bulkIncludesWhatsApp = computed(() =>
  bulkSelectedAccounts.value.some((account) => account.provider === 'whatsapp'),
);

const allFilteredSelected = computed(
  () =>
    selectableAccounts.value.length > 0
    && selectableAccounts.value.every((account) => bulkSelectedIds.value.includes(account.id)),
);

const someFilteredSelected = computed(
  () =>
    selectableAccounts.value.some((account) => bulkSelectedIds.value.includes(account.id))
    && !allFilteredSelected.value,
);

const currentHeading = computed(() =>
  selectedPlatform.value === 'all'
    ? $t('gainosChannels.settings.allChannels')
    : platformLabel(selectedPlatform.value),
);

const showInstagramReconnectHint = computed(
  () =>
    instagramNeedsReconnect.value
    && (selectedPlatform.value === 'all' || selectedPlatform.value === 'instagram'),
);

const showWhatsAppRiskNotice = computed(
  () => selectedPlatform.value === 'whatsapp' && personalWhatsApp.value.enabled,
);

const qrRemaining = computed<null | number>(() => {
  const current = scan.value;
  if (!current?.expiresAt) return null;
  const expires = Date.parse(current.expiresAt);
  return Number.isFinite(expires) ? Math.max(0, Math.ceil((expires - now.value) / 1000)) : null;
});
const deviceName = computed(
  () => scan.value?.device?.accountProfile?.name ?? scan.value?.device?.displayName ?? '',
);
const devicePhone = computed(
  () => scan.value?.device?.accountProfile?.phoneLast4 ?? scan.value?.device?.externalIdentifier ?? '',
);
const scanTitle = computed(() => {
  const current = scan.value;
  if (!current) return '';
  switch (current.mode) {
    case 'bind': {
      return $t('gainosChannels.personalWhatsApp.scan.bindTitle');
    }
    case 'rescan': {
      return $t('gainosChannels.personalWhatsApp.scan.rescanTitle');
    }
    default: {
      return $t('gainosChannels.personalWhatsApp.scan.reconnectTitle');
    }
  }
});
const askTitle = computed(() => {
  const prompt = ask.value;
  if (!prompt) return '';
  return prompt.account.provider === 'whatsapp'
    ? $t('gainosChannels.personalWhatsApp.actions.unbind')
    : $t('gainosChannels.settings.unbind');
});
const askImpact = computed(() => {
  const prompt = ask.value;
  if (!prompt) return '';
  const account = accountDisplayName(prompt.account);
  return prompt.account.provider === 'whatsapp'
    ? $t('gainosChannels.personalWhatsApp.unbindImpact', { account })
    : $t('gainosChannels.settings.unbindImpact', {
        account,
        platform: platformLabel(prompt.account.provider),
      });
});
const askDanger = computed(() => Boolean(ask.value));

const startKeys = new Map<ChannelProvider, string>();
const unbindKeys = new Map<string, string>();
let selection: { key: string; signature: string } | undefined;
let accountReads = new AbortController();
let checkOnEntry = true;
let stopVisibilityReturn: (() => void) | undefined;
let unverifiedAfterRead: Map<string, number> | null = null;
let accountRequest = 0;
let attemptRequest = 0;
let scanSequence = 0;
let qrTimer: number | undefined;
let deviceTimer: number | undefined;
let countdownTimer: number | undefined;
let qrInFlight = false;
let deviceInFlight = false;

function updateAccountList(next: ChannelAccount[]) {
  const current = new Map(accounts.value.map((account) => [account.id, account]));
  accounts.value = next.map((account) => {
    const previous = current.get(account.id);
    return previous && previous.resourceVersion > account.resourceVersion ? previous : account;
  });
}

async function refreshAccounts() {
  const { signal } = accountReads;
  if (!isAdmin.value || signal.aborted) return;
  const request = ++accountRequest;
  loading.value = true;
  try {
    const next = await channelsApi.accounts({ signal });
    if (request !== accountRequest || signal.aborted) return;
    updateAccountList(next);
    // 同步后的读取可能被更新的 SSE 快照取代，以最终成功读回的列表为准。
    if (unverifiedAfterRead) {
      unverified.value = unverifiedAfterRead;
      unverifiedAfterRead = null;
    }
  } catch (error) {
    if (request === accountRequest && !signal.aborted) errorText.value = channelError(error);
  } finally {
    if (request === accountRequest && !signal.aborted) {
      loading.value = false;
      initialLoaded.value = true;
    }
  }
}

function canCheckConnection(account: ChannelAccount) {
  return account.provider !== 'whatsapp' && account.riskStatus !== 'disabled'
    && !account.unbindPending && !account.profileMissing
    && ['connected', 'action_required', 'disconnected'].includes(account.connectionStatus);
}

function isChecking(account: ChannelAccount) {
  return checking.value?.get(account.id) === account.resourceVersion && canCheckConnection(account);
}

function isUnverified(account: ChannelAccount) {
  return unverified.value.get(account.id) === account.resourceVersion && canCheckConnection(account);
}

async function syncAccounts() {
  const { signal } = accountReads;
  if (signal.aborted || !isAdmin.value || checking.value) return;
  checkOnEntry = false;
  if (!publishing.value) return;
  const targets = accounts.value.filter(canCheckConnection);
  if (!targets.length) return;
  unverifiedAfterRead = null;
  // 仅标记本轮读取的版本。重新授权、解绑或实时更新后的新状态优先。
  const versions = new Map(targets.map((account) => [account.id, account.resourceVersion]));
  checking.value = versions;
  let unresolved = versions;
  try {
    const result = await channelsApi.syncAccounts({ signal });
    if (Array.isArray(result.unverifiedAccountIds) && result.checked > 0) {
      const unknown = new Set(result.unverifiedAccountIds);
      unresolved = new Map([...versions].filter(([id]) => unknown.has(id)));
    }
  } catch {
    // 请求失败时仍读回本地状态，不能据此判断账号已断开。
  }
  if (signal.aborted) return;
  unverified.value = versions;
  unverifiedAfterRead = unresolved;
  await refreshAccounts();
  if (signal.aborted) return;
  checking.value = null;
}

async function applyAttemptState(next: ConnectionAttempt) {
  if (connection.value?.id !== next.id || connection.value.snapshotVersion !== next.snapshotVersion) {
    picked.value = [];
  } else {
    picked.value = picked.value.filter((id) =>
      next.destinations?.some((item) => item.id === id && item.availability === 'available'));
  }
  connection.value = next;
  connectProvider.value = next.provider;
  if (next.accountId) connectReauthorizeAccountId.value = next.accountId;
  connectError.value = '';
  connectErrorCode.value = undefined;
  notice.value = '';

  if (next.status === 'connected') {
    connectSuccessAccounts.value = next.account ? [next.account] : [];
    if (next.profileShared) notice.value = $t('gainosChannels.settings.profileSharedNotice');
    connectStep.value = 'success';
    await refreshAccounts();
    return;
  }
  if (next.status === 'destination_selection_required') {
    connectStep.value = 'select_pages';
    return;
  }
  if (next.status === 'authorization_required' && authorizationPath(next)) {
    connectStep.value = 'incomplete';
    return;
  }
  connectError.value = $t('gainosChannels.settings.attemptEnded', {
    provider: platformLabel(next.provider),
  });
  connectStep.value = 'error';
}

async function loadAttempt(force = false, openModal = false) {
  const id = attemptId.value;
  if (!id || !isAdmin.value) return;
  const request = ++attemptRequest;
  if (openModal) {
    connectModalOpen.value = true;
    connectStep.value = 'checking';
    connectError.value = '';
    connectErrorCode.value = undefined;
  }
  busy.value = true;
  try {
    let next = force ? await channelsApi.refreshAttempt(id) : await channelsApi.attempt(id);
    if (request !== attemptRequest || attemptId.value !== id) return;
    // 重新授权回跳时服务端 GET 不触发主动发现，自动补一次 refresh 完成核验。
    if (!force && next.status === 'authorization_required' && next.accountId) {
      next = await channelsApi.refreshAttempt(id);
    }
    if (request !== attemptRequest || attemptId.value !== id) return;
    await applyAttemptState(next);
  } catch (error) {
    if (request !== attemptRequest) return;
    connectError.value = channelError(error);
    connectErrorCode.value = channelErrorCode(error);
    connectStep.value = 'error';
    connectModalOpen.value = true;
  } finally {
    if (request === attemptRequest) busy.value = false;
  }
}

async function setAttempt(next: ConnectionAttempt | null) {
  attemptRequest += 1;
  connection.value = next;
  picked.value = [];
  selection = undefined;
  const query = { ...route.query };
  if (next) query.attemptId = next.id;
  else delete query.attemptId;
  await router.replace({ query });
}

function openConnectModal() {
  if (!isAdmin.value || busy.value) return;
  connectStep.value = 'choose';
  connectProvider.value = null;
  connectReauthorizeAccountId.value = null;
  connectError.value = '';
  connectErrorCode.value = undefined;
  connectSuccessAccounts.value = [];
  connectModalOpen.value = true;
}

async function backToChoosePlatform() {
  if (connectModalLocked.value) return;
  const { signal } = accountReads;
  if (connection.value && ['authorization_required', 'destination_selection_required'].includes(connection.value.status)) {
    await channelsApi.cancelAttempt(connection.value.id).catch(() => undefined);
    if (signal.aborted) return;
  }
  await setAttempt(null);
  if (signal.aborted) return;
  connectProvider.value = null;
  connectReauthorizeAccountId.value = null;
  connectError.value = '';
  connectErrorCode.value = undefined;
  connectSuccessAccounts.value = [];
  connectStep.value = 'choose';
}

async function closeConnectModal(cancelActive = false) {
  if (connectModalLocked.value) return;
  const { signal } = accountReads;
  const active = connection.value;
  if (cancelActive && active && ['authorization_required', 'destination_selection_required'].includes(active.status)) {
    busy.value = true;
    try {
      await channelsApi.cancelAttempt(active.id);
    } catch {
      // 取消失败不阻断关闭弹窗，尝试本身会按服务端 TTL 自动过期。
    } finally {
      if (!signal.aborted) busy.value = false;
    }
    if (signal.aborted) return;
  }
  connectModalOpen.value = false;
  connectError.value = '';
  connectErrorCode.value = undefined;
  connectSuccessAccounts.value = [];
  if (attemptId.value || connection.value) {
    await setAttempt(null);
    if (signal.aborted) return;
  }
  connectStep.value = 'choose';
  connectProvider.value = null;
  connectReauthorizeAccountId.value = null;
}

async function perform(
  work: (signal: AbortSignal) => Promise<void>,
  errorCopy: (error: unknown) => string = channelError,
) {
  if (busy.value || !isAdmin.value) return;
  busy.value = true;
  errorText.value = '';
  notice.value = '';
  const { signal } = accountReads;
  try {
    await work(signal);
  } catch (error) {
    if (!signal.aborted) errorText.value = errorCopy(error);
  } finally {
    if (!signal.aborted) busy.value = false;
  }
}

function platformLabel(provider: string | undefined) {
  switch (provider) {
    case 'facebook': {
      return $t('gainosChannels.platform.facebook');
    }
    case 'instagram': {
      return $t('gainosChannels.platform.instagram');
    }
    case 'x': {
      return $t('gainosChannels.platform.x');
    }
    case 'linkedin': {
      return $t('gainosChannels.platform.linkedin');
    }
    case 'tiktok': {
      return $t('gainosChannels.platform.tiktok');
    }
    case 'whatsapp': {
      return $t('gainosChannels.platform.whatsapp');
    }
    default: {
      return $t('gainosChannels.platform.unknown');
    }
  }
}

function accountDisplayName(account: ChannelAccount) {
  if (account.provider === 'whatsapp') {
    return (
      account.displayName
      || account.externalIdentifier
      || $t('gainosChannels.personalWhatsApp.accountFallback')
    );
  }
  return account.displayName || account.externalIdentifier || $t('gainosChannels.targetUnknown');
}

function accountStatusText(account: ChannelAccount) {
  if (account.unbindPending) return $t('gainosChannels.settings.unbindPending');
  if (account.provider === 'whatsapp') {
    switch (account.connectionStatus) {
      case 'pending': {
        return $t('gainosChannels.personalWhatsApp.status.pending');
      }
      case 'connected': {
        return $t('gainosChannels.personalWhatsApp.status.connected');
      }
      case 'disconnected': {
        return $t('gainosChannels.personalWhatsApp.status.disconnected');
      }
      case 'disabled': {
        return $t('gainosChannels.personalWhatsApp.status.disabled');
      }
      default: {
        return $t('gainosChannels.personalWhatsApp.status.actionRequired');
      }
    }
  }
  return $t(`gainosChannels.state.${account.connectionStatus}`);
}

function accountStatusTone(account: ChannelAccount): StatusTone {
  if (account.unbindPending) return 'neutral';
  switch (account.connectionStatus) {
    case 'connected': {
      return account.healthStatus === 'degraded' ? 'warning' : 'success';
    }
    case 'pending': {
      return 'info';
    }
    case 'action_required': {
      return 'warning';
    }
    default: {
      return 'neutral';
    }
  }
}

function isAccountMuted(account: ChannelAccount) {
  return (
    account.unbindPending
    || account.connectionStatus === 'disabled'
    || account.connectionStatus === 'disconnected'
  );
}

function needsSocialReauthorize(account: ChannelAccount) {
  return (
    publishing.value
    && account.provider !== 'whatsapp'
    && !account.profileMissing
    && !account.unbindPending
    && account.connectionStatus !== 'disabled'
    && (account.connectionStatus !== 'connected' || account.healthStatus === 'degraded')
  );
}

function handleConnectPlatform(provider: ChannelProvider) {
  if (!isAdmin.value || !isProviderAvailable(provider) || busy.value) return;
  if (provider === 'whatsapp') {
    connectModalOpen.value = false;
    bindPersonalWhatsApp();
    return;
  }
  void startOAuthRedirect(provider);
}

function startReauthorizeRedirect(accountId: string, provider: ChannelProvider) {
  return startOAuthRedirect(provider, accountId);
}

async function startOAuthRedirect(provider: ChannelProvider, accountId?: string) {
  if (busy.value || !isAdmin.value) return;
  const { signal } = accountReads;
  connectModalOpen.value = true;
  connectProvider.value = provider;
  connectReauthorizeAccountId.value = accountId ?? null;
  connectStep.value = 'redirecting';
  connectError.value = '';
  connectErrorCode.value = undefined;
  connectSuccessAccounts.value = [];
  busy.value = true;
  let navigating = false;
  try {
    let result: ConnectionAttempt;
    if (accountId !== undefined) {
      result = await channelsApi.reauthorize(accountId);
    } else {
      const key = startKeys.get(provider) ?? newAttemptId();
      startKeys.set(provider, key);
      result = await channelsApi.start(provider, key);
      if (!signal.aborted) startKeys.delete(provider);
    }
    if (signal.aborted || !isAdmin.value) return;
    await setAttempt(result);
    if (signal.aborted || !isAdmin.value) return;
    const href = authorizationPath(result);
    if (href) {
      navigating = true;
      window.location.assign(href);
      return;
    }
    await applyAttemptState(result);
  } catch (error) {
    if (signal.aborted) return;
    connectError.value = channelError(error);
    connectErrorCode.value = channelErrorCode(error);
    connectStep.value = 'error';
  } finally {
    if (!signal.aborted && !navigating) busy.value = false;
  }
}

function reconnect(account: ChannelAccount) {
  if (!needsSocialReauthorize(account)) return;
  void startReauthorizeRedirect(account.id, account.provider);
}

function continueAuthorizationRedirect() {
  const href = authLink.value;
  if (!isAdmin.value || !href || busy.value) return;
  connectStep.value = 'redirecting';
  connectError.value = '';
  window.location.assign(href);
}

function retryConnectFlow() {
  if (!isAdmin.value || busy.value || reauthorizeProfileMissing.value) return;
  if (connectReauthorizeAccountId.value && activeConnectProvider.value) {
    void startReauthorizeRedirect(connectReauthorizeAccountId.value, activeConnectProvider.value);
    return;
  }
  const current = connection.value;
  const expiredOrMissing =
    !current
    || current.status === 'expired'
    || current.status === 'failed'
    || connectErrorCode.value === 'CONNECTION_OPTIONS_EXPIRED'
    || connectErrorCode.value === 'NO_DESTINATIONS_AVAILABLE';
  if (!expiredOrMissing && attemptId.value) {
    void loadAttempt(true, true);
    return;
  }
  if (activeConnectProvider.value && activeConnectProvider.value !== 'whatsapp') {
    void startOAuthRedirect(activeConnectProvider.value);
    return;
  }
  void backToChoosePlatform();
}

function candidateDisabled(candidate: { availability: string; id: string }) {
  if (busy.value || candidate.availability !== 'available') return true;
  return multipleTargets.value && picked.value.length >= attemptMaxTargets.value && !picked.value.includes(candidate.id);
}

async function select() {
  const current = connection.value;
  const destinationIds = [...picked.value].sort();
  if (!current?.snapshotVersion || !destinationIds.length || destinationIds.length > attemptMaxTargets.value)
    return;
  if (busy.value || !isAdmin.value) return;
  const { signal } = accountReads;
  busy.value = true;
  connectError.value = '';
  connectErrorCode.value = undefined;
  try {
    const signature = [current.id, current.snapshotVersion, ...destinationIds].join(':');
    if (selection?.signature !== signature) selection = { signature, key: newAttemptId() };
    const bound = await channelsApi.select(current.id, current.snapshotVersion, destinationIds, selection.key);
    if (signal.aborted) return;
    connectProvider.value = current.provider;
    connectSuccessAccounts.value = Array.isArray(bound) ? bound.map((item) => item.account) : [];
    connectStep.value = 'success';
    await setAttempt(null);
    if (!signal.aborted) await refreshAccounts();
  } catch (error) {
    if (signal.aborted) return;
    const code = channelErrorCode(error);
    connectError.value = channelError(error);
    connectErrorCode.value = code;
    if (code === 'CONNECTION_OPTIONS_EXPIRED') {
      connectStep.value = 'error';
    }
  } finally {
    if (!signal.aborted) busy.value = false;
  }
}

function canRestartScan(account: ChannelAccount) {
  return (
    account.connectionStatus === 'action_required'
    || account.connectionStatus === 'disconnected'
    || account.connectionStatus === 'pending'
  );
}

function restartScanLabel(account: ChannelAccount) {
  return account.connectionStatus === 'pending'
    ? $t('gainosChannels.personalWhatsApp.actions.continueScan')
    : $t('gainosChannels.personalWhatsApp.actions.reconnect');
}

function enterBulkMode() {
  if (busy.value || !selectableAccounts.value.length) return;
  bulkMode.value = true;
  bulkSelectedIds.value = [];
}

function exitBulkMode() {
  bulkMode.value = false;
  bulkSelectedIds.value = [];
  bulkAskOpen.value = false;
  unbindKeys.clear();
}

function toggleBulkItem(accountId: string, checked: boolean) {
  if (checked) {
    if (!bulkSelectedIds.value.includes(accountId)) {
      bulkSelectedIds.value = [...bulkSelectedIds.value, accountId];
    }
  } else {
    bulkSelectedIds.value = bulkSelectedIds.value.filter((id) => id !== accountId);
  }
}

function toggleSelectAllFiltered(checked: boolean) {
  const filteredIds = selectableAccounts.value.map((account) => account.id);
  if (checked) {
    const merged = new Set([...bulkSelectedIds.value, ...filteredIds]);
    bulkSelectedIds.value = [...merged];
  } else {
    const filteredSet = new Set(filteredIds);
    bulkSelectedIds.value = bulkSelectedIds.value.filter((id) => !filteredSet.has(id));
  }
}

function confirmBulkUnbind() {
  const targets = [...bulkSelectedAccounts.value];
  if (!targets.length) return;
  void perform(async (signal) => {
    let succeeded = 0;
    const failedIds: string[] = [];
    const failedDetails: string[] = [];

    for (const account of targets) {
      const keySlot = `${account.id}:${account.resourceVersion}`;
      const key = unbindKeys.get(keySlot) ?? newAttemptId();
      unbindKeys.set(keySlot, key);
      try {
        await channelsApi.unbind(account.id, account.resourceVersion, key);
        if (signal.aborted) return;
        unbindKeys.delete(keySlot);
        succeeded += 1;
      } catch (error) {
        if (signal.aborted) return;
        failedIds.push(account.id);
        const reason =
          account.provider === 'whatsapp' ? personalWhatsAppError(error) : channelError(error);
        failedDetails.push(`${accountDisplayName(account)}（${reason}）`);
      }
    }

    bulkAskOpen.value = false;
    await refreshAccounts();
    if (signal.aborted) return;

    if (failedIds.length === 0) {
      exitBulkMode();
      notice.value = $t('gainosChannels.settings.bulkUnboundAll', { count: succeeded });
    } else {
      bulkSelectedIds.value = failedIds;
      errorText.value = $t('gainosChannels.settings.bulkUnboundPartial', {
        succeeded,
        failed: failedIds.length,
        details: failedDetails.join('；'),
      });
    }
  });
}

function stopQrPolling() {
  if (qrTimer !== undefined) {
    window.clearInterval(qrTimer);
    qrTimer = undefined;
  }
}

function stopDevicePolling() {
  if (deviceTimer !== undefined) {
    window.clearInterval(deviceTimer);
    deviceTimer = undefined;
  }
}

function stopCountdown() {
  if (countdownTimer !== undefined) {
    window.clearInterval(countdownTimer);
    countdownTimer = undefined;
  }
}

function stopScanTimers() {
  stopQrPolling();
  stopDevicePolling();
  stopCountdown();
  qrInFlight = false;
  deviceInFlight = false;
}

function mutateScan(session: number, patch: Partial<ScanState>) {
  const current = scan.value;
  if (!current || current.session !== session) return;
  scan.value = { ...current, ...patch };
}

function closeScan() {
  stopScanTimers();
  // 二维码只保留在内存中，关闭面板即丢弃。
  scan.value = null;
}

function startQrPolling(session: number) {
  stopQrPolling();
  qrTimer = window.setInterval(() => {
    void pollQr(session);
  }, 2000);
}

function startDevicePolling(session: number) {
  stopDevicePolling();
  deviceTimer = window.setInterval(() => {
    void pollDevice(session);
  }, 2000);
}

function startCountdown(session: number) {
  stopCountdown();
  now.value = Date.now();
  countdownTimer = window.setInterval(() => {
    now.value = Date.now();
    const current = scan.value;
    if (!current || current.session !== session) return;
    if (current.phase !== 'awaiting' && current.phase !== 'waiting') return;
    if (!current.expiresAt || qrRemaining.value === null || qrRemaining.value > 0) return;
    stopQrPolling();
    stopCountdown();
    mutateScan(session, { phase: 'expired', retryable: true, message: '' });
  }, 1000);
}

async function pollQr(session: number) {
  const current = scan.value;
  if (!activeSession.value || !current || current.session !== session || qrInFlight) return;
  if (current.phase !== 'awaiting' && current.phase !== 'waiting') return;
  qrInFlight = true;
  try {
    const qr = await channelsApi.personalWhatsAppQr(current.accountId);
    const latest = scan.value;
    if (!latest || latest.session !== session) return;
    if (qr.status === 'connected') {
      stopQrPolling();
      stopCountdown();
      mutateScan(session, { phase: 'device', generation: qr.generation });
      await beginDeviceWait(session);
      return;
    }
    if (latest.phase !== 'awaiting' && latest.phase !== 'waiting') return;
    if (!qr.qrDataUrl) {
      mutateScan(session, { message: $t('gainosChannels.errors.qrNotAvailable') });
      return;
    }
    mutateScan(session, {
      phase: 'awaiting',
      generation: qr.generation,
      qrDataUrl: qr.qrDataUrl,
      expiresAt: qr.expiresAt,
      message: '',
      retryable: false,
    });
  } catch (error) {
    if (scan.value?.session !== session) return;
    const code = channelErrorCode(error);
    if (code === 'QR_NOT_AVAILABLE') {
      const latest = scan.value;
      if (!latest || latest.session !== session) return;
      const expires = latest.expiresAt ? Date.parse(latest.expiresAt) : Number.NaN;
      const expired = Number.isFinite(expires) && expires <= Date.now();
      if (latest.qrDataUrl || expired) {
        stopQrPolling();
        stopCountdown();
        mutateScan(session, { phase: 'expired', retryable: true, message: '' });
      } else {
        mutateScan(session, { message: personalWhatsAppError(error) });
      }
      return;
    }
    stopScanTimers();
    mutateScan(session, {
      phase: 'error',
      retryable: false,
      message: personalWhatsAppError(error),
    });
    if (code === 'ACCOUNT_OCCUPIED') {
      errorText.value = personalWhatsAppError(error);
      await refreshAccounts();
      await refreshCapabilities(true);
    }
  } finally {
    qrInFlight = false;
  }
}

async function pollDevice(session: number) {
  const current = scan.value;
  if (!activeSession.value || !current || current.session !== session || deviceInFlight) return;
  if (current.phase !== 'device') return;
  deviceInFlight = true;
  try {
    const device = await channelsApi.personalWhatsAppDevice(current.accountId);
    if (scan.value?.session !== session) return;
    if (device.status === 'connected') {
      stopScanTimers();
      mutateScan(session, { phase: 'connected', device, generation: device.generation, message: '' });
      notice.value = $t('gainosChannels.personalWhatsApp.connectedNotice');
      await Promise.all([refreshAccounts(), refreshCapabilities(true)]);
      return;
    }
    if (device.status === 'pending' || device.status === 'awaiting_qr') {
      mutateScan(session, { device });
      return;
    }
    stopDevicePolling();
    mutateScan(session, {
      phase: 'error',
      device,
      retryable: false,
      message: $t(
        device.status === 'disconnected'
          ? 'gainosChannels.personalWhatsApp.scan.deviceDisconnected'
          : 'gainosChannels.personalWhatsApp.scan.deviceError',
      ),
    });
    await refreshAccounts();
  } catch (error) {
    if (scan.value?.session !== session) return;
    const code = channelErrorCode(error);
    stopDevicePolling();
    mutateScan(
      session,
      code === 'QR_NOT_AVAILABLE'
        ? { phase: 'expired', retryable: true, message: personalWhatsAppError(error) }
        : { phase: 'error', retryable: false, message: personalWhatsAppError(error) },
    );
    if (code === 'ACCOUNT_OCCUPIED') {
      errorText.value = personalWhatsAppError(error);
      await refreshAccounts();
      await refreshCapabilities(true);
    }
  } finally {
    deviceInFlight = false;
  }
}

async function beginDeviceWait(session: number) {
  await pollDevice(session);
  const latest = scan.value;
  if (!latest || latest.session !== session) return;
  if (latest.phase === 'device') startDevicePolling(session);
}

async function applyLaunch(session: number, launch: PersonalWhatsAppSession) {
  if (launch.status === 'connected') {
    mutateScan(session, {
      phase: 'device',
      generation: launch.generation,
      expiresAt: launch.expiresAt ?? '',
    });
    await beginDeviceWait(session);
    return;
  }
  if (launch.status !== 'awaiting_qr') {
    mutateScan(session, {
      phase: 'error',
      retryable: true,
      message: $t('gainosChannels.personalWhatsApp.scan.deviceError'),
    });
    await refreshAccounts();
    return;
  }
  mutateScan(session, {
    phase: 'waiting',
    generation: launch.generation,
    expiresAt: launch.expiresAt ?? '',
  });
  await pollQr(session);
  const latest = scan.value;
  if (!latest || latest.session !== session) return;
  if (latest.phase === 'waiting' || latest.phase === 'awaiting') {
    startQrPolling(session);
    startCountdown(session);
  }
}

async function openSession(accountId: string, accountName: string, mode: ScanMode, rescan: boolean) {
  stopScanTimers();
  const session = ++scanSequence;
  scan.value = {
    session,
    accountId,
    accountName,
    mode,
    phase: 'starting',
    generation: 0,
    qrDataUrl: '',
    expiresAt: '',
    message: '',
    retryable: false,
    device: null,
  };
  try {
    const launch = rescan
      ? await channelsApi.rescanPersonalWhatsApp(accountId)
      : await channelsApi.startPersonalWhatsAppQr(accountId);
    if (scan.value?.session !== session) return;
    await applyLaunch(session, launch);
  } catch (error) {
    if (scan.value?.session !== session) return;
    const code = channelErrorCode(error);
    mutateScan(session, {
      phase: 'error',
      retryable: code === 'QR_NOT_AVAILABLE',
      message: personalWhatsAppError(error),
    });
    if (code === 'ACCOUNT_OCCUPIED') {
      errorText.value = personalWhatsAppError(error);
      await refreshAccounts();
      await refreshCapabilities(true);
    }
  }
}

function bindPersonalWhatsApp() {
  if (!personalWhatsApp.value.enabled) return;
  void perform(async (signal) => {
    const created = await channelsApi.createPersonalWhatsAppAccount();
    if (signal.aborted) return;
    const accountId = created.accountId || created.id;
    if (!accountId) {
      errorText.value = $t('gainosChannels.errors.retry');
      return;
    }
    await refreshAccounts();
    if (signal.aborted) return;
    const account = accounts.value.find((item) => item.id === accountId);
    await openSession(
      accountId,
      account ? accountDisplayName(account) : $t('gainosChannels.personalWhatsApp.accountFallback'),
      'bind',
      false,
    );
  }, personalWhatsAppError);
}

function reconnectPersonalWhatsApp(account: ChannelAccount) {
  void perform(
    () => openSession(account.id, accountDisplayName(account), 'reconnect', false),
    personalWhatsAppError,
  );
}

function retryScan() {
  const current = scan.value;
  if (!current || busy.value) return;
  void perform(
    () => openSession(current.accountId, current.accountName, current.mode, false),
    personalWhatsAppError,
  );
}

function confirmAction() {
  const prompt = ask.value;
  if (!prompt) return;
  void perform(
    async (signal) => {
      const keySlot = `${prompt.account.id}:${prompt.account.resourceVersion}`;
      const key = unbindKeys.get(keySlot) ?? newAttemptId();
      unbindKeys.set(keySlot, key);
      const response = await channelsApi.unbind(
        prompt.account.id,
        prompt.account.resourceVersion,
        key,
      );
      if (signal.aborted) return;
      unbindKeys.delete(keySlot);
      notice.value = response.unbindPending
        ? $t('gainosChannels.settings.unbindPending')
        : $t(
            prompt.account.provider === 'whatsapp'
              ? 'gainosChannels.personalWhatsApp.unbound'
              : 'gainosChannels.settings.unbound',
          );
      ask.value = null;
      await refreshAccounts();
    },
    prompt.account.provider === 'whatsapp' ? personalWhatsAppError : channelError,
  );
}

async function refresh() {
  const { signal } = accountReads;
  if (signal.aborted || !isAdmin.value) return;
  await Promise.all([refreshCapabilities(true), refreshAccounts()]);
  if (signal.aborted) return;
  if (attemptId.value && !busy.value && connectStep.value !== 'redirecting' && connectStep.value !== 'success') {
    await loadAttempt(false, true);
  }
}

function refreshManually() {
  if (loading.value || checking.value || !isAdmin.value) return;
  errorText.value = '';
  if (publishing.value && accounts.value.some(canCheckConnection) && !attemptId.value && !connectModalOpen.value) {
    void refreshCapabilities(true);
    void syncAccounts();
  } else {
    checkOnEntry = true;
    void refresh();
  }
}

// 进入页面或切回前台后只核实一次。回跳时先完成授权流程，不与授权发现并发。
watch([accounts, capabilities, attemptId, connectModalOpen, checking], () => {
  if (!checkOnEntry || checking.value || !initialLoaded.value || loading.value || !capabilities.value
    || attemptId.value || connectModalOpen.value || !isAdmin.value) return;
  void syncAccounts();
});

useChannelRefresh(refresh, (event) => {
  const known = accounts.value.find(({ id }) => id === event.resourceId);
  if (event.resourceType === 'channel_account' && (!known || event.version > known.resourceVersion)) {
    void refreshAccounts();
  }
});

watch(accounts, (next) => {
  // 筛选中的平台若已无账号，自动回到全部频道视图
  if (
    selectedPlatform.value !== 'all'
    && !next.some((account) => account.provider === selectedPlatform.value)
  ) {
    selectedPlatform.value = 'all';
  }
  // 同步清理已不存在或进入解绑中状态的勾选 ID
  if (bulkSelectedIds.value.length) {
    const validIds = new Set(next.filter((account) => !account.unbindPending).map((account) => account.id));
    bulkSelectedIds.value = bulkSelectedIds.value.filter((id) => validIds.has(id));
  }
  if (!next.length && bulkMode.value) {
    exitBulkMode();
  }
});

watch(attemptMaxTargets, (max) => {
  if (picked.value.length > max) picked.value = picked.value.slice(0, max);
});

watch(attemptId, (id) => {
  if (!id) {
    connection.value = null;
    return;
  }
  if (connectStep.value === 'redirecting') return;
  if (connection.value?.id !== id) void loadAttempt(false, true);
});

async function loadWorkspace() {
  if (!activeSession.value) return;
  const { signal } = accountReads;
  await ensureLoaded();
  if (!signal.aborted) await refresh();
}

// End all continuations of the old request scope, including a pending router.replace,
// without cancelling the server attempt or losing the user's selections and retry keys.
watch(() => publishQueue.sessionChecking, (paused) => {
  if (paused) {
    accountReads.abort();
    attemptRequest += 1;
    loading.value = false;
    checking.value = null;
    busy.value = false;
    if (connectStep.value === 'redirecting') {
      connectStep.value = authLink.value ? 'incomplete' : 'error';
    }
  } else if (activeSession.value) {
    accountReads = new AbortController();
    void loadWorkspace();
  }
}, { flush: 'sync' });

watch(identity, async (next, previous) => {
  accountReads.abort();
  accountReads = new AbortController();
  const { signal } = accountReads;
  checkOnEntry = true;
  checking.value = null;
  unverified.value = new Map();
  unverifiedAfterRead = null;
  accounts.value = [];
  initialLoaded.value = false;
  loading.value = false;
  notice.value = '';
  errorText.value = '';
  ask.value = null;
  exitBulkMode();
  closeScan();
  attemptRequest += 1;
  startKeys.clear();
  busy.value = false;
  connectModalOpen.value = false;
  connectStep.value = 'choose';
  connectProvider.value = null;
  connectReauthorizeAccountId.value = null;
  connectSuccessAccounts.value = [];
  connectError.value = '';
  connectErrorCode.value = undefined;
  picked.value = [];
  selection = undefined;
  if (previous && (connection.value || attemptId.value)) await setAttempt(null);
  if (next && !signal.aborted) await loadWorkspace();
}, { flush: 'sync' });

onMounted(() => {
  // 事件总线随后会触发已有的列表刷新，避免再发一次请求。
  stopVisibilityReturn = channelEventBus.onVisibilityReturn(() => { checkOnEntry = true; });
  void loadWorkspace();
});

onUnmounted(() => {
  stopVisibilityReturn?.();
  accountReads.abort();
  attemptRequest += 1;
  stopScanTimers();
});
</script>

<template>
  <SettingsShell :title="$t('gainosChannels.settings.title')">
    <Alert v-if="publishQueue.sessionInvalidated" :message="$t('gainosChannels.errors.sessionChanged')" type="warning" show-icon />
    <Alert v-else-if="publishQueue.sessionChecking" :message="$t('gainosChannels.errors.sessionChecking')" type="info" show-icon />
    <template v-else-if="!loaded || (!initialLoaded && loading && isAdmin)">
      <div class="scm-surface rounded-[10px] border p-5" role="status" :aria-label="$t('gainosChannels.loading')">
        <Skeleton active :paragraph="{ rows: 4 }" />
      </div>
    </template>

    <Alert
      v-else-if="!isAdmin"
      :message="$t('gainosChannels.settings.adminRequired')"
      type="warning"
      show-icon
    />

    <template v-else>
      <Alert v-if="errorText" :message="errorText" type="error" show-icon closable @close="errorText = ''" />
      <Alert v-if="notice" :message="notice" type="success" show-icon closable @close="notice = ''" />
      <Alert
        v-if="capabilities && !publishing && !personalWhatsApp.enabled"
        :message="$t('gainosChannels.publishing.unavailable')"
        type="info"
        show-icon
      />

      <!-- 状态 1：尚未绑定任何渠道 → 页内直接展示「连接新频道」平台卡片网格 -->
      <section
        v-if="!accounts.length"
        class="scm-surface @container grid min-w-0 gap-4 rounded-[10px] border p-5"
        data-gs="channel-connect-empty"
      >
        <header class="flex flex-wrap items-start justify-between gap-3">
          <div class="min-w-0">
            <h2 class="m-0 text-[16px] font-semibold leading-6 text-[var(--gs-fg)]">
              {{ $t('gainosChannels.settings.connectNewChannel') }}
            </h2>
            <p class="mt-1 mb-0 text-[13px] leading-5 text-[var(--gs-fg-2)]">
              {{ $t('gainosChannels.settings.connectSubtitle') }}
            </p>
          </div>
          <Button size="small" :loading="loading || !!checking" @click="refreshManually">
            <template #icon>
              <IconifyIcon icon="lucide:refresh-cw" class="size-3.5" aria-hidden="true" />
            </template>
            {{ $t('gainosChannels.refresh') }}
          </Button>
        </header>

        <ChannelConnectGrid
          :platforms="connectablePlatforms"
          :busy="busy"
          @select="handleConnectPlatform"
        />
      </section>

      <!-- 状态 2：已有绑定渠道 → 页内展示「频道管理」双栏视图 -->
      <div
        v-else
        class="@container grid min-w-0 gap-4"
        data-gs="channel-manager"
      >
        <div class="grid min-w-0 grid-cols-1 items-start gap-4 @min-[760px]:grid-cols-[224px_minmax(0,1fr)]">
          <!-- 左栏：全部频道 + 已绑定平台筛选 + 可连接平台快捷授权 + 底部连接新频道 -->
          <aside
            class="scm-surface flex min-w-0 flex-col overflow-hidden rounded-[10px] border"
            data-gs="channel-manager-sidebar"
          >
            <div class="grid gap-1 p-2.5">
              <button
                type="button"
                class="scm-rail-item flex h-10 w-full cursor-pointer items-center gap-2.5 rounded-[8px] px-2.5 text-[13.5px] transition-colors duration-150"
                :class="selectedPlatform === 'all' ? 'scm-rail-item--active' : ''"
                :aria-pressed="selectedPlatform === 'all'"
                data-gs="channel-filter-all"
                @click="selectedPlatform = 'all'"
              >
                <span class="scm-rail-icon flex size-6 shrink-0 items-center justify-center rounded-[6px]">
                  <IconifyIcon icon="lucide:layers" class="size-3.5" aria-hidden="true" />
                </span>
                <span class="min-w-0 flex-1 truncate text-left font-medium">
                  {{ $t('gainosChannels.settings.allChannels') }}
                </span>
                <span class="scm-rail-count rounded-full px-2 py-0.5 text-[12px] font-medium tabular-nums">
                  {{ accounts.length }}
                </span>
              </button>

              <div v-if="boundPlatforms.length" class="scm-divider my-1 border-t" />

              <button
                v-for="item in boundPlatforms"
                :key="item.provider"
                type="button"
                class="scm-rail-item flex h-10 w-full cursor-pointer items-center gap-2.5 rounded-[8px] px-2.5 text-[13.5px] transition-colors duration-150"
                :class="selectedPlatform === item.provider ? 'scm-rail-item--active' : ''"
                :aria-pressed="selectedPlatform === item.provider"
                :data-gs="`channel-filter-${item.provider}`"
                @click="selectedPlatform = item.provider"
              >
                <ChannelPlatformIcon :provider="item.provider" size="sm" />
                <span class="min-w-0 flex-1 truncate text-left font-medium">{{ item.label }}</span>
                <span class="scm-rail-count rounded-full px-2 py-0.5 text-[12px] font-medium tabular-nums">
                  {{ item.boundCount }}
                </span>
              </button>
            </div>

            <div class="scm-divider border-t p-2.5">
              <Button
                type="primary"
                block
                :disabled="!hasAnyConnectablePlatform || busy"
                data-gs="channel-sidebar-connect-btn"
                @click="openConnectModal"
              >
                <template #icon>
                  <IconifyIcon icon="lucide:plus" class="size-3.5" aria-hidden="true" />
                </template>
                {{ $t('gainosChannels.settings.connectNewChannel') }}
              </Button>
            </div>
          </aside>

          <!-- 右栏：频道列表与操作栏（不含分组管理与刷新粉丝数） -->
          <section
            class="scm-surface min-w-0 overflow-hidden rounded-[10px] border"
            data-gs="channel-manager-panel"
          >
            <header class="scm-divider flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3.5 @min-[640px]:px-5">
              <template v-if="!bulkMode">
                <div class="flex min-w-0 items-center gap-2.5">
                  <ChannelPlatformIcon
                    v-if="selectedPlatform !== 'all'"
                    :provider="selectedPlatform"
                    size="sm"
                  />
                  <h2 class="m-0 truncate text-[16px] font-semibold leading-6 text-[var(--gs-fg)]">
                    {{ currentHeading }}
                  </h2>
                  <span class="text-[13px] font-normal tabular-nums text-[var(--gs-fg-2)]">
                    {{ $t('gainosChannels.settings.channelCount', { count: filteredAccounts.length }) }}
                  </span>
                </div>

                <div class="flex flex-wrap items-center gap-2">
                  <Button size="middle" :loading="loading || !!checking" @click="refreshManually">
                    <template #icon>
                      <IconifyIcon icon="lucide:refresh-cw" class="size-3.5" aria-hidden="true" />
                    </template>
                    {{ $t('gainosChannels.refresh') }}
                  </Button>
                  <Button
                    danger
                    :disabled="!selectableAccounts.length || busy"
                    data-gs="channel-bulk-toggle"
                    @click="enterBulkMode"
                  >
                    <template #icon>
                      <IconifyIcon icon="lucide:trash-2" class="size-3.5" aria-hidden="true" />
                    </template>
                    {{ $t('gainosChannels.settings.bulkDelete') }}
                  </Button>
                </div>
              </template>

              <template v-else>
                <div class="flex flex-wrap items-center gap-3">
                  <Checkbox
                    :checked="allFilteredSelected"
                    :indeterminate="someFilteredSelected"
                    :disabled="!selectableAccounts.length || busy"
                    @change="(event) => toggleSelectAllFiltered(Boolean(event.target.checked))"
                  >
                    {{ $t('gainosChannels.settings.bulkSelectAll') }}
                  </Checkbox>
                  <span class="text-[13px] font-medium tabular-nums text-[var(--gs-fg-2)]">
                    {{ $t('gainosChannels.settings.bulkSelectedCount', { count: bulkSelectedAccounts.length }) }}
                  </span>
                </div>

                <div class="flex flex-wrap items-center gap-2">
                  <Button
                    type="primary"
                    danger
                    :disabled="!bulkSelectedAccounts.length || busy"
                    data-gs="channel-bulk-confirm-trigger"
                    @click="bulkAskOpen = true"
                  >
                    {{ $t('gainosChannels.settings.bulkUnbind', { count: bulkSelectedAccounts.length }) }}
                  </Button>
                  <Button :disabled="busy" @click="exitBulkMode">
                    {{ $t('gainosChannels.cancel') }}
                  </Button>
                </div>
              </template>
            </header>

            <div
              v-if="showSyncWarning || showInstagramReconnectHint || showWhatsAppRiskNotice"
              class="scm-divider grid gap-2.5 border-b px-4 py-3 @min-[640px]:px-5"
            >
              <Alert
                v-if="showSyncWarning"
                :message="$t('gainosChannels.settings.syncRetryHint')"
                type="warning"
                show-icon
              >
                <template #action>
                  <Button size="small" :loading="loading" @click="refreshManually">
                    {{ $t('gainosChannels.settings.retryConnect') }}
                  </Button>
                </template>
              </Alert>
              <Alert
                v-if="showInstagramReconnectHint"
                :message="$t('gainosChannels.settings.instagramReconnectHint')"
                type="warning"
                show-icon
              />
              <Alert
                v-if="showWhatsAppRiskNotice"
                :message="$t('gainosChannels.personalWhatsApp.risk')"
                type="warning"
                show-icon
              />
            </div>

            <ul class="m-0 grid list-none p-0" data-gs="channel-account-list">
              <li
                v-for="(account, index) in filteredAccounts"
                :key="account.id"
                class="scm-row flex min-w-0 flex-wrap items-center justify-between gap-3 px-4 py-3.5 transition-colors duration-150 @min-[640px]:px-5"
                :class="[
                  index > 0 && 'scm-divider border-t',
                  isAccountMuted(account) && 'scm-row--muted',
                ]"
                data-gs="channel-account-row"
              >
                <div class="flex min-w-0 flex-1 items-center gap-3">
                  <Checkbox
                    v-if="bulkMode"
                    :checked="bulkSelectedIds.includes(account.id)"
                    :disabled="account.unbindPending || busy"
                    :aria-label="accountDisplayName(account)"
                    @change="(event) => toggleBulkItem(account.id, Boolean(event.target.checked))"
                  />

                  <ChannelPlatformIcon
                    :provider="account.provider"
                    :muted="isAccountMuted(account)"
                    size="md"
                  />

                  <div class="min-w-0 flex-1">
                    <p class="m-0 truncate text-[14px] font-semibold leading-5 text-[var(--gs-fg)]">
                      {{ accountDisplayName(account) }}
                    </p>
                    <div class="mt-1 flex flex-wrap items-center gap-2 text-[12px] text-[var(--gs-fg-2)]">
                      <span>{{ platformLabel(account.provider) }}</span>
                      <GsTag
                        v-if="account.connectionStatus !== 'connected' || (!isChecking(account) && !isUnverified(account))"
                        :tone="accountStatusTone(account)"
                      >
                        {{ accountStatusText(account) }}
                      </GsTag>
                      <GsTag v-if="isChecking(account)" tone="info">
                        {{ $t('gainosChannels.settings.checkingConnection') }}
                      </GsTag>
                      <GsTag v-else-if="isUnverified(account)" tone="warning">
                        {{ $t('gainosChannels.settings.connectionUnverified') }}
                      </GsTag>
                      <span
                        v-if="account.provider === 'whatsapp' && account.externalIdentifier"
                        class="break-all tabular-nums"
                      >
                        {{ account.externalIdentifier }}
                      </span>
                    </div>
                    <p
                      v-if="account.profileMissing && !account.unbindPending"
                      class="mt-1 mb-0 text-[12px] leading-5 text-[var(--gs-fg-2)]"
                    >
                      {{ $t('gainosChannels.settings.profileMissing') }}
                    </p>
                  </div>
                </div>

                <div
                  v-if="!bulkMode && !account.unbindPending"
                  class="flex flex-wrap items-center gap-2"
                >
                  <!-- 社媒发布账号操作：正常在线仅展示解绑；异常/过期/断连按需浮现重新授权 -->
                  <template v-if="account.provider !== 'whatsapp'">
                    <Button
                      v-if="needsSocialReauthorize(account)"
                      size="small"
                      type="primary"
                      ghost
                      :disabled="busy"
                      @click="reconnect(account)"
                    >
                      {{ $t('gainosChannels.settings.reconnect') }}
                    </Button>
                    <Button
                      size="small"
                      type="text"
                      danger
                      :disabled="busy"
                      @click="ask = { action: 'unbind', account }"
                    >
                      {{ $t('gainosChannels.settings.unbind') }}
                    </Button>
                  </template>

                  <!-- 个人 WhatsApp 操作：正常在线仅展示解绑；掉线/待扫码按需浮现重新授权或继续扫码 -->
                  <template v-else>
                    <Button
                      v-if="canRestartScan(account)"
                      size="small"
                      type="primary"
                      ghost
                      :disabled="busy"
                      @click="reconnectPersonalWhatsApp(account)"
                    >
                      {{ restartScanLabel(account) }}
                    </Button>
                    <Button
                      size="small"
                      type="text"
                      danger
                      :disabled="busy"
                      @click="ask = { action: 'unbind', account }"
                    >
                      {{ $t('gainosChannels.personalWhatsApp.actions.unbind') }}
                    </Button>
                  </template>
                </div>

                <span
                  v-else-if="account.unbindPending"
                  class="text-[12px] text-[var(--gs-fg-2)]"
                >
                  {{ $t('gainosChannels.settings.unbindPending') }}
                </span>
              </li>
            </ul>
          </section>
        </div>
      </div>
    </template>

    <!-- 统一连接新频道 / OAuth 授权结果 / 选主页弹窗 -->
    <Modal
      v-if="activeSession"
      :open="connectModalOpen"
      :title="connectModalTitle"
      :footer="null"
      :width="connectModalWidth"
      :closable="!connectModalLocked"
      :mask-closable="!connectModalLocked && connectStep === 'choose'"
      :keyboard="!connectModalLocked"
      :destroy-on-close="true"
      root-class-name="gs-modal"
      @cancel="closeConnectModal(false)"
    >
      <div
        class="@container grid gap-4 pt-1"
        data-gs="channel-connect-modal"
        :data-gs-step="connectStep"
      >
        <!-- 步骤 1：选择要连接的第三方平台 -->
        <template v-if="connectStep === 'choose'">
          <p class="m-0 text-[13px] text-[var(--gs-fg-2)]">
            {{ $t('gainosChannels.settings.connectSubtitle') }}
          </p>
          <ChannelConnectGrid
            :platforms="connectablePlatforms"
            :busy="busy"
            compact
            @select="handleConnectPlatform"
          />
        </template>

        <!-- 步骤 2：正在准备并直接跳转至第三方授权页 -->
        <template v-else-if="connectStep === 'redirecting'">
          <div class="grid justify-items-center gap-3 py-6 text-center" role="status" aria-live="polite">
            <div class="relative flex items-center justify-center">
              <ChannelPlatformIcon v-if="activeConnectProvider" :provider="activeConnectProvider" size="lg" />
              <span class="scm-modal-spinner-badge flex size-6 items-center justify-center rounded-full">
                <IconifyIcon icon="lucide:loader-2" class="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
              </span>
            </div>
            <h3 class="m-0 text-[16px] font-semibold text-[var(--gs-fg)]">
              {{ $t('gainosChannels.settings.redirectingTitle', { provider: attemptPlatform }) }}
            </h3>
            <p class="m-0 max-w-sm text-[13px] leading-5 text-[var(--gs-fg-2)]">
              {{ $t('gainosChannels.settings.redirectingHint', { provider: attemptPlatform }) }}
            </p>
          </div>
        </template>

        <!-- 步骤 3：从授权页回跳后自动核验绑定结果 -->
        <template v-else-if="connectStep === 'checking'">
          <div class="grid justify-items-center gap-3 py-6 text-center" role="status" aria-live="polite">
            <div class="scm-status-icon bg-[var(--gs-accent-soft)] text-[var(--gs-accent-fg)] flex size-12 items-center justify-center rounded-full">
              <IconifyIcon icon="lucide:loader-2" class="size-5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
            </div>
            <h3 class="m-0 text-[16px] font-semibold text-[var(--gs-fg)]">
              {{ $t('gainosChannels.settings.checkingTitle') }}
            </h3>
            <p class="m-0 max-w-sm text-[13px] leading-5 text-[var(--gs-fg-2)]">
              {{
                activeConnectProvider
                  ? $t('gainosChannels.settings.checkingHint', { provider: attemptPlatform })
                  : $t('gainosChannels.settings.checkingGenericHint')
              }}
            </p>
          </div>
        </template>

        <!-- 步骤 4：选择要绑定的主页 -->
        <template v-else-if="connectStep === 'select_pages' && connection">
          <div class="flex items-center gap-2.5">
            <ChannelPlatformIcon :provider="connection.provider" size="sm" />
            <p class="m-0 text-[14px] font-medium text-[var(--gs-fg)]">
              {{
                multipleTargets
                  ? $t('gainosChannels.settings.choosePages', {
                      provider: attemptPlatform,
                      max: attemptMaxTargets,
                    })
                  : $t('gainosChannels.settings.choosePage', { provider: attemptPlatform })
              }}
            </p>
          </div>

          <Alert v-if="connectError" :message="connectError" type="error" show-icon />

          <p v-if="connection.provider === 'linkedin'" class="m-0 text-[13px] leading-5 text-[var(--gs-fg-2)]">
            {{ connection.destinations?.length ? $t('gainosChannels.settings.linkedinPageSelection') : $t('gainosChannels.errors.noDestinations') }}
          </p>
          <fieldset class="m-0 grid max-h-72 min-w-0 gap-2 overflow-y-auto border-0 p-0" data-gs="channel-page-picker">
            <label
              v-for="candidate in connection.destinations"
              :key="candidate.id"
              class="scm-line flex min-w-0 cursor-pointer items-center gap-2.5 rounded-[8px] border px-3 py-2.5 transition-colors duration-150"
              :class="candidateDisabled(candidate) ? 'cursor-not-allowed opacity-60' : ''"
            >
              <input
                v-if="multipleTargets"
                v-model="picked"
                :value="candidate.id"
                type="checkbox"
                :disabled="candidateDisabled(candidate)"
              />
              <input
                v-else
                v-model="pickedSingle"
                :value="candidate.id"
                type="radio"
                name="channel-candidate"
                :disabled="candidateDisabled(candidate)"
              />
              <span class="min-w-0 flex-1 break-words text-[14px] text-[var(--gs-fg)]">
                {{ candidate.displayName }}
              </span>
              <Tag v-if="candidate.availability !== 'available'" class="m-0">
                {{ $t(`gainosChannels.availability.${candidate.availability}`) }}
              </Tag>
            </label>
          </fieldset>

          <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
            <Button size="middle" :disabled="busy" @click="loadAttempt(true, true)">
              <template #icon>
                <IconifyIcon icon="lucide:refresh-cw" class="size-3.5" aria-hidden="true" />
              </template>
              {{ $t('gainosChannels.refresh') }}
            </Button>
            <div class="flex flex-wrap items-center gap-2">
              <Button :disabled="busy" @click="closeConnectModal(true)">
                {{ $t('gainosChannels.cancel') }}
              </Button>
              <Button
                type="primary"
                :disabled="!picked.length || picked.length > attemptMaxTargets"
                :loading="busy"
                data-gs="channel-bind-pages-btn"
                @click="select"
              >
                {{
                  multipleTargets
                    ? $t('gainosChannels.settings.bindPages', { max: picked.length || attemptMaxTargets })
                    : $t('gainosChannels.settings.bind', { provider: attemptPlatform })
                }}
              </Button>
            </div>
          </div>
        </template>

        <!-- 步骤 5：用户提前返回、尚未在第三方页完成授权 -->
        <template v-else-if="connectStep === 'incomplete'">
          <div class="grid justify-items-center gap-3 py-3 text-center" aria-live="polite">
            <ChannelPlatformIcon v-if="activeConnectProvider" :provider="activeConnectProvider" size="lg" />
            <h3 class="m-0 text-[16px] font-semibold text-[var(--gs-fg)]">
              {{ $t('gainosChannels.settings.incompleteTitle', { provider: attemptPlatform }) }}
            </h3>
            <p class="m-0 max-w-sm text-[13px] leading-5 text-[var(--gs-fg-2)]">
              {{ $t('gainosChannels.settings.incompleteHint', { provider: attemptPlatform }) }}
            </p>
          </div>
          <div class="flex flex-wrap justify-end gap-2 pt-1">
            <Button :disabled="busy" @click="closeConnectModal(true)">
              {{ $t('gainosChannels.cancel') }}
            </Button>
            <Button :loading="busy" @click="loadAttempt(true, true)">
              {{ $t('gainosChannels.settings.recheckResult') }}
            </Button>
            <Button
              v-if="authLink"
              type="primary"
              :disabled="busy"
              data-gs="channel-continue-auth-btn"
              @click="continueAuthorizationRedirect"
            >
              <template #icon>
                <IconifyIcon icon="lucide:external-link" class="size-3.5" aria-hidden="true" />
              </template>
              {{ $t('gainosChannels.settings.openAuthorization') }}
            </Button>
          </div>
        </template>

        <!-- 步骤 6：绑定 / 重新授权成功 -->
        <template v-else-if="connectStep === 'success'">
          <div class="grid justify-items-center gap-3 py-3 text-center" aria-live="polite" data-gs="channel-connect-success">
            <div class="scm-status-icon scm-status-icon--success flex size-12 items-center justify-center rounded-full">
              <GsStatusIcon label="pass" tone="success" />
            </div>
            <h3 class="m-0 text-[16px] font-semibold text-[var(--gs-fg)]">
              {{ $t('gainosChannels.settings.connectSuccessTitle') }}
            </h3>
            <p class="m-0 text-[13.5px] text-[var(--gs-fg-2)]">
              {{ $t('gainosChannels.settings.connected', { provider: attemptPlatform }) }}
            </p>
            <ul
              v-if="connectSuccessAccounts.length"
              class="scm-line m-0 grid w-full list-none gap-1.5 rounded-[8px] border p-2.5 text-left"
            >
              <li
                v-for="account in connectSuccessAccounts"
                :key="account.id"
                class="flex items-center gap-2.5 text-[13.5px] text-[var(--gs-fg)]"
              >
                <ChannelPlatformIcon :provider="account.provider" size="sm" />
                <span class="min-w-0 flex-1 truncate font-medium">{{ accountDisplayName(account) }}</span>
                <GsTag tone="success">{{ $t('gainosChannels.state.connected') }}</GsTag>
              </li>
            </ul>
          </div>
          <div class="flex flex-wrap justify-end gap-2 pt-1">
            <Button
              v-if="hasAnyConnectablePlatform"
              @click="backToChoosePlatform"
            >
              {{ $t('gainosChannels.settings.connectAnother') }}
            </Button>
            <Button type="primary" data-gs="channel-connect-done-btn" @click="closeConnectModal(false)">
              {{ $t('gainosChannels.settings.done') }}
            </Button>
          </div>
        </template>

        <!-- 步骤 7：发起 / 回跳核验 / 授权过期失败（提供清晰原因与一键重试） -->
        <template v-else-if="connectStep === 'error'">
          <div class="grid justify-items-center gap-3 py-3 text-center" role="alert" data-gs="channel-connect-error">
            <div class="scm-status-icon scm-status-icon--danger flex size-12 items-center justify-center rounded-full">
              <GsStatusIcon label="fail" tone="danger" />
            </div>
            <h3 class="m-0 text-[16px] font-semibold text-[var(--gs-fg)]">
              {{ $t('gainosChannels.settings.connectFailedTitle') }}
            </h3>
            <p class="m-0 max-w-sm break-words text-[13.5px] leading-5 text-[var(--gs-fg-2)]">
              {{ reauthorizeProfileMissing ? $t('gainosChannels.settings.profileMissing') : connectError || $t('gainosChannels.errors.retry') }}
            </p>
          </div>
          <div class="flex flex-wrap justify-end gap-2 pt-1">
            <Button :disabled="busy" @click="closeConnectModal(false)">
              {{ $t('gainosChannels.personalWhatsApp.scan.close') }}
            </Button>
            <Button
              v-if="hasAnyConnectablePlatform && !connectReauthorizeAccountId"
              :disabled="busy"
              @click="backToChoosePlatform"
            >
              {{ $t('gainosChannels.settings.chooseAnotherPlatform') }}
            </Button>
            <Button
              v-if="!reauthorizeProfileMissing"
              type="primary"
              :loading="busy"
              data-gs="channel-connect-retry-btn"
              @click="retryConnectFlow"
            >
              {{ $t('gainosChannels.settings.retryConnect') }}
            </Button>
          </div>
        </template>
      </div>
    </Modal>

    <!-- 单账号二次确认弹窗 -->
    <Modal
      v-if="activeSession"
      :open="!!ask"
      :title="askTitle"
      :ok-text="$t('gainosChannels.confirm')"
      :cancel-text="$t('gainosChannels.cancel')"
      :ok-type="askDanger ? 'danger' : 'primary'"
      :confirm-loading="busy"
      :closable="!busy"
      :mask-closable="!busy"
      :keyboard="!busy"
      :cancel-button-props="{ disabled: busy }"
      root-class-name="gs-modal"
      @ok="confirmAction"
      @cancel="ask = null"
    >
      <Alert v-if="errorText" class="mb-3" :message="errorText" type="error" show-icon />
      <p v-if="ask" class="m-0 break-words text-[14px] leading-6 text-[var(--gs-fg)]">
        {{ askImpact }}
      </p>
    </Modal>

    <!-- 批量解除绑定二次确认弹窗 -->
    <Modal
      v-if="activeSession"
      :open="bulkAskOpen"
      :title="$t('gainosChannels.settings.bulkConfirmTitle')"
      :ok-text="$t('gainosChannels.confirm')"
      :cancel-text="$t('gainosChannels.cancel')"
      ok-type="danger"
      :confirm-loading="busy"
      :closable="!busy"
      :mask-closable="!busy"
      :keyboard="!busy"
      :cancel-button-props="{ disabled: busy }"
      root-class-name="gs-modal"
      @ok="confirmBulkUnbind"
      @cancel="bulkAskOpen = false"
    >
      <div class="grid gap-3">
        <p class="m-0 text-[14px] leading-6 text-[var(--gs-fg)]">
          {{ $t('gainosChannels.settings.bulkConfirmImpact', { count: bulkSelectedAccounts.length }) }}
        </p>
        <Alert
          v-if="bulkIncludesWhatsApp"
          :message="$t('gainosChannels.settings.bulkConfirmWhatsAppNote')"
          type="warning"
          show-icon
        />
        <ul class="scm-line m-0 grid max-h-48 list-none gap-1.5 overflow-y-auto rounded-[8px] border p-2.5">
          <li
            v-for="account in bulkSelectedAccounts"
            :key="account.id"
            class="flex items-center gap-2 text-[13px] text-[var(--gs-fg)]"
          >
            <ChannelPlatformIcon :provider="account.provider" size="sm" />
            <span class="min-w-0 flex-1 truncate font-medium">{{ accountDisplayName(account) }}</span>
            <span class="shrink-0 text-[12px] text-[var(--gs-fg-2)]">{{ platformLabel(account.provider) }}</span>
          </li>
        </ul>
      </div>
    </Modal>

    <!-- 个人 WhatsApp 扫码绑定弹窗 -->
    <Modal
      v-if="activeSession"
      :open="!!scan"
      :title="scanTitle"
      :footer="null"
      :mask-closable="false"
      root-class-name="gs-modal"
      @cancel="closeScan"
    >
      <div v-if="scan" class="grid gap-3">
        <Alert
          v-if="scan.phase === 'starting' || scan.phase === 'waiting' || scan.phase === 'awaiting'"
          :message="$t('gainosChannels.personalWhatsApp.risk')"
          type="warning"
          show-icon
        />
        <Alert v-if="scan.phase === 'error'" :message="scan.message" type="error" show-icon />
        <p v-else-if="scan.phase === 'expired'" class="m-0 text-[14px] text-[var(--gs-fg)]" role="alert">
          {{ $t('gainosChannels.personalWhatsApp.scan.expired') }}
        </p>
        <template v-if="scan.phase === 'starting' || scan.phase === 'waiting'">
          <p class="m-0 text-[14px] text-[var(--gs-fg-2)]" role="status">
            {{
              $t(
                scan.phase === 'starting'
                  ? 'gainosChannels.personalWhatsApp.scan.starting'
                  : 'gainosChannels.personalWhatsApp.scan.waiting',
              )
            }}
          </p>
          <p v-if="scan.message" class="m-0 text-[13px] text-[var(--gs-fg-2)]">{{ scan.message }}</p>
        </template>
        <template v-else-if="scan.phase === 'awaiting'">
          <p class="m-0 text-[14px] text-[var(--gs-fg-2)]">
            {{ $t('gainosChannels.personalWhatsApp.scan.scanHelp') }}
          </p>
          <div class="flex justify-center">
            <img
              :src="scan.qrDataUrl"
              :alt="$t('gainosChannels.personalWhatsApp.scan.qrAlt')"
              class="size-60 max-w-full rounded-[10px] border border-[var(--gs-border)] bg-white p-2"
            />
          </div>
          <p class="m-0 text-center text-[13px] font-medium tabular-nums text-[var(--gs-fg)]" aria-live="polite">
            {{
              qrRemaining === null
                ? $t('gainosChannels.personalWhatsApp.scan.shortLived')
                : $t('gainosChannels.personalWhatsApp.scan.expiresIn', { seconds: qrRemaining })
            }}
          </p>
          <p v-if="scan.message" class="m-0 text-center text-[13px] text-[var(--gs-fg-2)]">{{ scan.message }}</p>
        </template>
        <template v-else-if="scan.phase === 'device'">
          <p class="m-0 text-[14px] text-[var(--gs-fg-2)]" role="status">
            {{ $t('gainosChannels.personalWhatsApp.scan.devicePending') }}
          </p>
        </template>
        <template v-else-if="scan.phase === 'connected'">
          <h3 class="m-0 text-[16px] font-semibold text-[var(--gs-fg)]">
            {{ $t('gainosChannels.personalWhatsApp.scan.connectedTitle') }}
          </h3>
          <p class="m-0 text-[14px] text-[var(--gs-fg)]">
            {{ $t('gainosChannels.personalWhatsApp.scan.connected') }}
          </p>
          <p v-if="deviceName" class="m-0 text-[13px] text-[var(--gs-fg-2)]">
            {{ $t('gainosChannels.personalWhatsApp.scan.deviceName', { name: deviceName }) }}
          </p>
          <p v-if="devicePhone" class="m-0 text-[13px] text-[var(--gs-fg-2)]">
            {{ $t('gainosChannels.personalWhatsApp.scan.devicePhone', { phone: devicePhone }) }}
          </p>
        </template>
        <div class="flex flex-wrap justify-end gap-2">
          <Button
            v-if="scan.phase === 'expired' || (scan.phase === 'error' && scan.retryable)"
            type="primary"
            :loading="busy"
            :disabled="busy"
            @click="retryScan"
          >
            {{ $t('gainosChannels.personalWhatsApp.scan.refreshQr') }}
          </Button>
          <Button @click="closeScan">
            {{
              $t(
                scan.phase === 'connected'
                  ? 'gainosChannels.personalWhatsApp.scan.done'
                  : 'gainosChannels.personalWhatsApp.scan.close',
              )
            }}
          </Button>
        </div>
      </div>
    </Modal>
  </SettingsShell>
</template>

<style scoped>
.scm-surface {
  border-color: var(--gs-border);
  background: var(--gs-surface);
  color: var(--gs-fg);
  box-shadow: var(--gs-shadow-xs);
}

.scm-divider {
  border-color: var(--gs-divider);
}

.scm-line {
  border-color: var(--gs-border);
}

.scm-line:focus-within {
  border-color: var(--gs-accent);
  box-shadow: var(--gs-shadow-focus);
}

.scm-modal-spinner-badge {
  position: absolute;
  right: -4px;
  bottom: -4px;
  border: 1px solid var(--gs-border);
  background: var(--gs-surface);
  color: var(--gs-accent);
  box-shadow: var(--gs-shadow-xs);
}

.scm-status-icon .gs-status-icon {
  width: 24px;
  height: 24px;
}

.scm-status-icon--success {
  background: var(--gs-success-bg);
}

.scm-status-icon--danger {
  background: var(--gs-danger-bg);
}

.scm-rail-item {
  border: 1px solid transparent;
  background: transparent;
  color: var(--gs-fg-2);
}

.scm-rail-item:hover:not(:disabled) {
  background: var(--gs-surface-2);
  color: var(--gs-fg);
}

.scm-rail-item:focus-visible {
  outline: none;
  box-shadow: var(--gs-shadow-focus);
}

.scm-rail-item--active,
.scm-rail-item--active:hover {
  border-color: var(--gs-accent-soft-border);
  background: var(--gs-accent-soft);
  color: var(--gs-accent-fg);
}

.scm-rail-icon {
  background: var(--gs-surface-2);
  color: var(--gs-fg-2);
}

.scm-rail-item--active .scm-rail-icon {
  background: var(--gs-surface);
  color: var(--gs-accent-fg);
}

.scm-rail-count {
  background: var(--gs-surface-2);
  color: var(--gs-fg-2);
}

.scm-rail-item--active .scm-rail-count {
  background: var(--gs-surface);
  color: var(--gs-accent-fg);
}

.scm-row:hover {
  background: var(--gs-surface-3);
}

.scm-row--muted {
  opacity: 0.72;
}
@media (prefers-reduced-motion: reduce) {
  .animate-spin {
    animation: none;
  }
}
</style>
