<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import { ApiError } from '../../api/desk';
import { canManageResources, useResourceApi, withResourceRequestId } from '../../api/resources';
import {
  channelCategories, channelError, channelModes, channelPath, channelVersion, channelWriteUncertain,
  type Channel, type ChannelDetail, type ChannelMode, type RobotsPolicy,
} from '../../api/resource-channels';

const props = defineProps<{ channel?: ChannelDetail }>();
const emit = defineEmits<{
  cancel: [];
  reload: [];
  saved: [channel: Channel, kind: 'create' | 'configuration' | 'quota'];
}>();
const { request, active } = useResourceApi();
const original = props.channel;
const creating = !original;
const hasManifest = !!(original?.manifestSha256 || original?.manifest || original?.manifestHidden);
const kind = ref<'config' | 'manifest'>(hasManifest ? 'manifest' : 'config');
const configReadable = creating || (!!original.config && !original.configHidden);
const manifestReadable = creating || (!!original.manifest && !original.manifestHidden && !original.configHidden && channelVersion(original.manifestSha256));
const initialConfig = configReadable ? JSON.stringify(original?.config ?? {}, null, 2) : '';
const initialManifest = manifestReadable ? JSON.stringify(original?.manifest ?? {}, null, 2) : '';
const form = reactive({
  name: original?.name ?? '',
  owner: original?.owner ?? '',
  category: original?.category ?? 'directory',
  mode: original?.mode ?? 'import' as ChannelMode,
  license: original?.license ?? '',
  tosUrl: original?.tosUrl ?? '',
  robotsPolicy: original?.robotsPolicy ?? '' as RobotsPolicy | '',
  config: initialConfig,
  manifest: initialManifest,
});
const quota = ref<number | string>(original?.dailyRequests ?? '');
const busy = ref<'configuration' | 'quota' | null>(null);
const failed = ref('');
const needsReload = ref(false);
const cannotWrite = computed(() => !canManageResources.value || busy.value !== null || needsReload.value);
const manifestChanges = computed(() => !creating && manifestReadable && form.manifest.trim() !== initialManifest);
const quotaChanged = computed(() => quota.value !== (original?.dailyRequests ?? ''));
const configurationChanged = computed(() => !!original && (
  form.name.trim() !== original.name || form.owner.trim() !== (original.owner ?? '') || manifestChanges.value ||
  (!hasManifest && (
    form.mode !== original.mode || form.config.trim() !== initialConfig ||
    form.license.trim() !== (original.license ?? '') || form.tosUrl.trim() !== (original.tosUrl ?? '') ||
    form.robotsPolicy !== (original.robotsPolicy ?? '')
  ))
));

function readObject(text: string, label: string): Record<string, unknown> {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`${label}的 JSON 格式有误。`);
  }
  if (typeof data !== 'object' || !data || Array.isArray(data)) throw new Error(`${label}须为一个 JSON 对象。`);
  return data as Record<string, unknown>;
}

function configurationBody(): Record<string, unknown> {
  const name = form.name.trim();
  const owner = form.owner.trim();
  const license = form.license.trim();
  const tosUrl = form.tosUrl.trim();
  if (!name && (!creating || kind.value === 'config')) throw new Error('请输入渠道名称。');
  if (!original && kind.value === 'manifest') {
    return { manifest: readObject(form.manifest, '渠道清单'), ...(name && { name }), ...(owner && { owner }) };
  }
  if (!original) {
    return {
      name, mode: form.mode, category: form.category, config: readObject(form.config, '渠道配置'),
      ...(owner && { owner }), ...(license && { license }), ...(tosUrl && { tosUrl }),
      ...(form.robotsPolicy && { robotsPolicy: form.robotsPolicy }),
    };
  }
  const body: Record<string, unknown> = {};
  if (name !== original.name) body.name = name;
  if (owner !== (original.owner ?? '')) body.owner = owner;
  if (hasManifest && manifestChanges.value) {
    const manifest = readObject(form.manifest, '渠道清单');
    if (JSON.stringify(manifest) !== JSON.stringify(original.manifest)) {
      body.manifest = manifest;
      body.expectedManifestSha256 = original.manifestSha256;
      body.name = name; // 引擎更新清单时会从清单名称派生名称，显式保留当前名称。
    }
  }
  if (!hasManifest) {
    if (configReadable && form.mode !== original.mode) body.mode = form.mode;
    if (configReadable && form.config.trim() !== initialConfig) body.config = readObject(form.config, '渠道配置');
    if (license !== (original.license ?? '')) body.license = license || null;
    if (tosUrl !== (original.tosUrl ?? '')) body.tosUrl = tosUrl || null;
    if (form.robotsPolicy !== (original.robotsPolicy ?? '')) body.robotsPolicy = form.robotsPolicy || null;
  }
  if (Object.keys(body).length === 0) throw new Error('没有需要保存的配置变更。');
  return body;
}

