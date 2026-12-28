import { hkdfSync } from 'node:crypto';
import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
} from '@nestjs/common';
import { jwtVerify, SignJWT } from 'jose';
import { cleanEmail, cleanText, ContentRejectedError } from '../cooperation/cooperation-sanitizer.js';
import {
  AdminAccessService,
  type AdminActor,
  type HighRiskConfirmation,
} from './access.service.js';
import { AdminBridgeClient } from './admin-bridge.client.js';
import { ADMIN_CONFIG, type AdminConfig } from './admin-config.js';
import { AdminDatabase } from './admin-database.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LIST_STATUSES = new Set(['NEW', 'CONTACTED', 'CLOSED', 'ERASED']);
const FOLLOWUP_STATUSES = new Set(['NEW', 'CONTACTED', 'CLOSED']);
const PREVIEW_ISSUER = 'gain-saas:admin-cooperation';
const PREVIEW_TYP = 'gain-admin-coop-preview+jwt';
const PREVIEW_TTL_SECONDS = 10 * 60;

export interface CooperationListQuery {
  status?: string;
  limit?: number;
  offset?: number;
}

export interface CooperationUpdateInput {
  status?: unknown;
  note?: unknown;
}

export interface CooperationEraseInput {
  email: unknown;
  previewToken: unknown;
  confirmation: HighRiskConfirmation | null | undefined;
}

export function expectedEraseConsequence(email: string, count: number): string {
  return `永久擦除 ${email} 命中的 ${count} 条合作意向及限流记录，不可恢复`;
}

@Injectable()
export class AdminCooperationService {
  private readonly previewKey: Buffer;

  constructor(
    @Inject(ADMIN_CONFIG) private readonly config: AdminConfig,
    private readonly db: AdminDatabase,
    private readonly access: AdminAccessService,
    private readonly bridge: AdminBridgeClient,
  ) {
    this.previewKey = Buffer.from(
      hkdfSync('sha256', config.signingKey, '', 'gain-admin:cooperation-erase-preview', 32),
    );
  }

  async list(actor: AdminActor, query: CooperationListQuery) {
    await this.db.$transaction(tx => this.access.requirePlatform(tx, actor, 'platform.cooperation.read'));
    if (query.status !== undefined && !LIST_STATUSES.has(query.status)) {
      throw new BadRequestException({ code: 'VALIDATION_FAILED', message: 'status 只能是 NEW / CONTACTED / CLOSED / ERASED' });
    }
    if (query.limit !== undefined && (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 200)) {
      throw new BadRequestException({ code: 'VALIDATION_FAILED', message: 'limit 必须是 1–200 的整数' });
    }
    if (query.offset !== undefined && (!Number.isInteger(query.offset) || query.offset < 0)) {
      throw new BadRequestException({ code: 'VALIDATION_FAILED', message: 'offset 必须是非负整数' });
    }
    const params = new URLSearchParams();
    if (query.status) params.set('status', query.status);
    if (query.limit !== undefined) params.set('limit', String(query.limit));
    if (query.offset !== undefined) params.set('offset', String(query.offset));
    const qs = params.toString();
    const upstream = await this.bridge.request<Record<string, unknown>>({
      actorId: actor.opsUserId,
      action: 'cooperation.list',
      method: 'GET',
      path: `/api/internal/admin-bridge/cooperation-intents${qs ? '?' + qs : ''}`,
    });
    if (
      !Array.isArray(upstream.intents) ||
      typeof upstream.total !== 'number' ||
      !Number.isInteger(upstream.total) ||
      upstream.total < 0 ||
      !upstream.counts ||
      typeof upstream.counts !== 'object' ||
      Array.isArray(upstream.counts)
    ) {
      throw new BadGatewayException({ code: 'ADMIN_BRIDGE_INVALID_RESPONSE' });
    }
    return upstream;
  }

  async update(actor: AdminActor, id: string, input: CooperationUpdateInput) {
    await this.db.$transaction(tx => this.access.requirePlatform(tx, actor, 'platform.cooperation.write'));
    if (!UUID_RE.test(id)) {
      throw new BadRequestException({ code: 'VALIDATION_FAILED', message: 'id 必须是 UUID' });
    }
    const payload: Record<string, unknown> = {};
    if (input.status !== undefined) {
      if (typeof input.status !== 'string' || !FOLLOWUP_STATUSES.has(input.status)) {
        throw new BadRequestException({ code: 'VALIDATION_FAILED', message: 'status 只能是 NEW / CONTACTED / CLOSED' });
      }
      payload.status = input.status;
    }
    if (input.note !== undefined) {
      try {
        payload.note = cleanText('note', input.note, { max: 1000, multiline: true });
      } catch (error) {
        if (error instanceof ContentRejectedError) {
          throw new BadRequestException({
            code: 'INVALID_CONTENT',
            message: '备注包含不允许的内容',
            details: [{ field: 'note', reason: error.reason }],
          });
        }
        throw error;
      }
    }
    if (Object.keys(payload).length === 0) {
      throw new BadRequestException({ code: 'VALIDATION_FAILED', message: '至少提供 status 或 note' });
    }
    const upstream = await this.bridge.request<{ data?: { id?: unknown } }>({
      actorId: actor.opsUserId,
      action: 'cooperation.update',
      method: 'PATCH',
      path: `/api/internal/admin-bridge/cooperation-intents/${id.toLowerCase()}`,
      body: payload,
    });
    if (typeof upstream.data?.id !== 'string' || !UUID_RE.test(upstream.data.id)) {
      throw new BadGatewayException({ code: 'ADMIN_BRIDGE_INVALID_RESPONSE' });
    }
    return { data: { id: upstream.data.id } };
  }

