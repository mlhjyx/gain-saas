import { ServiceUnavailableException } from '@nestjs/common';

/**
 * 内部机器令牌签发无条件要求经 TLS 监听口（R4_TLS_PORT/R4_MTLS_PORT）到达。
 */
export function assertInternalTls(req: unknown): void {
  // express 的 Request.socket 是 net.Socket，TLS 专有的 `encrypted` 不在类型里；此处收窄读取。
  const socket = (req as { socket?: { encrypted?: boolean } } | undefined)?.socket;
  if (socket?.encrypted === true) return;
  throw new ServiceUnavailableException({
    error: {
      code: 'INTERNAL_ENDPOINT_TLS_ONLY',
      message: '内部端点仅接受 TLS 监听通道（R4_TLS_PORT/R4_MTLS_PORT）',
    },
  });
}
