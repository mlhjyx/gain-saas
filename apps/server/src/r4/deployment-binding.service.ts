import { Inject, Injectable } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { APP_CONFIG } from '../shared/config.module.js';
import type { AppConfig } from '../config/configuration.js';

export interface DeploymentBinding {
  backendSha: string;
  growthosSha?: string;
  policyDigest?: string;
  validUntil: number;
}

function bindingInstant(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') return Date.parse(value);
  return Number.NaN;
}

export class DeploymentBindingUnavailable extends Error {}

@Injectable()
export class DeploymentBindingService {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  read(now = Date.now()): DeploymentBinding {
    const file = this.config.R4_DEPLOYMENT_BINDING_FILE;
    if (!file) throw new DeploymentBindingUnavailable('未配置部署绑定文件');

    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      throw new DeploymentBindingUnavailable('部署绑定不可读');
    }
    if (!raw || typeof raw !== 'object') {
      throw new DeploymentBindingUnavailable('部署绑定必须为 JSON 对象');
    }

    const { backendSha, growthosSha, policyDigest, revokedAt, validUntil: rawValidUntil } =
      raw as Record<string, unknown>;
    if (typeof backendSha !== 'string' || !/^[0-9a-f]{7,40}$/.test(backendSha)) {
      throw new DeploymentBindingUnavailable('部署绑定缺少合法的 backendSha');
    }
    if (growthosSha !== undefined && (typeof growthosSha !== 'string' || !/^[0-9a-f]{7,40}$/.test(growthosSha))) {
      throw new DeploymentBindingUnavailable('部署绑定的 growthosSha 无效');
    }
    if (policyDigest !== undefined && (typeof policyDigest !== 'string' || !/^(?:sha256:)?[0-9a-f]{64}$/.test(policyDigest))) {
      throw new DeploymentBindingUnavailable('部署绑定的 policyDigest 无效');
    }
    if (Number.isFinite(bindingInstant(revokedAt))) {
      throw new DeploymentBindingUnavailable('部署绑定已被显式撤销');
    }
    const validUntil = bindingInstant(rawValidUntil);
    if (!Number.isFinite(validUntil)) throw new DeploymentBindingUnavailable('部署绑定缺少合法的 validUntil');
    if (Math.floor(validUntil / 1000) <= Math.floor(now / 1000)) {
      throw new DeploymentBindingUnavailable('部署绑定已过期');
    }
    return { backendSha, growthosSha, policyDigest, validUntil };
  }
}