  async previewErasure(actor: AdminActor, rawEmail: unknown) {
    await this.db.$transaction(tx => this.access.requirePlatform(tx, actor, 'platform.cooperation.erase'));
    const email = this.parseEmail(rawEmail);
    const upstream = await this.bridge.request<{ data?: { count?: unknown; previewToken?: unknown } }>({
      actorId: actor.opsUserId,
      action: 'cooperation.erase.preview',
      method: 'POST',
      path: '/api/internal/admin-bridge/cooperation-intents/erase/preview',
      body: { email },
    });
    const data = upstream.data;
    if (!data || typeof data !== 'object' || Array.isArray(data) ||
        typeof data.count !== 'number' || !Number.isInteger(data.count) || data.count < 0) {
      throw new BadGatewayException({ code: 'ADMIN_BRIDGE_INVALID_RESPONSE' });
    }
    if (data.count === 0) {
      if (data.previewToken !== null) {
        throw new BadGatewayException({ code: 'ADMIN_BRIDGE_INVALID_RESPONSE' });
      }
      return { email, count: 0, previewToken: null, expectedConsequence: null, expiresAt: null };
    }
    if (typeof data.previewToken !== 'string' || !data.previewToken) {
      throw new BadGatewayException({ code: 'ADMIN_BRIDGE_INVALID_RESPONSE' });
    }
    const count = data.count;
    const upstreamToken = data.previewToken;
    const nowSec = Math.floor(Date.now() / 1000);
    const expSec = nowSec + PREVIEW_TTL_SECONDS;
    const expectedConsequence = expectedEraseConsequence(email, count);
    const previewToken = await new SignJWT({
      sid: actor.sessionId,
      ver: actor.authorizationVersion,
      email,
      count,
      expectedConsequence,
      upstreamToken,
    })
      .setProtectedHeader({ alg: 'HS256', typ: PREVIEW_TYP })
      .setIssuer(PREVIEW_ISSUER)
      .setAudience(this.config.origin)
      .setSubject(actor.opsUserId)
      .setIssuedAt(nowSec)
      .setExpirationTime(expSec)
      .sign(this.previewKey);
    return {
      email,
      count,
      previewToken,
      expectedConsequence,
      expiresAt: new Date(expSec * 1000).toISOString(),
    };
  }

  async erase(actor: AdminActor, input: CooperationEraseInput) {
    // Enforce live platform_role=super_admin before parsing preview/confirmation so unauthorized
    // callers (ops_support, finance, workspace-only, revoked sessions) always get 403/401 first.
    await this.db.$transaction(tx => this.access.requirePlatform(tx, actor, 'platform.cooperation.erase'));
    const email = this.parseEmail(input.email);
    const envelope = await this.verifyPreviewEnvelope(actor, email, input.previewToken);
    // Re-check live session, platform super_admin role and exact target/consequence confirmation.
    await this.db.$transaction(tx =>
      this.access.requirePlatformHighRisk(tx, actor, 'platform.cooperation.erase', input.confirmation, {
        targetId: email,
        targetLabel: email,
        consequence: envelope.expectedConsequence,
      }),
    );
    const upstream = await this.bridge.request<{ data?: { count?: unknown } }>({
      actorId: actor.opsUserId,
      action: 'cooperation.erase.execute',
      method: 'POST',
      path: '/api/internal/admin-bridge/cooperation-intents/erase',
      body: { email, previewToken: envelope.upstreamToken },
    });
    if (typeof upstream.data?.count !== 'number' || !Number.isInteger(upstream.data.count) || upstream.data.count < 0) {
      throw new BadGatewayException({ code: 'ADMIN_BRIDGE_INVALID_RESPONSE' });
    }
    return { data: { count: upstream.data.count } };
  }

  private parseEmail(rawEmail: unknown): string {
    try {
      return cleanEmail(typeof rawEmail === 'string' ? rawEmail.normalize('NFKC') : rawEmail);
    } catch (error) {
      if (!(error instanceof ContentRejectedError)) throw error;
      throw new BadRequestException({ code: 'COOPERATION_ERASE_INVALID_EMAIL' });
    }
  }

  private async verifyPreviewEnvelope(actor: AdminActor, email: string, rawToken: unknown) {
    if (typeof rawToken !== 'string' || !rawToken) {
      throw new ConflictException({ code: 'COOPERATION_ERASE_PREVIEW_REQUIRED' });
    }
    try {
      const { payload } = await jwtVerify(rawToken, this.previewKey, {
        algorithms: ['HS256'],
        typ: PREVIEW_TYP,
        issuer: PREVIEW_ISSUER,
        audience: this.config.origin,
        subject: actor.opsUserId,
        maxTokenAge: PREVIEW_TTL_SECONDS,
        requiredClaims: ['sub', 'iat', 'exp', 'sid', 'ver', 'email', 'count', 'expectedConsequence', 'upstreamToken'],
      });
      if (
        payload.sid !== actor.sessionId ||
        payload.ver !== actor.authorizationVersion ||
        payload.email !== email ||
        typeof payload.count !== 'number' ||
        !Number.isInteger(payload.count) ||
        payload.count < 1 ||
        typeof payload.expectedConsequence !== 'string' ||
        payload.expectedConsequence !== expectedEraseConsequence(email, payload.count) ||
        typeof payload.upstreamToken !== 'string' ||
        !payload.upstreamToken
      ) {
        throw new Error('Envelope mismatch');
      }
      return {
        count: payload.count,
        expectedConsequence: payload.expectedConsequence,
        upstreamToken: payload.upstreamToken,
      };
    } catch {
      throw new ConflictException({ code: 'COOPERATION_ERASE_PREVIEW_REQUIRED' });
    }
  }
}
