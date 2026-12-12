<script lang="ts" setup>
import type {
  ChannelAccount,
  ChannelProvider,
  ConnectionAttempt,
  PersonalWhatsAppDevice,
  PersonalWhatsAppSession,
} from '#/api/channels';

import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { Alert, Button, Modal, Tag } from 'ant-design-vue';

import {
  authorizationPath,
  channelError,
  channelErrorCode,
  channelsApi,
  personalWhatsAppError,
} from '#/api/channels';
import SettingsShell from '#/components/gainos/settings-shell.vue';
import { useChannelCapabilities } from '#/composables/use-channel-capabilities';
import { useChannelRefresh } from '#/composables/use-channel-refresh';
import { useWorkspaceAccess } from '#/composables/use-workspace-access';
import { $t } from '#/locales';

defineOptions({ name: 'SettingsChannels' });

type ConfirmAction = 'disable' | 'disconnect' | 'logout' | 'rescan' | 'unbind';
type ScanMode = 'bind' | 'reconnect' | 'rescan';
type ScanPhase = 'awaiting' | 'connected' | 'device' | 'error' | 'expired' | 'starting' | 'waiting';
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

const route = useRoute();
const router = useRouter();
const { ensureLoaded, isAdmin, loaded } = useWorkspaceAccess();
const {
  capabilities,
  maxTargetsOf,
  personalWhatsApp,
  providers,
  publishing,
  refresh: refreshCapabilities,
} = useChannelCapabilities();
const accounts = shallowRef<ChannelAccount[]>([]);
const connection = shallowRef<ConnectionAttempt | null>(null);
const picked = ref<string[]>([]);
const notice = ref('');
const errorText = ref('');
const busy = ref(false);
const loading = ref(false);
const ask = shallowRef<{ action: ConfirmAction; account: ChannelAccount } | null>(null);
const scan = shallowRef<ScanState | null>(null);
const now = ref(Date.now());
const validId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const attemptId = computed(() => typeof route.query.attemptId === 'string' && validId.test(route.query.attemptId)
  ? route.query.attemptId.toLowerCase() : null);
const authLink = computed(() => connection.value ? authorizationPath(connection.value) : null);
const attemptPlatform = computed(() => platformLabel(connection.value?.provider));
const attemptMaxTargets = computed(() => maxTargetsOf(connection.value?.provider));
const multipleTargets = computed(() => attemptMaxTargets.value > 1);
const pickedSingle = computed({
  get: () => picked.value[0] ?? '',
  set: (value: string) => {
    picked.value = value ? [value] : [];
  },
});
const publishAccounts = computed(() => accounts.value.filter((account) => account.provider !== 'whatsapp'));
const instagramAccounts = computed(() => accounts.value.filter((account) => account.provider === 'instagram'));
const instagramAvailable = computed(() => providers.value.some(({ provider }) => provider === 'instagram'));
const instagramNeedsReconnect = computed(() => instagramAccounts.value.some((account) =>
  account.connectionStatus === 'action_required' || account.healthStatus === 'degraded'));
const whatsappAccounts = computed(() => accounts.value.filter((account) => account.provider === 'whatsapp'));
const whatsappUnavailable = computed(() => personalWhatsApp.value.state === 'active'
  ? $t('gainosChannels.personalWhatsApp.notEnabled')
  : $t('gainosChannels.personalWhatsApp.unavailable'));
const qrRemaining = computed<null | number>(() => {
  const current = scan.value;
  if (!current?.expiresAt) return null;
  const expires = Date.parse(current.expiresAt);
  return Number.isFinite(expires) ? Math.max(0, Math.ceil((expires - now.value) / 1000)) : null;
});
const deviceName = computed(() => scan.value?.device?.accountProfile?.name
  ?? scan.value?.device?.displayName ?? '');
const devicePhone = computed(() => scan.value?.device?.accountProfile?.phoneLast4
  ?? scan.value?.device?.externalIdentifier ?? '');
