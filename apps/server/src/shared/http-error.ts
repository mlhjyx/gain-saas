import { HttpException, HttpStatus } from '@nestjs/common';
import { WriteNotAllowedError } from '@gain-saas/ops-pg';
import { EMBARGOED_COUNTRIES, ENGINE_ERROR_COPY, isKnownIsoCountry, type ClientErrorBody, type ErrorCopy } from '@gain-saas/shared';
import type { Request, Response } from 'express';
import type { OpsRequest } from '../ops/ops.guard.js';

const STATUS_CODES: Readonly<Record<number, string>> = {
  400: 'VALIDATION_ERROR',
  401: 'AUTH_REQUIRED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  410: 'GONE',
  413: 'PAYLOAD_TOO_LARGE',
  422: 'VALIDATION_ERROR',
  429: 'RATE_LIMITED',
  500: 'INTERNAL',
  502: 'MODEL_UPSTREAM_UNUSABLE',
  503: 'SERVICE_UNAVAILABLE',
  504: 'SERVICE_UNAVAILABLE',
};

const COOPERATION_FIELDS = new Set(['name', 'email', 'company', 'contact', 'industry', 'region', 'message', 'note']);
const CONTENT_REJECTION_REASONS = new Set(['REQUIRED', 'INVALID_TYPE', 'TOO_LONG', 'UNSAFE']);
const ERROR_COPY: Readonly<Partial<Record<string, ErrorCopy>>> = ENGINE_ERROR_COPY;
const UNSAFE_OPS_DIAGNOSTICS = [
  /\b(?:bearer\s+\S|(?:password|secret|token|authorization|api[_ -]?key)\s*[:=])/iu,
  /\b(?:https?|postgres(?:ql)?):\/\//iu,
  /\b(?:SELECT\s+.+\s+FROM|INSERT\s+INTO|UPDATE\s+.+\s+SET|DELETE\s+FROM|(?:CREATE|ALTER|DROP)\s+TABLE)\b/iu,
  /\bat\s+\S+\s+\([^)]*:\d+:\d+\)/u,
];

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function publicErrorCode(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(value) ? value : undefined;
}

export function publicRequestId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value) ? value : undefined;
}

function marketCountryCodes(value: unknown): string[] | undefined {
  // The engine recognizes the 249 ISO codes and XK. Reporting a conflict has no outreach eligibility effect.
  if (!Array.isArray(value) || value.length > 250) return;
  const codes = new Set<string>();
  for (const code of value) {
    if (typeof code !== 'string' || code.length !== 2 || !/^[A-Z]{2}$/.test(code) || code === 'UK'
      || !(isKnownIsoCountry(code) || EMBARGOED_COUNTRIES.has(code) || code === 'XK')) return;
    codes.add(code);
  }
  return [...codes];
}

export function publicMarketScopeConflictDetails(status: number, code: unknown, value: unknown) {
  if (status !== 409 || code !== 'ICP_MARKET_SCOPE_CHANGED') return;
  const details = record(value);
  const outsideMarkets = marketCountryCodes(details?.outsideMarkets);
  const targetMarkets = marketCountryCodes(details?.targetMarkets);
  return outsideMarkets && targetMarkets ? { outsideMarkets, targetMarkets } : undefined;
}

function opsDiagnostic(req: OpsRequest, value: unknown): string | undefined {
  if (!req.opsUser || !/^\/api\/ops(?:\/|$)/.test(req.path) || typeof value !== 'string') return;
  // 仅展示本地业务异常的消息。上游客户端自行丢弃响应原文，再构造本地诊断。
  const line = value.slice(0, 1200).replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim();
  if (UNSAFE_OPS_DIAGNOSTICS.some((pattern) => pattern.test(line))) return;
  return Array.from(line.replace(/[^\s@]+(?=@[\p{L}\p{N}.-]+\.[\p{L}]{2,})/gu, '***')).slice(0, 300).join('') || undefined;
}