async function save(body: Record<string, unknown>, kind: 'configuration' | 'quota') {
  if (cannotWrite.value || !active()) return;
  busy.value = kind;
  failed.value = '';
  try {
    const channel = await request<Channel>(original ? channelPath(original.id) : '/channels', body, original ? 'PATCH' : 'POST');
    if (active()) emit('saved', channel, original ? kind : 'create');
  } catch (reason) {
    if (!active()) return;
    const uncertain = channelWriteUncertain(reason);
    const conflict = reason instanceof ApiError && reason.status === 409 && (
      kind === 'quota' || ('manifest' in body && /VERSION|CONFLICT|CHANGED/u.test(reason.code ?? ''))
    );
    needsReload.value = uncertain || conflict;
    if (uncertain) {
      failed.value = withResourceRequestId(
        `保存结果待核对。${original ? '请重新读取渠道，核对已保存内容。' : '请返回列表，核对渠道是否已创建。'}`,
        reason,
      );
    } else {
      failed.value = conflict ? '渠道配置可能已更新。请重新读取并核对后再保存。' : channelError(reason);
    }
  } finally {
    busy.value = null;
  }
}

function saveConfiguration() {
  if (cannotWrite.value || quotaChanged.value) return;
  try {
    void save(configurationBody(), 'configuration');
  } catch (reason) {
    failed.value = reason instanceof Error ? reason.message : '请检查渠道配置。';
  }
}

function saveQuota() {
  if (cannotWrite.value || configurationChanged.value || !quotaChanged.value || !original || !channelVersion(original.manifestSha256)) return;
  if (typeof quota.value !== 'number' || !Number.isInteger(quota.value) || quota.value < 1 || quota.value > 100000) {
    failed.value = '每日请求上限须为 1 至 100000 的整数。';
    return;
  }
  void save({ dailyRequests: quota.value, expectedManifestSha256: original.manifestSha256 }, 'quota');
}
</script>