const scanTitle = computed(() => {
  const current = scan.value;
  if (!current) return '';
  switch (current.mode) {
    case 'bind':
      return $t('gainosChannels.personalWhatsApp.scan.bindTitle');
    case 'rescan':
      return $t('gainosChannels.personalWhatsApp.scan.rescanTitle');
    default:
      return $t('gainosChannels.personalWhatsApp.scan.reconnectTitle');
  }
});
const askTitle = computed(() => {
  const prompt = ask.value;
  if (!prompt) return '';
  switch (prompt.action) {
    case 'disable':
      return $t('gainosChannels.settings.disable');
    case 'rescan':
      return $t('gainosChannels.personalWhatsApp.actions.rescan');
    case 'logout':
      return $t('gainosChannels.personalWhatsApp.actions.logout');
    case 'disconnect':
      return $t('gainosChannels.personalWhatsApp.actions.disconnect');
    default:
      return ask.value?.account.provider === 'whatsapp'
        ? $t('gainosChannels.personalWhatsApp.actions.unbind')
        : $t('gainosChannels.settings.unbind');
  }
});
const askImpact = computed(() => {
  const prompt = ask.value;
  if (!prompt) return '';
  const account = prompt.account.displayName || prompt.account.externalIdentifier
    || $t('gainosChannels.targetUnknown');
  switch (prompt.action) {
    case 'disable':
      return $t('gainosChannels.settings.disableImpact', {
        account,
        platform: platformLabel(prompt.account.provider),
      });
    case 'rescan':
      return $t('gainosChannels.personalWhatsApp.rescanImpact');
    case 'logout':
      return $t('gainosChannels.personalWhatsApp.logoutImpact');
    case 'disconnect':
      return $t('gainosChannels.personalWhatsApp.disconnectImpact');
    default:
      return prompt.account.provider === 'whatsapp'
        ? $t('gainosChannels.personalWhatsApp.unbindImpact', { account })
        : $t('gainosChannels.settings.unbindImpact', {
          account,
          platform: platformLabel(prompt.account.provider),
        });
  }
});
const askDanger = computed(() => ask.value?.action === 'unbind');
const startKeys = new Map<ChannelProvider, string>();
let selection: { key: string; signature: string } | undefined;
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
  if (!isAdmin.value) return;
  const request = ++accountRequest;
  loading.value = true;
  try {
    const next = await channelsApi.accounts();
    if (request === accountRequest) updateAccountList(next);
  } catch (error) {
    if (request === accountRequest) errorText.value = channelError(error);
  } finally {
    if (request === accountRequest) loading.value = false;
  }
}

