import { HttpException } from '@nestjs/common';

export function accountError(status: number, code: string, message: string): HttpException {
  return new HttpException({ error: { code, message } }, status);
}

export function accountNotFound() {
  return accountError(404, 'CHANNEL_RESOURCE_NOT_FOUND', '渠道资源不存在或不可用');
}

export function accountStorageUnavailable() {
  return accountError(503, 'CHANNEL_STORAGE_UNAVAILABLE', '渠道存储暂不可用');
}

export function connectionExpired() {
  return accountError(409, 'CONNECTION_OPTIONS_EXPIRED', '授权尝试或候选快照已失效');
}

export function idempotencyConflict() {
  return accountError(409, 'IDEMPOTENCY_KEY_REUSED', '同一请求键已经用于另一项操作');
}
