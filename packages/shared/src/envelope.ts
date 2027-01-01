import type { ConfirmationProductRequirement } from './product-requirements.js';
import type { VerticalPackSnapshot } from './vertical-pack.js';

/**
 * BFF 给前端的错误响应信封：用户文案三层 + 技术详情（前端折叠）。
 */
export interface ClientErrorBody {
  statusCode: number;
  error: {
    code: string;
    /** 与 userCopy.title 使用同一种语言，供只读取 message 的客户端使用。 */
    message: string;
    userCopy: {
      title: string;
      why: string;
      next: string;
    };
    retryAfterSeconds?: number;
    details?:
      | { dimension: 'workspace' | 'company' | 'both' | 'bytes' }
      | { planId: string; status: string; planVersion: number; canConfirm: boolean; canExecute: boolean;
          currentConfirmation?: { state: string; confirmationId?: string; confirmedVersion?: number; confirmedAt?: string;
            availability?: string; invalidationReason?: string; sourceDegradations?: string[]; missingMarkets?: string[];
            missingSources?: string[]; summary?: Record<string, string | number | string[] | ConfirmationProductRequirement[] | VerticalPackSnapshot | null | undefined> } }
      | { taskId: string; taskRunId: string }
      | { category: string; currentVersion?: number; missingMarkets?: string[]; missingSources?: string[] }
      | { outsideMarkets: string[]; targetMarkets: string[] }
      | { field: string; reason: string }[]
      | { issues: { path: string; message: string }[] };
  };
  meta: {
    /** 可用于支持排查的错误码及关联 ID。 */
    engineCode: string;
    upstreamStatus?: number;
    /** 仅在通过运营员鉴权的运营路由中返回。 */
    opsDetail?: string;
    requestId?: string;
    traceId?: string;
  };
}
