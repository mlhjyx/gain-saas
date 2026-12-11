import { HttpException } from '@nestjs/common';

export function publishBatchError(status: number, code: string, message: string) {
  return new HttpException({ error: { code, message } }, status);
}

export function publishBatchNotFound() {
  return publishBatchError(404, 'CHANNEL_RESOURCE_NOT_FOUND', '渠道分发资源不存在或不可用');
}

export function publishingDisabled() {
  return publishBatchError(503, 'CHANNEL_PUBLISHING_DISABLED', '当前工作空间暂不可受理新的渠道分发任务');
}

export function platformConstraint(message = '分发内容不符合平台限制') {
  return publishBatchError(422, 'PLATFORM_CONSTRAINT_REJECTED', message);
}

export function rejectedAssets() {
  return publishBatchError(422, 'ASSET_VALIDATION_FAILED', '分发素材无效或不可用');
}
