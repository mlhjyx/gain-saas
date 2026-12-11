import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import type { TenantRequestContext } from '../tenant/tenant.guard.js';
import { channelDatabaseErrorCode } from './persistence/channel-database.js';
import { ChannelRepository } from './persistence/channel.repository.js';
import {
  publishFormEnabled,
  publishFormsForProvider,
  providerTargetLimit,
  type PublishFormCapability,
} from './publishing/publish-batch-policy.js';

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
};

type PlatformCapability = {
  provider: string;
  contentTypes: string[];
  limits: PlatformLimits;
  forms: CapabilityForm[];
};

const providers = ['facebook', 'x', 'tiktok', 'instagram'] as const;

function platformCapability(provider: string, facebookMultiPage: boolean): PlatformCapability | undefined {
  const forms = publishFormsForProvider(provider).map((form) => ({
    ...form,
    enabled: publishFormEnabled(form.form),
  }));
  const enabledForms = forms.filter((form) => form.enabled);
  // Keep the provider visible while no new form is released so administrators
  // can connect an account before its execution form is switched on.
  const photoForms = enabledForms.filter((form) => form.contentType === 'photos');
  const videoForms = enabledForms.filter((form) => form.contentType === 'video');
  const firstPhoto = photoForms[0];
  const firstVideo = videoForms[0];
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
    },
    forms,
  };
}

@Injectable()
export class ChannelCapabilitiesService {
  private readonly logger = new Logger(ChannelCapabilitiesService.name);

  constructor(private readonly repository: ChannelRepository) {}

  async getCapabilities(context: Pick<TenantRequestContext, 'workspaceId' | 'userId'>) {
    try {
      const [enabledProviders, facebookMultiPage, personalWhatsApp] = await Promise.all([
        this.repository.enabledProviders(context.workspaceId),
        this.repository.facebookMultiPageEnabled(context.workspaceId),
        this.repository.personalWhatsAppStatus(context.workspaceId),
      ]);
      const enabled = new Set<string>(enabledProviders);
      const capabilities = providers
        .filter((provider) => enabled.has(provider))
        .map((provider) => platformCapability(provider, facebookMultiPage))
        .filter((capability): capability is PlatformCapability => Boolean(capability));
      return {
        publishing: { enabled: capabilities.length > 0, providers: capabilities },
        personalWhatsApp: { enabled: personalWhatsApp.enabled, state: personalWhatsApp.state },
      };
    } catch (error) {
      this.logger.warn('渠道能力读取失败 ' + channelDatabaseErrorCode(error));
      throw new ServiceUnavailableException({
        error: { code: 'CHANNEL_STORAGE_UNAVAILABLE', message: '渠道存储暂不可用' },
      });
    }
  }
}