<template>
  <section v-if="canManageResources" class="panel pad stack channel-editor" :aria-busy="!!busy">
    <header>
      <h2>{{ creating ? '新建渠道' : '编辑渠道' }}</h2>
      <p v-if="original">{{ original.name }} · <span class="code">{{ original.id }}</span></p>
    </header>
    <fieldset v-if="creating" class="form-grid" :disabled="cannotWrite">
      <legend>配置方式</legend>
      <label class="inline"><input v-model="kind" type="radio" value="config" />基础配置</label>
      <label class="inline"><input v-model="kind" type="radio" value="manifest" />渠道清单（Manifest）</label>
    </fieldset>
    <form class="stack" @submit.prevent="saveConfiguration">
      <fieldset class="form-grid" :disabled="cannotWrite">
        <label class="field">渠道名称{{ creating && kind === 'manifest' ? '（可选）' : '' }}
          <input v-model="form.name" maxlength="200" :required="!creating || kind === 'config'" data-testid="channel-name" />
        </label>
        <label class="field">负责人<input v-model="form.owner" maxlength="200" /></label>
        <template v-if="kind === 'config'">
          <label class="field">接入方式
            <select v-model="form.mode" :disabled="!configReadable">
              <option v-for="(label, mode) in channelModes" :key="mode" :value="mode">{{ label }}</option>
            </select>
          </label>
          <label v-if="creating" class="field">类别
            <select v-model="form.category">
              <option v-for="(label, category) in channelCategories" :key="category" :value="category">{{ label }}</option>
            </select>
          </label>
          <label class="field">许可<input v-model="form.license" maxlength="200" /></label>
          <label class="field">服务条款地址<input v-model="form.tosUrl" maxlength="2048" /></label>
          <label class="field">网站抓取规则
            <select v-model="form.robotsPolicy">
              <option value="">未登记</option>
              <option value="A">A · 允许抓取</option>
              <option value="B">B · 部分允许</option>
              <option value="C">C · 禁止抓取，渠道不可启用</option>
            </select>
          </label>
          <label v-if="configReadable" class="field full-width">渠道配置（JSON）
            <textarea v-model="form.config" rows="7" spellcheck="false" autocomplete="off" data-testid="channel-config" />
          </label>
          <p v-else class="notice full-width">此渠道配置包含受保护的内容。可编辑上方的登记信息。</p>
        </template>
        <template v-else>
          <label v-if="manifestReadable" class="field full-width">渠道清单（JSON）
            <textarea v-model="form.manifest" rows="9" spellcheck="false" autocomplete="off" data-testid="channel-manifest" />
            <small>请在清单中维护接入及许可信息。凭据请使用密钥引用。达到每日请求上限后不会自动停止抓取。</small>
          </label>
          <p v-else class="notice full-width">此渠道的清单正文不可编辑。可编辑上方的登记信息。</p>
        </template>
      </fieldset>
      <p v-if="manifestChanges && original?.status === 'ENABLED'" class="notice">保存新清单后，渠道会停用。须验证新配置后再启用。</p>
      <p v-if="quotaChanged">每日请求上限有未保存的更改。请先保存或撤销该项修改。</p>
      <div class="actions">
        <button type="button" class="small-button" :disabled="!!busy" data-testid="channel-edit-cancel" @click="emit('cancel')">取消</button>
        <button type="submit" class="primary" :disabled="cannotWrite || quotaChanged" data-testid="channel-save">
          {{ busy === 'configuration' ? '正在保存…' : creating ? '创建渠道' : '保存配置' }}
        </button>
      </div>
    </form>
    <form v-if="hasManifest" class="stack quota" @submit.prevent="saveQuota">
      <div>
        <label class="field">每日请求上限（次）
          <input v-model.number="quota" aria-describedby="channel-quota-note" type="number" min="1" max="100000" step="1" required
            :placeholder="original?.dailyRequests === null ? '未登记' : undefined"
            :disabled="cannotWrite || !channelVersion(original?.manifestSha256)" data-testid="channel-daily-requests" />
        </label>
        <p id="channel-quota-note">数值仅作登记。达到上限后不会自动停止抓取。</p>
        <p v-if="original?.status === 'ENABLED'" class="notice">
          保存新的上限会更新渠道清单并停用当前渠道。{{ original.mode === 'api' ? '重新试跑通过后才可启用。' : '重新完成配置验证后才可启用。' }}
        </p>
        <p v-if="configurationChanged">请先保存或撤销上方的配置修改。</p>
      </div>
      <div class="actions">
        <button v-if="quotaChanged" type="button" class="small-button" :disabled="cannotWrite" @click="quota = original?.dailyRequests ?? ''">撤销上限修改</button>
        <button type="submit" class="primary" :disabled="cannotWrite || configurationChanged || !channelVersion(original?.manifestSha256) || !quotaChanged" data-testid="channel-quota-save">
          {{ busy === 'quota' ? '正在保存…' : '保存每日请求上限' }}
        </button>
      </div>
    </form>
    <p v-if="failed" role="alert" data-testid="channel-save-error">{{ failed }}</p>
    <div v-if="needsReload && original" class="actions">
      <button type="button" class="small-button" data-testid="channel-edit-reload" @click="emit('reload')">重新读取渠道</button>
    </div>
  </section>
</template>

<style scoped>
.channel-editor { overflow-wrap: anywhere; }
.form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; border: 0; margin: 0; min-width: 0; padding: 0; }
.form-grid legend { margin-bottom: 8px; }
.full-width { grid-column: 1 / -1; }
.field select { min-width: 0; max-width: 100%; padding: 8px; border: 1px solid var(--edge); border-radius: 7px; }
.field small { font-weight: 400; }
.quota { border-top: 1px solid var(--edge); padding-top: 16px; }
.quota input { max-width: 12rem; }
.quota p { margin-top: 6px; }
[role='alert'] { color: var(--alert); }
@container (max-width: 540px) { .form-grid { grid-template-columns: minmax(0, 1fr); } }
</style>
