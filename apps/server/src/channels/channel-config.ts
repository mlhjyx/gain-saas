import { Module } from '@nestjs/common';

export const CHANNEL_CONFIG = Symbol('CHANNEL_CONFIG');

function interval(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647 ? value : fallback;
}

function positiveNumber(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 && value <= 10_000 ? value : fallback;
}

export function hasForbiddenChannelWorkerEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return ['CHANNEL_MIGRATION_DATABASE_URL', 'DATABASE_URL', 'SESSION_SECRET',
    'OPS_SESSION_SECRET', 'ENGINE_JWT_PRIVATE_KEY'].some(key => Boolean(env[key]?.trim()));
}

export function loadChannelConfig(env: NodeJS.ProcessEnv = process.env) {
  return {
    dnc: {
      origin: env.ENGINE_ORIGIN?.trim() || 'http://127.0.0.1:3000',
      token: env.OUTREACH_ENGINE_SERVICE_TOKEN?.trim() || undefined,
    },
    CHANNEL_DATABASE_URL: env.CHANNEL_DATABASE_URL?.trim(),
    redisUrl: env.CHANNEL_REDIS_URL?.trim(),
    submissionDatabaseConfigured: Boolean(env.APP_DATABASE_URL?.trim()),
    worker: {
      pollMs: interval(env.CHANNEL_WORKER_POLL_MS, 3_000),
      engagementPollMs: interval(env.CHANNEL_ENGAGEMENT_POLL_MS, 15_000),
      heartbeatMs: interval(env.CHANNEL_WORKER_HEARTBEAT_MS, 10_000),
      stopTimeoutMs: interval(env.CHANNEL_WORKER_STOP_TIMEOUT_MS, 10_000),
    },
    uploadPost: {
      baseUrl: env.CHANNEL_UPLOAD_POST_BASE_URL?.trim() || 'https://api.upload-post.com',
      apiKey: env.CHANNEL_UPLOAD_POST_API_KEY?.trim(),
      returnUrl: env.CHANNEL_UPLOAD_POST_RETURN_URL?.trim(),
      webhookSecret: env.CHANNEL_UPLOAD_POST_WEBHOOK_SECRET?.trim() || undefined,
      fingerprintKey: env.CHANNEL_FACEBOOK_FINGERPRINT_KEY_BASE64?.trim(),
      xDailyReadSoftLimitUsd: positiveNumber(env.CHANNEL_UPLOAD_POST_X_DAILY_READ_SOFT_LIMIT_USD, 1.1),
    },
    publishingCrypto: { keyringJson: env.PII_KEYRING_JSON, legacyKey: env.PII_ENCRYPTION_KEY },
    personalWhatsapp: {
      bridgeUrl: env.CHANNEL_PERSONAL_WHATSAPP_BRIDGE_URL?.trim() || undefined,
      hmacSecret: env.CHANNEL_PERSONAL_WHATSAPP_HMAC_SECRET?.trim() || undefined,
      fingerprintKeyBase64: env.CHANNEL_PERSONAL_WHATSAPP_FINGERPRINT_KEY_BASE64?.trim() || undefined,
      requestTimeoutMs: interval(env.CHANNEL_PERSONAL_WHATSAPP_REQUEST_TIMEOUT_MS, 20_000),
    },
    chatwoot: {
      baseUrl: env.CHANNEL_CHATWOOT_BASE_URL?.trim() || undefined,
      platformToken: env.CHANNEL_CHATWOOT_PLATFORM_TOKEN?.trim() || undefined,
      callbackUrl: env.CHANNEL_CHATWOOT_CALLBACK_URL?.trim() || undefined,
      frontendUrl: env.CHANNEL_CHATWOOT_FRONTEND_URL?.trim() || undefined,
      requestTimeoutMs: interval(env.CHANNEL_CHATWOOT_REQUEST_TIMEOUT_MS, 15_000),
    },
    publishingStorage: {
      bucket: env.CHANNEL_PUBLISH_S3_BUCKET?.trim(),
      region: env.CHANNEL_PUBLISH_S3_REGION?.trim() || 'us-east-1',
      endpoint: env.CHANNEL_PUBLISH_S3_ENDPOINT?.trim() || undefined,
      forcePathStyle: env.CHANNEL_PUBLISH_S3_FORCE_PATH_STYLE === 'true',
      accessKeyId: env.CHANNEL_PUBLISH_S3_ACCESS_KEY_ID?.trim() || undefined,
      secretAccessKey: env.CHANNEL_PUBLISH_S3_SECRET_ACCESS_KEY || undefined,
      sessionToken: env.CHANNEL_PUBLISH_S3_SESSION_TOKEN || undefined,
    },
  };
}

export type ChannelConfig = ReturnType<typeof loadChannelConfig>;

@Module({
  providers: [{ provide: CHANNEL_CONFIG, useFactory: loadChannelConfig }],
  exports: [CHANNEL_CONFIG],
})
export class ChannelConfigModule {}
