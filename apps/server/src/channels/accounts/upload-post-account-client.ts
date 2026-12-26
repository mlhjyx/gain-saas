import { uploadPostConfiguredUrl } from '../upload-post-url.js';

export const CHANNEL_UPLOAD_POST_ACCOUNT_CLIENT = Symbol('CHANNEL_UPLOAD_POST_ACCOUNT_CLIENT');

type UploadPostAccountOptions = Readonly<{
  baseUrl: string;
  apiKey: string;
  returnUrl?: string;
  requestTimeoutMs?: number;
  fetch?: typeof fetch;
}>;

type RequestOptions = Readonly<{
  method: 'GET' | 'POST' | 'DELETE';
  body?: Record<string, unknown>;
  readJson?: boolean;
  /** 需要读取 4xx 错误响应体（如 TikTok settings 的 reconnect 标记）时开启；5xx 一律不读。 */
  readErrorJson?: boolean;
}>;

type ProfileState = 'missing' | 'pending' | 'connected';

export type DestinationCandidateResult =
  | { kind: 'pending' }
  | { kind: 'connected'; destinations: readonly PrivateDestination[] };

export type DirectAccountResult =
  | { kind: 'pending' }
  | { kind: 'connected'; accountRef: string; displayName: string };

type PrivateDestination = Readonly<{ destinationRef: string; displayName: string }>;
type Profile = Readonly<{
  username: string;
  socialAccounts: Record<string, unknown>;
}>;

/** TikTok 发布设置：只暴露供应商可选项与账号级限制，不透传原始响应。 */
export type TikTokPublishSettings = Readonly<{
  privacyLevelOptions: readonly string[];
  maxVideoPostDurationSec: number;
  disableComment: boolean;
  disableDuet: boolean;
  disableStitch: boolean;
  commercialDisclosureOptions: readonly string[] | null;
  isAigcField: boolean;
}>;

const profilesPath = '/api/uploadposts/users';
const tiktokSettingsPath = '/api/uploadposts/tiktok/settings';
const maximumResponseBytes = 64 * 1024;
const defaultTimeoutMs = 20_000;
const stableAccountKeys = ['id', 'user_id', 'open_id', 'username'] as const;
const profileUsernamePattern = /^[a-z0-9][a-z0-9_-]{15,63}$/;
const maximumSettingsOptions = 16;
const maximumVideoPostDurationSec = 86_400;

// 公司页的 URN 与数字形式必须使用同一指纹。任何个人主页别名都不是公司页。
export function linkedinOrganizationId(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  return typeof value === 'string' ? /^(?:urn:li:organization:)?([1-9][0-9]{0,31})$/.exec(value)?.[1] : undefined;
}

export class UploadPostAccountError extends Error {
  readonly code: 'UPSTREAM_UNAVAILABLE' | 'PROFILE_LIMIT_REACHED' | 'TIKTOK_RECONNECT_REQUIRED';

  constructor(code: 'UPSTREAM_UNAVAILABLE' | 'PROFILE_LIMIT_REACHED' | 'TIKTOK_RECONNECT_REQUIRED' = 'UPSTREAM_UNAVAILABLE') {
    super(code);
    this.code = code;
  }
}

export class UploadPostAccountClient {
  private readonly baseUrl: URL;
  private readonly returnUrl?: URL;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly requestTimeoutMs: number;

  constructor(options: UploadPostAccountOptions) {
    this.baseUrl = uploadPostConfiguredUrl(options.baseUrl);
    if (options.returnUrl !== undefined) this.returnUrl = uploadPostConfiguredUrl(options.returnUrl);
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetch ?? fetch;
    this.requestTimeoutMs = options.requestTimeoutMs ?? defaultTimeoutMs;
    if (!this.apiKey || /[\r\n]/.test(this.apiKey)) {
      throw new Error('UPLOAD_POST_ACCOUNT_CREDENTIAL_INVALID');
    }
  }

