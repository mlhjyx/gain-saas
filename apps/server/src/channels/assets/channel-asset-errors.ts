import { HttpException } from '@nestjs/common';

export function assetError(status: number, code: string, message: string) {
  return new HttpException({ error: { code, message } }, status);
}

export function assetNotFound() {
  return assetError(404, 'CHANNEL_RESOURCE_NOT_FOUND', '渠道素材不存在或不可用');
}

export function assetStorageUnavailable() {
  return assetError(503, 'ASSET_STORAGE_UNAVAILABLE', '私有素材存储暂不可用');
}
