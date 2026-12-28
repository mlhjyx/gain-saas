import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG } from '../shared/config.module.js';
import type { AppConfig } from '../config/configuration.js';
import { EngineTokenSigner, OPS_ENGINE_WORKSPACE } from '../service/engine-token.signer.js';

export interface OpsEngineResult {
  status: number;
  body: unknown;
}

export class OpsEngineTimeoutError extends Error {
  readonly code = 'ENGINE_TIMEOUT';
  constructor(readonly phase: 'headers' | 'body') {
    super(`Engine request timed out during ${phase}`);
    this.name = 'OpsEngineTimeoutError';
  }
}

export class OpsEngineUnavailableError extends Error {
  readonly code = 'ENGINE_UNAVAILABLE';
  constructor() {
    super('Engine endpoint is unavailable');
    this.name = 'OpsEngineUnavailableError';
  }
}

export class OpsEngineInvalidResponseError extends Error {
  readonly code = 'ENGINE_INVALID_RESPONSE';
  constructor() {
    super('Engine returned an invalid or truncated JSON response');
    this.name = 'OpsEngineInvalidResponseError';
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * 运营身份（saas-ops）到引擎的平台级调用。
 *
 * 与租户 BFF（EngineHttp）刻意分开：ops 动作不携带租户工作空间（哨兵值见
 * OPS_ENGINE_WORKSPACE），错误原样透传给运营台（不做租户侧三层文案折算）——
 * 运营看到的是真实引擎码，便于排障。scope 由引擎按 AUTH_ROLE_SCOPE_MAP_JSON 授予。
 *
 * 对于引擎侧受 workspace RLS 约束的只读/评估接口（如 /evaluation/*），通过 callForWorkspace 为运营选定的目标工作空间铸造短 TTL 令牌
 * （仅携带 saas-admin 获客只读/标注 scope，绝不携带 personal-data:read）。
 */
@Injectable()
export class OpsEngineClient {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly signer: EngineTokenSigner,
  ) {}

  async call(
    actorUserId: string,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    enginePath: string,
    options: { body?: unknown; timeoutMs?: number } = {},
  ): Promise<OpsEngineResult> {
    const token = await this.signer.mint({
      subjectId: actorUserId,
      workspaceId: OPS_ENGINE_WORKSPACE,
      roles: ['saas-ops'],
    });
    return this.dispatch(token, method, enginePath, options);
  }

  async callForWorkspace(
    actorUserId: string,
    workspaceId: string,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    enginePath: string,
    options: { body?: unknown; timeoutMs?: number } = {},
  ): Promise<OpsEngineResult> {
    if (!UUID_RE.test(workspaceId) || workspaceId === OPS_ENGINE_WORKSPACE) {
      throw new Error(`Invalid target workspaceId for ops workspace call: ${workspaceId}`);
    }
    const token = await this.signer.mint({
      subjectId: `ops:${actorUserId}`,
      workspaceId,
      roles: ['saas-admin'],
    });
    return this.dispatch(token, method, enginePath, options);
  }

  /**
   * Strict platform-level engine call for the internal admin bridge:
   * never swallows body-read timeouts or truncated JSON into empty objects.
   */
  async callStrict(
    actorUserId: string,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    enginePath: string,
    options: { body?: unknown; timeoutMs?: number } = {},
  ): Promise<OpsEngineResult> {
    const token = await this.signer.mint({
      subjectId: actorUserId,
      workspaceId: OPS_ENGINE_WORKSPACE,
      roles: ['saas-ops'],
    });
    return this.dispatchStrict(token, method, enginePath, options);
  }

  /**
   * Strict workspace-scoped engine call for the internal admin bridge.
   */
  async callForWorkspaceStrict(
    actorUserId: string,
    workspaceId: string,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    enginePath: string,
    options: { body?: unknown; timeoutMs?: number } = {},
  ): Promise<OpsEngineResult> {
    if (!UUID_RE.test(workspaceId) || workspaceId === OPS_ENGINE_WORKSPACE) {
      throw new Error(`Invalid target workspaceId for ops workspace call: ${workspaceId}`);
    }
    const token = await this.signer.mint({
      subjectId: `ops:${actorUserId}`,
      workspaceId,
      roles: ['saas-admin'],
    });
    return this.dispatchStrict(token, method, enginePath, options);
  }

  private async dispatchStrict(
    token: string,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    enginePath: string,
    options: { body?: unknown; timeoutMs?: number } = {},
  ): Promise<OpsEngineResult> {
    const url = new URL(`/api/v1${enginePath}`, this.config.ENGINE_ORIGIN);
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
      });
    } catch (error) {
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new OpsEngineTimeoutError('headers');
      }
      throw new OpsEngineUnavailableError();
    }
    if (response.ok) {
      let parsed: unknown;
      try {
        parsed = await response.json();
      } catch (error) {
        if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
          throw new OpsEngineTimeoutError('body');
        }
        throw new OpsEngineInvalidResponseError();
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new OpsEngineInvalidResponseError();
      }
      return { status: response.status, body: parsed };
    }
    let body: unknown = null;
    try {
      const contentType = response.headers.get('content-type') ?? '';
      if (contentType.includes('application/json')) {
        body = await response.json();
      } else {
        await response.text();
      }
    } catch (error) {
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new OpsEngineTimeoutError('body');
      }
    }
    return { status: response.status, body };
  }

  private async dispatch(
    token: string,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    enginePath: string,
    options: { body?: unknown; timeoutMs?: number } = {},
  ): Promise<OpsEngineResult> {
    const url = new URL(`/api/v1${enginePath}`, this.config.ENGINE_ORIGIN);
    const response = await fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
    });
    const contentType = response.headers.get('content-type') ?? '';
    const body = contentType.includes('application/json')
      ? await response.json().catch(() => ({}))
      : await response.text().catch(() => '');
    return { status: response.status, body };
  }
}
