/**
 * BFF 给前端的错误响应信封：用户文案三层 + 技术详情（前端折叠）。
 */
export interface ClientErrorBody {
  error: {
    code: string;
    userCopy: {
      title: string;
      why: string;
      next: string;
    };
  };
  meta?: {
    /** 引擎原始错误码与 trace,前端「技术详情」折叠区展示 */
    engineCode: string;
    engineMessage: string;
    traceId?: string;
  };
}