async function loadAttempt(force = false) {
  const id = attemptId.value;
  if (!id || !isAdmin.value) return;
  const request = ++attemptRequest;
  try {
    const next = force ? await channelsApi.refreshAttempt(id) : await channelsApi.attempt(id);
    if (request !== attemptRequest || attemptId.value !== id) return;
    if (connection.value?.snapshotVersion !== next.snapshotVersion) picked.value = [];
    connection.value = next;
    if (next.status === 'connected') await refreshAccounts();
  } catch (error) {
    if (request === attemptRequest) errorText.value = channelError(error);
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

async function perform(work: () => Promise<void>, errorCopy: (error: unknown) => string = channelError) {
  if (busy.value || !isAdmin.value) return;
  busy.value = true;
  errorText.value = '';
  notice.value = '';
  try {
    await work();
  } catch (error) {
    errorText.value = errorCopy(error);
  } finally {
    busy.value = false;
  }
}

function platformLabel(provider: string | undefined) {
  switch (provider) {
    case 'facebook':
      return $t('gainosChannels.platform.facebook');
    case 'instagram':
      return $t('gainosChannels.platform.instagram');
    case 'x':
      return $t('gainosChannels.platform.x');
    case 'tiktok':
      return $t('gainosChannels.platform.tiktok');
    case 'whatsapp':
      return $t('gainosChannels.platform.whatsapp');
    default:
      return $t('gainosChannels.platform.unknown');
  }
}

function start(provider: ChannelProvider) {
  void perform(async () => {
    const key = startKeys.get(provider) ?? crypto.randomUUID();
    startKeys.set(provider, key);
    const result = await channelsApi.start(provider, key);
    startKeys.delete(provider);
    await setAttempt(result);
  });
}

function reconnect(account: ChannelAccount) {
  // Instagram 复用通用授权/回读核验流程；Facebook 需重新选择 Page。
  if (account.provider !== 'facebook' && account.provider !== 'instagram') return;
  void perform(async () => setAttempt(await channelsApi.reauthorize(account.id)));
}

function candidateDisabled(candidate: { availability: string; id: string }) {
  if (busy.value) return true;
  if (!multipleTargets.value) return candidate.availability === 'unavailable';
  if (candidate.availability !== 'available') return true;
  return picked.value.length >= attemptMaxTargets.value && !picked.value.includes(candidate.id);
}

function select() {
  const current = connection.value;
  const destinationIds = [...picked.value].sort();
  if (!current?.snapshotVersion || !destinationIds.length || destinationIds.length > attemptMaxTargets.value) return;
  const provider = platformLabel(current.provider);
  void perform(async () => {
    const signature = [current.id, current.snapshotVersion!, ...destinationIds].join(':');
    if (selection?.signature !== signature) selection = { signature, key: crypto.randomUUID() };
    await channelsApi.select(current.id, current.snapshotVersion!, destinationIds, selection.key);
    await setAttempt(null);
    notice.value = $t('gainosChannels.settings.bound', { provider });
    await refreshAccounts();
  });
}

function cancel() {
  const current = connection.value;
  if (!current) return;
  void perform(async () => {
    await channelsApi.cancelAttempt(current.id);
    await setAttempt(null);
  });
}

function whatsappLabel(account: ChannelAccount) {
  return account.displayName || account.externalIdentifier
    || $t('gainosChannels.personalWhatsApp.accountFallback');
}

function whatsappStatus(account: ChannelAccount) {
  if (account.unbindPending) return $t('gainosChannels.settings.unbindPending');
  switch (account.connectionStatus) {
    case 'pending':
      return $t('gainosChannels.personalWhatsApp.status.pending');
    case 'connected':
      return $t('gainosChannels.personalWhatsApp.status.connected');
    case 'disconnected':
      return $t('gainosChannels.personalWhatsApp.status.disconnected');
    case 'disabled':
      return $t('gainosChannels.personalWhatsApp.status.disabled');
    default:
      return $t('gainosChannels.personalWhatsApp.status.actionRequired');
  }
}

function whatsappStatusColor(account: ChannelAccount) {
  if (account.unbindPending) return 'default';
  switch (account.connectionStatus) {
    case 'connected':
      return 'success';
    case 'pending':
      return 'processing';
    case 'action_required':
      return 'warning';
    default:
      return 'default';
  }
}

function canRestartScan(account: ChannelAccount) {
  return account.connectionStatus === 'action_required'
    || account.connectionStatus === 'disconnected'
    || account.connectionStatus === 'pending';
}

function restartScanLabel(account: ChannelAccount) {
  return account.connectionStatus === 'pending'
    ? $t('gainosChannels.personalWhatsApp.actions.continueScan')
    : $t('gainosChannels.personalWhatsApp.actions.reconnect');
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
  if (!current || current.session !== session || qrInFlight) return;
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
        // 二维码可能仍在生成：保留轮询，同时提示可刷新。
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
  if (!current || current.session !== session || deviceInFlight) return;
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
      message: $t(device.status === 'disconnected'
        ? 'gainosChannels.personalWhatsApp.scan.deviceDisconnected'
        : 'gainosChannels.personalWhatsApp.scan.deviceError'),
    });
    await refreshAccounts();
  } catch (error) {
    if (scan.value?.session !== session) return;
    const code = channelErrorCode(error);
    stopDevicePolling();
    mutateScan(session, code === 'QR_NOT_AVAILABLE'
      ? { phase: 'expired', retryable: true, message: personalWhatsAppError(error) }
      : { phase: 'error', retryable: false, message: personalWhatsAppError(error) });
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
    // 桥接返回 error/disconnected 等终态时不进入扫码轮询，直接提示重试。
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
  void perform(async () => {
    const created = await channelsApi.createPersonalWhatsAppAccount();
    // 契约返回 { accountId }；兼容直接返回渠道账号对象（含 id）的后端实现。
    const accountId = created.accountId || created.id;
    if (!accountId) {
      errorText.value = $t('gainosChannels.errors.retry');
      return;
    }
    await refreshAccounts();
    const account = accounts.value.find((item) => item.id === accountId);
    await openSession(
      accountId,
      account ? whatsappLabel(account) : $t('gainosChannels.personalWhatsApp.accountFallback'),
      'bind',
      false,
    );
  }, personalWhatsAppError);
}