  async createProfile(username: string, signal?: AbortSignal): Promise<'created' | 'existing'> {
    let status: number | undefined;
    try {
      ({ status } = await this.request(profilesPath, { method: 'POST', body: { username } }, signal));
    } catch (error) {
      if (!(error instanceof UploadPostAccountError)) throw error;
    }
    if (status === 201) return 'created';
    if ((await this.findProfile(username, signal)) !== 'missing') return 'existing';
    if (status === 403) throw new UploadPostAccountError('PROFILE_LIMIT_REACHED');
    throw new UploadPostAccountError();
  }

  async findProfile(username: string, signal?: AbortSignal): Promise<ProfileState> {
    const profile = await this.readProfile(username, signal);
    if (!profile) return 'missing';
    return Object.values(profile.socialAccounts).some((value) => Boolean(value)) ? 'connected' : 'pending';
  }

  async authorizationUrl(
    username: string,
    attemptId: string,
    provider: string,
    signal?: AbortSignal,
  ): Promise<string> {
    if (!this.returnUrl) throw new UploadPostAccountError();
    const redirect = new URL(this.returnUrl);
    redirect.searchParams.set('attemptId', attemptId);
    // generate-jwt 的 preserve_settings 与 redirect_url 互斥。Connect API 将回跳地址绑定到
    // 本次授权，不改共享档案的默认设置。回跳后仍按原会话和档案重新读取可管理的公司页。
    if (provider === 'linkedin') {
      const { status, body } = await this.request('/api/uploadposts/oauth/linkedin/start', {
        method: 'POST', body: { profile: username, redirect_url: redirect.toString() }, readJson: true,
      }, signal);
      if (status !== 200 || body.success !== true || body.platform !== 'linkedin'
        || typeof body.authorize_url !== 'string' || typeof body.state !== 'string' || !body.state.trim()) {
        throw new UploadPostAccountError();
      }
      const url = URL.parse(body.authorize_url);
      if (!url || url.origin !== 'https://www.linkedin.com' || url.pathname !== '/oauth/v2/authorization'
        || url.username || url.password || url.hash || url.searchParams.getAll('state').length !== 1
        || url.searchParams.get('state') !== body.state) {
        throw new UploadPostAccountError();
      }
      return url.toString();
    }
    const { status, body } = await this.request(profilesPath + '/generate-jwt', {
      method: 'POST',
      body: {
        username, redirect_url: redirect.toString(), platforms: [provider], show_calendar: false,
      },
      readJson: true,
    }, signal);
    if (status !== 200 || typeof body.access_url !== 'string') throw new UploadPostAccountError();
    const url = URL.parse(body.access_url);
    if (!url || url.protocol !== 'https:' || url.hostname !== 'app.upload-post.com'
      || !url.pathname.startsWith('/connect') || url.username || url.password || url.port) {
      throw new UploadPostAccountError();
    }
    return url.toString();
  }

  /** 固定页优先于上传目标。仅返回当前档案可管理、且不会被上游改投的公司页。 */
  private async linkedInPages(username: string, signal?: AbortSignal): Promise<DestinationCandidateResult> {
    if (!profileUsernamePattern.test(username)) throw new UploadPostAccountError();
    const profile = await this.readProfile(username, signal);
    const social = profile?.socialAccounts.linkedin;
    if (!isRecord(social) || (social.reauth_required !== undefined && social.reauth_required !== false)) {
      return { kind: 'pending' };
    }
    const query = new URLSearchParams({ profile_username: username });
    const { status, body } = await this.request(profilesPath + '/linkedin-page?' + query, {
      method: 'GET', readJson: true,
    }, signal);
    if (status === 400 || status === 404) return { kind: 'pending' };
    if (status !== 200 || body.success !== true || !Array.isArray(body.pages)) throw new UploadPostAccountError();
    // 只有明确返回 null 才表示未钉选。字段缺失、无效或钉选页不在授权范围均不能放行。
    const pinned = body.selected_page_id === null ? null : linkedinOrganizationId(body.selected_page_id);
    if (pinned === undefined) throw new UploadPostAccountError();
    const seen = new Set<string>();
    const destinations: PrivateDestination[] = [];
    for (const page of body.pages) {
      if (!isRecord(page)) throw new UploadPostAccountError();
      const destinationRef = linkedinOrganizationId(page.id);
      const displayName = accountString(page.name, 120);
      if (!destinationRef || !displayName || seen.has(destinationRef)) throw new UploadPostAccountError();
      seen.add(destinationRef);
      if (!pinned || pinned === destinationRef) destinations.push({ destinationRef, displayName });
    }
    return { kind: 'connected', destinations };
  }