function publicDetails(
  code: string,
  value: unknown,
  message: string,
): ClientErrorBody['error']['details'] {
  if (code === 'DISCOVERY_DISPATCH_PENDING') {
    const details = record(value);
    const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
    if (typeof details?.taskId === 'string' && uuid.test(details.taskId)
      && typeof details.taskRunId === 'string' && uuid.test(details.taskRunId)) {
      return { taskId: details.taskId, taskRunId: details.taskRunId };
    }
  }
  if (code === 'INVALID_CONTENT' && Array.isArray(value)) {
    const fields = value.slice(0, 10).flatMap((item: unknown) => {
      const row = record(item);
      const field = row?.field;
      const reason = row?.reason;
      return typeof field === 'string' && COOPERATION_FIELDS.has(field)
        && typeof reason === 'string' && CONTENT_REJECTION_REASONS.has(reason)
        ? [{ field, reason }]
        : [];
    });
    if (fields.length) return fields;
  }
  const issues = record(value)?.issues;
  if (code === 'CAMPAIGN_PLAN_INVALID' && Array.isArray(issues)) {
    const fields = issues.slice(0, 20).flatMap((item: unknown) => {
      const path = record(item)?.path;
      return typeof path === 'string' && /^[a-zA-Z0-9_.]{0,120}$/.test(path)
        ? [{ path, message }]
        : [];
    });
    if (fields.length) return { issues: fields };
  }
  return undefined;
}

/** 从词表生成公开文案，运营诊断单独走鉴权和长度限制。 */
export function writeHttpError(req: Request, res: Response, status: number, body?: unknown): ClientErrorBody | undefined {
  if (res.headersSent || res.destroyed || res.writableEnded) return;
  const source = record(body);
  const error = record(source?.error);
  const meta = record(source?.meta);
  const fallbackCode = STATUS_CODES[status] ?? (status >= 500 ? 'INTERNAL' : 'UNKNOWN');
  const code = publicErrorCode(error?.code) ?? fallbackCode;
  const lang = req.get('accept-language');
  const fallback = ERROR_COPY[fallbackCode] ?? ENGINE_ERROR_COPY.UNKNOWN;
  const copy = ERROR_COPY[code] ?? fallback;
  const english = lang?.trim().toLowerCase().startsWith('en');
  const { title, why, next } = english
    ? copy.en ?? fallback.en ?? ENGINE_ERROR_COPY.UNKNOWN.en
    : copy;
  const requestId = publicRequestId(res.getHeader('x-request-id'))
    ?? publicRequestId(req.get('x-request-id'))
    ?? publicRequestId(meta?.requestId);
  const traceId = publicRequestId(meta?.traceId);
  const upstreamStatus = meta?.upstreamStatus;
  const retry = error?.retryAfterSeconds;
  const details = publicMarketScopeConflictDetails(status, code, error?.details)
    ?? publicDetails(code, error?.details, title);
  const opsDetail = opsDiagnostic(req, error?.message ?? source?.message);
  const response: ClientErrorBody = {
    statusCode: status,
    error: {
      code,
      message: title,
      userCopy: { title, why, next },
      ...(status === 429 && typeof retry === 'number' && Number.isSafeInteger(retry) && retry > 0 && retry <= 86_400
        ? { retryAfterSeconds: retry } : {}),
      ...(details ? { details } : {}),
    },
    meta: {
      engineCode: publicErrorCode(meta?.engineCode) ?? code,
      ...(typeof upstreamStatus === 'number' && Number.isInteger(upstreamStatus) && upstreamStatus >= 400 && upstreamStatus < 600
        ? { upstreamStatus } : {}),
      ...(requestId ? { requestId } : {}),
      ...(traceId ? { traceId } : {}),
      ...(opsDetail ? { opsDetail } : {}),
    },
  };
  res.status(status).json(response);
  return response;
}

export function writeHttpException(req: Request, res: Response, error: unknown): ClientErrorBody | undefined {
  if (error instanceof WriteNotAllowedError) {
    return writeHttpError(req, res, HttpStatus.FORBIDDEN, { error: { code: error.code } });
  }
  if (error instanceof HttpException) {
    return writeHttpError(req, res, error.getStatus(), error.getResponse());
  }
  return writeHttpError(req, res, HttpStatus.INTERNAL_SERVER_ERROR);
}
