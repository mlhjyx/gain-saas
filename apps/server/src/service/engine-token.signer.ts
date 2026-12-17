import type { operations } from '@gain-saas/engine-client';
/**
 * 引擎 JWT 铸造(PRD §2.3 / SD7):BFF 对引擎的每一次调用都现铸短 TTL token。
 *
 * claims:sub(用户 id)/ workspace(租户 UUID)/ roles(按 membership 角色)/ 标准 iss/aud/exp。
 * 角色名 saas-admin / saas-member / saas-event-consumer 的 scope 映射由引擎
 * AUTH_ROLE_SCOPE_MAP_JSON 配置(SD 表见 PRD §2.2)。
 */
import { Inject, Injectable } from '@nestjs/common';
import { followupUuid } from '../followup/delivery-projection.js';
import type { FollowupServiceActor } from '../followup/service-principals.service.js';
import { createPublicKey } from 'node:crypto';
import { SignJWT, exportJWK, importPKCS8 } from 'jose';
import { APP_CONFIG } from '../shared/config.module.js';
import type { AppConfig } from '../config/configuration.js';

export type SaasRole = 'saas-admin' | 'saas-member' | 'saas-event-consumer' | 'saas-ops' | 'saas-discovery-reconciler';

/**
 * 运营身份（saas-ops）调用引擎时的 workspace claim 哨兵值。
 * 引擎 JWT 校验要求 workspace 为 UUID；平台级治理端点只操作全局表
 * （source_channel 无 RLS），不使用该值做租户作用域——任何租户 RLS 查询
 * 在哨兵下都选不到行（fail-closed）。租户角色永远不带 ops:* scope。
 */
export const OPS_ENGINE_WORKSPACE = '00000000-0000-4000-8000-000000000000';

export type ImageContactReview = operations['DiscoveryController_reviewImageContact_v1']['requestBody']['content']['application/json'];

export interface MintInput {
  readonly subjectId: string;
  readonly workspaceId: string;
  readonly roles: readonly Exclude<SaasRole, 'saas-discovery-reconciler'>[];
}

@Injectable()
export class EngineTokenSigner {
  private privateKey?: CryptoKey;
  private jwk?: JsonWebKey;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  /** 启动时导入 PEM;密钥形态非法即拒绝启动(配置校验之外的运行时校验)。 */
  async init(): Promise<void> {
    this.privateKey = await importPKCS8(this.config.ENGINE_JWT_PRIVATE_KEY, 'RS256', { extractable: false });
    // exportJWK(私钥) 会把 d/p/q/dp/dq/qi 一并导出——JWKS 只能发布公钥参数,故单独导出公钥。
    const publicKey = createPublicKey(this.config.ENGINE_JWT_PRIVATE_KEY);
    const jwk = await exportJWK(publicKey);
    jwk.kid = this.config.ENGINE_JWT_KEY_ID;
    jwk.alg = 'RS256';
    jwk.use = 'sig';
    this.jwk = jwk;
  }

  /** JWKS 端点输出:只含公钥参数(kty/n/e/kid/alg/use)。 */
  async publicJwks(): Promise<{ keys: JsonWebKey[] }> {
    if (!this.jwk) throw new Error('签名钥未初始化');
    return { keys: [this.jwk] };
  }

  async mint(input: MintInput, ttlSeconds = 60): Promise<string> {
    return this.sign(input.subjectId, { workspace: input.workspaceId, roles: [...input.roles] }, ttlSeconds);
  }

  async mintCommunication(workspaceId: string, userId: string) {
    if (process.env.NODE_ENV !== 'test' || process.env.COMMUNICATION_MODE !== 'stub' ||
        !followupUuid(workspaceId) || workspaceId === OPS_ENGINE_WORKSPACE || !followupUuid(userId)) {
      throw new Error('COMMUNICATION_UNAVAILABLE');
    }
    return this.sign(userId, { workspace: workspaceId, roles: ['saas-communication'], service_kind: 'communication' }, 60);
  }

  async mintAssignedImageReview(workspaceId: string, userId: string, leadId: string, input: ImageContactReview) {
    if (input.kind !== 'company' || ![workspaceId, userId, leadId, input.targetId].every(id => followupUuid(id))) {
      throw new Error('IMAGE_REVIEW_FORBIDDEN');
    }
    return this.sign(userId, {
      workspace: workspaceId, roles: ['saas-member'],
      imageContactReview: {
        ownerUserId: userId, leadId, targetId: input.targetId, kind: input.kind,
        decision: input.decision, expectedStatus: input.expectedStatus, basis: input.basis,
      },
    }, 60);
  }

  async mintDiscoveryReconciler(workspaceId: string): Promise<string> {
    if (!followupUuid(workspaceId)) throw new Error('DISPATCH_WORKSPACE_INVALID');
    const role: SaasRole = 'saas-discovery-reconciler';
    return this.sign(role, { workspace: workspaceId.toLowerCase(), roles: [role] }, 60);
  }

  async mintDncReader(actor: FollowupServiceActor<'outreach_send'>): Promise<string> {
    if (actor.kind !== 'service' || actor.jobCode !== 'outreach_send' ||
        !followupUuid(actor.principalId) || !followupUuid(actor.workspaceId)) throw new Error('DNC_READER_INVALID');
    return this.sign(actor.principalId, {
      workspace: actor.workspaceId, roles: ['saas-outreach-reader'], service_kind: 'outreach_send',
    }, 60);
  }

  async mintOutcomeWriter(actor: FollowupServiceActor<'outcome_dispatch'>): Promise<string> {
    if (actor.kind !== 'service' || actor.jobCode !== 'outcome_dispatch' ||
        !followupUuid(actor.principalId) || !followupUuid(actor.workspaceId)) {
      throw new Error('FOLLOWUP_OUTCOME_WRITER_REQUIRED');
    }
    return this.sign(actor.principalId, {
      workspace: actor.workspaceId, roles: ['saas-outcome-writer'], service_kind: 'outcome_dispatch',
    }, 60);
  }

  private async sign(subjectId: string, claims: Record<string, unknown>, ttlSeconds: number): Promise<string> {
    if (!this.privateKey) throw new Error('签名钥未初始化');
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: this.config.ENGINE_JWT_KEY_ID })
      .setIssuer(this.config.ENGINE_JWT_ISSUER)
      .setAudience(this.config.ENGINE_JWT_AUDIENCE)
      .setSubject(subjectId)
      .setJti(crypto.randomUUID())
      .setIssuedAt(now)
      .setExpirationTime(now + ttlSeconds)
      .sign(this.privateKey);
  }
}