  async isLinkedInPageAvailable(username: string, destinationRef: string, signal?: AbortSignal): Promise<boolean> {
    if (!destinationRef || linkedinOrganizationId(destinationRef) !== destinationRef) return false;
    const result = await this.linkedInPages(username, signal);
    return result.kind === 'connected' && result.destinations.some((item) => item.destinationRef === destinationRef);
  }

  /** Facebook / LinkedIn：授权后列出可选的 Page 候选。 */
  async destinationCandidates(
    username: string,
    provider: string,
    signal?: AbortSignal,
  ): Promise<DestinationCandidateResult> {
    if (provider === 'linkedin') return this.linkedInPages(username, signal);
    if (provider !== 'facebook') throw new UploadPostAccountError();
    const profile = await this.readProfile(username, signal);
    if (!profile || !profile.socialAccounts.facebook) return { kind: 'pending' };
    const query = new URLSearchParams({ profile_username: username });
    const { status, body } = await this.request(profilesPath + '/facebook-page?' + query, {
      method: 'GET', readJson: true,
    }, signal);
    if (status === 404) return { kind: 'pending' };
    if (status !== 200) throw new UploadPostAccountError();

    const candidates = [body.pages, body.facebook_pages, body.data].find(Array.isArray);
    if (!candidates) throw new UploadPostAccountError();
    const destinations: PrivateDestination[] = [];
    const seen = new Set<string>();
    for (const candidate of candidates) {
      if (!isRecord(candidate)) throw new UploadPostAccountError();
      const destinationRef = accountString(candidate.id, 512) ?? accountString(candidate.page_id, 512);
      const displayName = accountString(candidate.name, 120) ?? accountString(candidate.page_name, 120);
      if (!destinationRef || !displayName || seen.has(destinationRef)) throw new UploadPostAccountError();
      seen.add(destinationRef);
      destinations.push({ destinationRef, displayName });
    }
    return { kind: 'connected', destinations };
  }

  /** X / TikTok / Instagram：授权后账号本身就是发布目标，直接返回稳定账号引用与展示名。 */
  async directAccount(
    username: string,
    provider: string,
    signal?: AbortSignal,
  ): Promise<DirectAccountResult> {
    if (provider !== 'x' && provider !== 'tiktok' && provider !== 'instagram') throw new UploadPostAccountError();
    const profile = await this.readProfile(username, signal);
    if (!profile) return { kind: 'pending' };
    const social = profile.socialAccounts[provider];
    if (!social) return { kind: 'pending' };
    // 供应商标记连接已失效（reauth_required）时不得当作绑定成功，保持 pending 由用户重连。
    if (isRecord(social) && social.reauth_required === true) return { kind: 'pending' };
    const accountRef = stableAccountRef(social);
    if (!accountRef) return { kind: 'pending' };
    const displayName = isRecord(social)
      ? (accountString(social.handle, 120) ?? accountString(social.display_name, 120)
        ?? accountString(social.username, 120) ?? accountRef)
      : accountRef;
    return { kind: 'connected', accountRef, displayName };
  }

