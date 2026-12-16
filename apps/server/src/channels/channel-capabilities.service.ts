import { Inject, Injectable, Logger, Optional, ServiceUnavailableException } from '@nestjs/common';
import type { AppConfig } from '../config/configuration.js';
import { EngineTokenSigner } from '../service/engine-token.signer.js';
import { APP_CONFIG } from '../shared/config.module.js';
import type { TenantRequestContext } from '../tenant/tenant.guard.js';
import { channelDatabaseErrorCode } from './persistence/channel-database.js';
import { ChannelRepository } from './persistence/channel.repository.js';
import {
  publishFormEnabled,
  publishFormsForProvider,
  providerTargetLimit,
  xOfficialLinkVerified,
  type PublishFormCapability,
} from './publishing/publish-batch-policy.js';
import { normalizeWebsiteHost } from './publishing/publish-platform-contracts.js';

type CapabilityForm = PublishFormCapability & { enabled: boolean };

type PlatformLimits = {
  maxImageBytes: number;
  maxImages: number;
  maxTargets: number;
  maxTextCodePoints: number;
  maxVideoBytes: number;
  imageMimeTypes: string[];
  videoMimeTypes: string[];
  minVideoDurationSec: number;
  maxVideoDurationSec: number;
  /** S-126：经渠道验证支持时 X 可携带最多 1 个企业官网链接。 */
  linksSupported: boolean;
  maxOfficialWebsiteLinks: number;
  allowedOfficialWebsiteHosts: string[];
};

type PlatformCapability = {
  provider: string;
  contentTypes: string[];
  limits: PlatformLimits;
  forms: CapabilityForm[];
};

const providers = ['facebook', 'x', 'tiktok', 'instagram'] as const;

function platformCapability(
  provider: string,
  facebookMultiPage: boolean,
  xOfficialWebsiteHosts: readonly string[],
): PlatformCapability | undefined {
  const forms = publishFormsForProvider(provider).map((form) => ({
    ...form,
    enabled: publishFormEnabled(form.form),
  }));
  const enabledForms = forms.filter((form) => form.enabled);
  // Keep the provider visible while no new form is released so administrators
  // can connect an account before its execution form is switched on.
  const photoForms = enabledForms.filter((form) => form.contentType === 'photos');
  const videoForms = enabledForms.filter((form) => form.contentType === 'video');
  const firstVideo = videoForms[0];
  const xLinksEnabled = provider === 'x' && xOfficialLinkVerified();
  return {
    provider,
    contentTypes: [...new Set(enabledForms.map((form) => form.contentType))],
    limits: {
      maxImageBytes: photoForms.reduce((maximum, form) => Math.max(maximum, form.maxMediaBytes), 0),
      maxImages: photoForms.reduce((maximum, form) => Math.max(maximum, form.maxMedia), 0),
      maxTargets: providerTargetLimit(provider, facebookMultiPage),
      maxTextCodePoints: enabledForms.reduce((maximum, form) => Math.max(maximum, form.maxTextCodePoints), 0),
      maxVideoBytes: firstVideo?.maxVideoBytes ?? 0,
      imageMimeTypes: [...new Set(photoForms.flatMap((form) => form.mediaMimeTypes))],
      videoMimeTypes: firstVideo?.mediaMimeTypes ? [...firstVideo.mediaMimeTypes] : [],
      minVideoDurationSec: firstVideo?.minVideoDurationSec ?? 0,
      maxVideoDurationSec: firstVideo?.maxVideoDurationSec ?? 0,
      linksSupported: xLinksEnabled,
      maxOfficialWebsiteLinks: xLinksEnabled ? 1 : 0,
      allowedOfficialWebsiteHosts: xLinksEnabled ? [...xOfficialWebsiteHosts] : [],
    },
    forms,
  };
}

@Injectable()
export class ChannelCapabilitiesService {
  private readonly logger = new Logger(ChannelCapabilitiesService.name);

  constructor(
    private readonly repository: ChannelRepository,
    @Optional() private readonly signer?: EngineTokenSigner,
    @Optional() @Inject(APP_CONFIG) private readonly appConfig?: AppConfig,
  ) {}

  async getCapabilities(context: Pick<TenantRequestContext, 'workspaceId' | 'userId'>) {
    try {
      const [enabledProviders, facebookMultiPage, personalWhatsApp, hasHistory, draftsStatus] = await Promise.all([
        this.repository.enabledProviders(context.workspaceId),
        this.repository.facebookMultiPageEnabled(context.workspaceId),
        this.repository.personalWhatsAppStatus(context.workspaceId),
        this.repository.hasPublishHistory(context.workspaceId),
        this.repository.publishDraftsStatus(context.workspaceId),
      ]);
      const enabled = new Set<string>(enabledProviders);
      const xOfficialWebsiteHosts = enabled.has('x') && xOfficialLinkVerified()
        ? await this.loadWorkspaceOfficialWebsiteHosts(context)
        : [];
      const capabilities = providers
        .filter((provider) => enabled.has(provider))
        .map((provider) => platformCapability(provider, facebookMultiPage, xOfficialWebsiteHosts))
        .filter((capability): capability is PlatformCapability => Boolean(capability));
      return {
        publishing: {
          enabled: capabilities.length > 0,
          draftsAvailable: draftsStatus.ready && (capabilities.length > 0 || draftsStatus.hasDrafts),
          historyAvailable: capabilities.length > 0 || hasHistory,
          providers: capabilities,
        },
        personalWhatsApp: { enabled: personalWhatsApp.enabled, state: personalWhatsApp.state },
      };
    } catch (error) {
      this.logger.warn('渠道能力读取失败 ' + channelDatabaseErrorCode(error));
      throw new ServiceUnavailableException({
        error: { code: 'CHANNEL_STORAGE_UNAVAILABLE', message: '渠道存储暂不可用' },
      });
    }
  }

  private async loadWorkspaceOfficialWebsiteHosts(
    context: Pick<TenantRequestContext, 'workspaceId' | 'userId'>,
  ): Promise<string[]> {
    if (!this.signer || !this.appConfig?.ENGINE_ORIGIN) return [];
    try {
      const token = await this.signer.mint({
        subjectId: context.userId,
        workspaceId: context.workspaceId,
        roles: ['saas-member'],
      });
      const response = await fetch(new URL('/api/v1/companies', this.appConfig.ENGINE_ORIGIN), {
        headers: { authorization: `Bearer ${token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(4_000),
      });
      if (response.status !== 200) return [];
      const payload = await response.json() as { data?: Array<{ website?: string | null }> };
      const rows = Array.isArray(payload?.data) ? payload.data : [];
      const hosts = rows
        .map((row) => normalizeWebsiteHost(row?.website))
        .filter((host): host is string => Boolean(host));
      return [...new Set(hosts)];
    } catch {
      return [];
    }
  }
}