function reconnectPersonalWhatsApp(account: ChannelAccount) {
  void perform(
    () => openSession(account.id, whatsappLabel(account), 'reconnect', false),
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
  if (prompt.action === 'rescan') {
    ask.value = null;
    void perform(
      () => openSession(prompt.account.id, whatsappLabel(prompt.account), 'rescan', true),
      personalWhatsAppError,
    );
    return;
  }
  void perform(async () => {
    if (prompt.action === 'disable') {
      await channelsApi.disable(prompt.account.id);
      notice.value = $t('gainosChannels.settings.disabled');
    } else if (prompt.action === 'logout') {
      await channelsApi.logoutPersonalWhatsApp(prompt.account.id);
      notice.value = $t('gainosChannels.personalWhatsApp.loggedOut');
    } else if (prompt.action === 'disconnect') {
      await channelsApi.disconnectPersonalWhatsApp(prompt.account.id);
      notice.value = $t('gainosChannels.personalWhatsApp.disconnectedNotice');
    } else {
      const response = await channelsApi.unbind(prompt.account.id);
      notice.value = prompt.account.provider === 'whatsapp'
        ? $t('gainosChannels.personalWhatsApp.unbound')
        : $t(response.unbindPending
          ? 'gainosChannels.settings.unbindPending'
          : 'gainosChannels.settings.unbound');
    }
    ask.value = null;
    await refreshAccounts();
  }, prompt.account.provider === 'whatsapp' ? personalWhatsAppError : channelError);
}

function accountStatus(account: ChannelAccount) {
  return account.unbindPending ? $t('gainosChannels.settings.unbindPending')
    : $t('gainosChannels.state.' + account.connectionStatus);
}

async function refresh() {
  await Promise.all([refreshCapabilities(true), refreshAccounts()]);
  if (attemptId.value && !busy.value) await loadAttempt();
}

useChannelRefresh(refresh, (event) => {
  const known = accounts.value.find(({ id }) => id === event.resourceId);
  if (event.resourceType === 'channel_account' && (!known || event.version > known.resourceVersion)) {
    void refreshAccounts();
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
  if (connection.value?.id !== id) void loadAttempt();
});

onMounted(async () => {
  await ensureLoaded();
  await refresh();
});

onUnmounted(() => {
  stopScanTimers();
});
</script>

<template>
  <SettingsShell :title="$t('gainosChannels.settings.title')">
    <template v-if="isAdmin && publishing" #actions>
      <Button v-for="capability in providers" :key="capability.provider" type="primary" :loading="busy"
        @click="start(capability.provider)">
        {{ $t('gainosChannels.settings.connect', { provider: platformLabel(capability.provider) }) }}
      </Button>
    </template>
    <template v-if="!loaded">
      <p role="status">{{ $t('gainosChannels.loading') }}</p>
    </template>
    <Alert v-else-if="!isAdmin" :message="$t('gainosChannels.settings.adminRequired')" type="warning" show-icon />
    <template v-else>
      <Alert v-if="errorText" :message="errorText" type="error" show-icon />
      <Alert v-if="notice" :message="notice" type="success" show-icon />
      <Alert v-if="capabilities && !publishing" :message="$t('gainosChannels.publishing.unavailable')" type="info" show-icon />

      <section v-if="connection" class="settings-channel-card grid min-w-0 gap-3 rounded-xl border p-4 sm:p-5" aria-live="polite">
        <h2 class="m-0 text-base font-semibold">{{ $t('gainosChannels.settings.authorization', { provider: attemptPlatform }) }}</h2>
        <template v-if="authLink">
          <p class="m-0 settings-channel-muted">{{ $t('gainosChannels.settings.authorizationHelp', { provider: attemptPlatform }) }}</p>
          <div class="flex flex-wrap gap-2">
            <a class="settings-channel-link" :href="authLink">{{ $t('gainosChannels.settings.openAuthorization') }}</a>
            <Button :loading="busy" @click="perform(() => loadAttempt(true))">{{ $t('gainosChannels.refresh') }}</Button>
            <Button :disabled="busy" @click="cancel">{{ $t('gainosChannels.cancel') }}</Button>
          </div>
        </template>
        <template v-else-if="connection.status === 'destination_selection_required'">
          <fieldset class="m-0 grid min-w-0 gap-2 border-0 p-0">
            <legend class="font-medium">
              {{ multipleTargets
                ? $t('gainosChannels.settings.choosePages', { provider: attemptPlatform, max: attemptMaxTargets })
                : $t('gainosChannels.settings.choosePage', { provider: attemptPlatform }) }}
            </legend>
            <label v-for="candidate in connection.destinations" :key="candidate.id"
              class="settings-channel-line flex min-w-0 items-center gap-2 rounded-lg border p-3">
              <input v-if="multipleTargets" v-model="picked" :value="candidate.id" type="checkbox"
                :disabled="candidateDisabled(candidate)" />
              <input v-else v-model="pickedSingle" :value="candidate.id" type="radio" name="channel-candidate"
                :disabled="candidateDisabled(candidate)" />
              <span class="min-w-0 flex-1 break-words">{{ candidate.displayName }}</span>
              <Tag v-if="candidate.availability !== 'available'" class="m-0">
                {{ $t('gainosChannels.availability.' + candidate.availability) }}
              </Tag>
            </label>
          </fieldset>
          <div class="flex flex-wrap gap-2">
            <Button type="primary" :disabled="!picked.length || picked.length > attemptMaxTargets" :loading="busy" @click="select">
              {{ multipleTargets
                ? $t('gainosChannels.settings.bindPages', { max: attemptMaxTargets })
                : $t('gainosChannels.settings.bind', { provider: attemptPlatform }) }}
            </Button>
            <Button :disabled="busy" @click="perform(() => loadAttempt(true))">{{ $t('gainosChannels.refresh') }}</Button>
            <Button :disabled="busy" @click="cancel">{{ $t('gainosChannels.cancel') }}</Button>
          </div>
        </template>
        <template v-else-if="connection.status === 'connected'">
          <p class="m-0 settings-channel-muted">{{ $t('gainosChannels.settings.connected', { provider: attemptPlatform }) }}</p>
          <div><Button size="small" @click="setAttempt(null)">{{ $t('gainosChannels.dismiss') }}</Button></div>
        </template>
        <template v-else>
          <p class="m-0 settings-channel-muted">{{ $t('gainosChannels.settings.attemptEnded', { provider: attemptPlatform }) }}</p>
          <div><Button size="small" @click="setAttempt(null)">{{ $t('gainosChannels.dismiss') }}</Button></div>
        </template>
      </section>

      <section class="settings-channel-card min-w-0 rounded-xl border p-4 sm:p-5">
        <header class="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 class="m-0 text-base font-semibold">{{ $t('gainosChannels.settings.publishingAccounts') }}</h2>
          <Button size="small" :loading="loading" @click="refresh">{{ $t('gainosChannels.refresh') }}</Button>
        </header>
        <Alert v-if="instagramAvailable && !instagramAccounts.length" class="mb-3"
          :message="$t('gainosChannels.settings.instagramHint')" type="info" show-icon />
        <Alert v-else-if="instagramNeedsReconnect" class="mb-3"
          :message="$t('gainosChannels.settings.instagramReconnectHint')" type="warning" show-icon />
        <p v-if="!publishAccounts.length" class="m-0 settings-channel-muted" role="status">
          {{ $t(loading ? 'gainosChannels.loading' : 'gainosChannels.settings.publishingEmpty') }}
        </p>
        <ul v-else class="m-0 grid list-none p-0">
          <li v-for="account in publishAccounts" :key="account.id" class="settings-channel-line flex min-w-0 flex-wrap items-center justify-between gap-3 border-t py-3">
            <div class="min-w-0">
              <p class="m-0 break-words font-medium">{{ account.displayName }}</p>
              <div class="mt-1 flex items-center gap-2 text-sm settings-channel-muted">
                <span>{{ platformLabel(account.provider) }}</span>
                <Tag class="m-0" :color="account.connectionStatus === 'connected' && !account.unbindPending ? 'success' : 'default'">
                  {{ accountStatus(account) }}
                </Tag>
              </div>
            </div>
            <div v-if="!account.unbindPending" class="flex flex-wrap items-center gap-2">
              <Button v-if="publishing && (account.provider === 'facebook' || account.provider === 'instagram')" size="small" :disabled="busy"
                @click="reconnect(account)">{{ $t('gainosChannels.settings.reconnect') }}</Button>
              <Button v-if="account.connectionStatus !== 'disabled'" size="small" :disabled="busy"
                @click="ask = { action: 'disable', account }">{{ $t('gainosChannels.settings.disable') }}</Button>
              <Button size="small" danger :disabled="busy" @click="ask = { action: 'unbind', account }">{{ $t('gainosChannels.settings.unbind') }}</Button>
            </div>
          </li>
        </ul>
      </section>

      <section class="settings-channel-card grid min-w-0 gap-3 rounded-xl border p-4 sm:p-5">
        <header class="flex flex-wrap items-start justify-between gap-3">
          <div class="min-w-0">
            <h2 class="m-0 text-base font-semibold">{{ $t('gainosChannels.personalWhatsApp.title') }}</h2>
            <p class="mt-1 mb-0 settings-channel-muted text-sm">{{ $t('gainosChannels.personalWhatsApp.description') }}</p>
          </div>
          <Button v-if="personalWhatsApp.enabled" type="primary" :loading="busy" :disabled="busy"
            @click="bindPersonalWhatsApp">
            {{ $t('gainosChannels.personalWhatsApp.bind') }}
          </Button>
        </header>
        <template v-if="capabilities">
          <Alert v-if="!personalWhatsApp.enabled" :message="whatsappUnavailable" type="info" show-icon />
          <template v-else>
            <Alert :message="$t('gainosChannels.personalWhatsApp.risk')" type="warning" show-icon />
            <template v-if="whatsappAccounts.length">
              <h3 class="m-0 text-sm font-medium">{{ $t('gainosChannels.personalWhatsApp.accounts') }}</h3>
              <ul class="m-0 grid list-none gap-2 p-0">
                <li v-for="account in whatsappAccounts" :key="account.id"
                  class="settings-channel-line flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-lg border p-3">
                  <div class="min-w-0">
                    <p class="m-0 break-words font-medium">{{ whatsappLabel(account) }}</p>
                    <div class="mt-1 flex flex-wrap items-center gap-2 text-sm settings-channel-muted">
                      <Tag class="m-0" :color="whatsappStatusColor(account)">{{ whatsappStatus(account) }}</Tag>
                      <span v-if="account.externalIdentifier" class="break-all">{{ account.externalIdentifier }}</span>
                    </div>
                  </div>
                  <div v-if="!account.unbindPending" class="flex flex-wrap items-center gap-2">
                    <template v-if="account.connectionStatus === 'connected'">
                      <Button size="small" :disabled="busy" @click="ask = { action: 'rescan', account }">
                        {{ $t('gainosChannels.personalWhatsApp.actions.rescan') }}
                      </Button>
                      <Button size="small" :disabled="busy" @click="ask = { action: 'logout', account }">
                        {{ $t('gainosChannels.personalWhatsApp.actions.logout') }}
                      </Button>
                      <Button size="small" :disabled="busy" @click="ask = { action: 'disconnect', account }">
                        {{ $t('gainosChannels.personalWhatsApp.actions.disconnect') }}
                      </Button>
                    </template>
                    <Button v-else-if="canRestartScan(account)" size="small" type="primary" :disabled="busy"
                      @click="reconnectPersonalWhatsApp(account)">
                      {{ restartScanLabel(account) }}
                    </Button>
                    <Button size="small" danger :disabled="busy" @click="ask = { action: 'unbind', account }">
                      {{ $t('gainosChannels.personalWhatsApp.actions.unbind') }}
                    </Button>
                  </div>
                  <p v-else class="m-0 text-sm settings-channel-muted">{{ $t('gainosChannels.settings.unbindPending') }}</p>
                </li>
              </ul>
            </template>
            <p v-else class="m-0 settings-channel-muted" role="status">
              {{ $t('gainosChannels.personalWhatsApp.empty') }}
            </p>
          </template>
        </template>
      </section>
    </template>

    <Modal :open="!!ask" :title="askTitle" :ok-text="$t('gainosChannels.confirm')"
      :cancel-text="$t('gainosChannels.cancel')" :ok-type="askDanger ? 'danger' : 'primary'"
      :confirm-loading="busy" :closable="!busy" :mask-closable="!busy" :keyboard="!busy"
      :cancel-button-props="{ disabled: busy }" @ok="confirmAction" @cancel="ask = null">
      <Alert v-if="errorText" class="mb-3" :message="errorText" type="error" show-icon />
      <p v-if="ask" class="m-0 break-words">{{ askImpact }}</p>
    </Modal>

    <Modal :open="!!scan" :title="scanTitle" :footer="null" :mask-closable="false" @cancel="closeScan">
      <div v-if="scan" class="grid gap-3">
        <Alert v-if="scan.phase === 'error'" :message="scan.message" type="error" show-icon />
        <p v-else-if="scan.phase === 'expired'" class="m-0" role="alert">
          {{ $t('gainosChannels.personalWhatsApp.scan.expired') }}
        </p>
        <template v-if="scan.phase === 'starting' || scan.phase === 'waiting'">
          <p class="m-0 settings-channel-muted" role="status">
            {{ $t(scan.phase === 'starting'
              ? 'gainosChannels.personalWhatsApp.scan.starting'
              : 'gainosChannels.personalWhatsApp.scan.waiting') }}
          </p>
          <p v-if="scan.message" class="m-0 text-sm settings-channel-muted">{{ scan.message }}</p>
        </template>
        <template v-else-if="scan.phase === 'awaiting'">
          <p class="m-0 settings-channel-muted">{{ $t('gainosChannels.personalWhatsApp.scan.scanHelp') }}</p>
          <div class="flex justify-center">
            <img :src="scan.qrDataUrl" :alt="$t('gainosChannels.personalWhatsApp.scan.qrAlt')"
              class="size-60 max-w-full rounded-lg border bg-white p-2" />
          </div>
          <p class="m-0 text-center text-sm font-medium" aria-live="polite">
            {{ qrRemaining === null
              ? $t('gainosChannels.personalWhatsApp.scan.shortLived')
              : $t('gainosChannels.personalWhatsApp.scan.expiresIn', { seconds: qrRemaining }) }}
          </p>
          <p v-if="scan.message" class="m-0 text-center text-sm settings-channel-muted">{{ scan.message }}</p>
        </template>
        <template v-else-if="scan.phase === 'device'">
          <p class="m-0 settings-channel-muted" role="status">{{ $t('gainosChannels.personalWhatsApp.scan.devicePending') }}</p>
        </template>
        <template v-else-if="scan.phase === 'connected'">
          <h3 class="m-0 text-base font-semibold">{{ $t('gainosChannels.personalWhatsApp.scan.connectedTitle') }}</h3>
          <p class="m-0">{{ $t('gainosChannels.personalWhatsApp.scan.connected') }}</p>
          <p v-if="deviceName" class="m-0 settings-channel-muted">
            {{ $t('gainosChannels.personalWhatsApp.scan.deviceName', { name: deviceName }) }}
          </p>
          <p v-if="devicePhone" class="m-0 settings-channel-muted">
            {{ $t('gainosChannels.personalWhatsApp.scan.devicePhone', { phone: devicePhone }) }}
          </p>
        </template>
        <div class="flex flex-wrap justify-end gap-2">
          <Button v-if="scan.phase === 'expired' || (scan.phase === 'error' && scan.retryable)"
            type="primary" :loading="busy" :disabled="busy" @click="retryScan">
            {{ $t('gainosChannels.personalWhatsApp.scan.refreshQr') }}
          </Button>
          <Button @click="closeScan">
            {{ $t(scan.phase === 'connected'
              ? 'gainosChannels.personalWhatsApp.scan.done'
              : 'gainosChannels.personalWhatsApp.scan.close') }}
          </Button>
        </div>
      </div>
    </Modal>
  </SettingsShell>
</template>

<style scoped>
.settings-channel-card { border-color: var(--gs-border); background: var(--gs-surface); color: var(--gs-fg); box-shadow: var(--gs-shadow-xs); }
.settings-channel-line { border-color: var(--gs-border); }
.settings-channel-line:focus-within { outline: 2px solid var(--gs-accent); outline-offset: 3px; }
.settings-channel-muted { color: var(--gs-fg-2); }
.settings-channel-link { display: inline-flex; align-items: center; color: var(--gs-accent); text-decoration: underline; text-underline-offset: 2px; }
.settings-channel-link:focus-visible { outline: 2px solid var(--gs-accent); outline-offset: 3px; }
</style>