  /**
   * TikTok 发布设置（只读）：读取当前连接允许的隐私枚举、时长上限与账号级互动开关。
   * 仅返回合同白名单字段；响应体大小、超时、状态码与字段类型全部严格校验，失败不降级为默认值。
   */
  async tiktokSettings(username: string, signal?: AbortSignal): Promise<TikTokPublishSettings> {
    if (typeof username !== 'string' || !profileUsernamePattern.test(username)) throw new UploadPostAccountError();
    const query = new URLSearchParams({ user: username });
    const { status, body } = await this.request(tiktokSettingsPath + '?' + query.toString(), {
      method: 'GET',
      readJson: true,
      readErrorJson: true,
    }, signal);
    if (status !== 200) {
      if (status === 409 || tiktokReconnectRequired(body)) throw new UploadPostAccountError('TIKTOK_RECONNECT_REQUIRED');
      throw new UploadPostAccountError();
    }
    return tiktokPublishSettings(body);
  }

  /**
   * 清除 profile 级 Facebook Page 钉选，使发布请求里的 facebook_page_id 生效。
   * 钉选优先级高于请求参数（供应商文档），多 Page 场景必须在绑定后清除。
   */
  async clearFacebookPage(username: string, signal?: AbortSignal): Promise<void> {
    const { status } = await this.request(profilesPath + '/facebook-page', {
      method: 'DELETE',
      body: { profile_username: username },
      readJson: false,
    }, signal);
    if (status !== 200 && status !== 404) throw new UploadPostAccountError();
  }

  /** 共享档案只解除 LinkedIn；上游已断开的幂等调用也会返回 success=true。 */
  async disconnectLinkedIn(username: string, signal?: AbortSignal): Promise<void> {
    if (!profileUsernamePattern.test(username)) throw new UploadPostAccountError();
    const { status, body } = await this.request(profilesPath + '/social', {
      method: 'DELETE', body: { profile_username: username, social_platform: 'linkedin' }, readJson: true,
    }, signal);
    // 单平台接口的 404 也可能来自路由错误。只在档案读回同样确认不存在时完成解绑。
    if (status === 404 && await this.readProfile(username, signal) === null) return;
    if (status !== 200 || body.success !== true) throw new UploadPostAccountError();
  }

  async deleteProfile(username: string, signal?: AbortSignal): Promise<void> {
    const { status } = await this.request(profilesPath, { method: 'DELETE', body: { username } }, signal);
    if (status !== 200 && status !== 404) throw new UploadPostAccountError();
  }

  private async readProfile(username: string, signal?: AbortSignal): Promise<Profile | null> {
    const { status, body } = await this.request(
      profilesPath + '/' + encodeURIComponent(username),
      { method: 'GET', readJson: true },
      signal,
    );
    if (status === 404) return null;
    const profile = body.profile;
    if (status !== 200 || !isRecord(profile) || profile.username !== username || !isRecord(profile.social_accounts)) {
      throw new UploadPostAccountError();
    }
    return { username, socialAccounts: profile.social_accounts };
  }

  private async request(path: string, options: RequestOptions, signal?: AbortSignal) {
    try {
      const url = new URL(path, this.baseUrl);
      if (url.origin !== this.baseUrl.origin || !url.pathname.startsWith('/api/uploadposts/')) {
        throw new UploadPostAccountError();
      }
      const timeout = AbortSignal.timeout(this.requestTimeoutMs);
      const response = await this.fetchImpl(url, {
        method: options.method,
        headers: {
          Authorization: 'Apikey ' + this.apiKey,
          Accept: 'application/json',
          ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: options.body ? JSON.stringify(options.body) : undefined,
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (response.status === 200 && options.readJson) {
        return { status: response.status, body: await responseJson(response) };
      }
      if (options.readErrorJson && options.readJson && response.status >= 400 && response.status < 500) {
        try {
          return { status: response.status, body: await responseJson(response) };
        } catch {
          // 错误响应非 JSON/超限时不阻断按状态码映射（如 409 表示需要重连）。
          return { status: response.status, body: {} as Record<string, unknown> };
        }
      }
      await response.body?.cancel();
      return { status: response.status, body: {} as Record<string, unknown> };
    } catch {
      throw new UploadPostAccountError();
    }
  }
}

function stableAccountRef(social: unknown): string | undefined {
  if (typeof social === 'string') return accountString(social, 512);
  if (!isRecord(social)) return undefined;
  for (const key of stableAccountKeys) {
    const value = accountString(social[key], 512);
    if (value) return value;
  }
  return undefined;
}

async function responseJson(response: Response): Promise<Record<string, unknown>> {
  if (!response.body) throw new UploadPostAccountError();
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let text = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maximumResponseBytes) throw new UploadPostAccountError();
      text += decoder.decode(chunk.value, { stream: true });
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    throw new UploadPostAccountError();
  } finally {
    reader.releaseLock();
  }
  const decoded: unknown = JSON.parse(text + decoder.decode());
  if (!isRecord(decoded)) throw new UploadPostAccountError();
  return decoded;
}

function accountString(value: unknown, maximum: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.normalize('NFC').trim();
  return normalized && Array.from(normalized).length <= maximum && !/[\u0000-\u001f\u007f]/.test(normalized)
    ? normalized
    : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function tiktokReconnectRequired(body: Record<string, unknown>): boolean {
  return body.error_code === 'tiktok_reconnect_required' || body.reauth_required === true;
}

/**
 * 严格解析 TikTok settings 的 200 响应：
 * - privacy_level_options 只能来自供应商返回的枚举字符串，不经本地白名单过滤；
 * - 隐私/时长/账号级互动开关缺失或类型不符时整体失败，绝不补默认值；
 * - 商业披露选项仅在供应商明确提供时透出，其余一律为 null。
 */
function tiktokPublishSettings(body: Record<string, unknown>): TikTokPublishSettings {
  if (body.success === false) throw new UploadPostAccountError();

  const rawPrivacy = body.privacy_level_options;
  if (!Array.isArray(rawPrivacy) || rawPrivacy.length < 1 || rawPrivacy.length > maximumSettingsOptions) {
    throw new UploadPostAccountError();
  }
  const privacyLevelOptions: string[] = [];
  const seen = new Set<string>();
  for (const candidate of rawPrivacy) {
    if (typeof candidate !== 'string' || !/^[A-Z][A-Z0-9_]{0,47}$/.test(candidate)) {
      throw new UploadPostAccountError();
    }
    if (seen.has(candidate)) throw new UploadPostAccountError();
    seen.add(candidate);
    privacyLevelOptions.push(candidate);
  }

  const duration = body.max_video_post_duration_sec;
  if (typeof duration !== 'number' || !Number.isSafeInteger(duration)
    || duration < 1 || duration > maximumVideoPostDurationSec) {
    throw new UploadPostAccountError();
  }

  const { comment_disabled: disableComment, duet_disabled: disableDuet, stitch_disabled: disableStitch } = body;
  if (typeof disableComment !== 'boolean' || typeof disableDuet !== 'boolean' || typeof disableStitch !== 'boolean') {
    throw new UploadPostAccountError();
  }

  return Object.freeze({
    privacyLevelOptions: Object.freeze(privacyLevelOptions),
    maxVideoPostDurationSec: duration,
    disableComment,
    disableDuet,
    disableStitch,
    commercialDisclosureOptions: commercialDisclosureOptions(body),
    // Upload-Post TikTok 视频合同支持 is_aigc；settings 成功代表该连接可按合同提交视频字段。
    isAigcField: true,
  });
}

function commercialDisclosureOptions(body: Record<string, unknown>): readonly string[] | null {
  const raw = body.commercial_disclosure_options ?? body.commercial_content_disclosure_options;
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw) || raw.length > maximumSettingsOptions) throw new UploadPostAccountError();
  const options: string[] = [];
  const seen = new Set<string>();
  for (const candidate of raw) {
    const value = accountString(candidate, 64);
    if (!value || seen.has(value)) throw new UploadPostAccountError();
    seen.add(value);
    options.push(value);
  }
  return options.length ? Object.freeze(options) : null;
}
