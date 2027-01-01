/**
 * BFF 路由表(SD7 铁律 1:只透传、映射与审计,不写业务逻辑)。
 *
 * - saasPath:前端调用路径(/api 下);enginePath:引擎 /api/v1 下的路径(支持 :param)
 * - access:'member' = 登录即可;'admin' = 追加 AdminGuard(对应 PRD §2.2 的角色→scope 划分:
 *   profile:write:formal / claims:review:formal / identity:review / compliance:manage / acquisition:export 只映射给 saas-admin)
 */

import type { components } from '@gain-saas/engine-client';
import type { SellerAdminAction, SellerMemberAction } from '../tenant/workspace-context.controller.js';
import { isDiscoveryDeliveryTarget, validDeliveryOptions } from '@gain-saas/shared';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface BffRouteBase {
  readonly confirmation?: true;
  readonly method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  readonly saasPath: string;
  readonly enginePath: string;
  /** 二进制原样透传(资料库分片上传):body 为 Buffer,content-type 原样转发。 */
  readonly binary?: boolean;
  /** 流式上传透传(资料库整文件上传 ≤200MB):直接管道转发请求体流至引擎,不在 BFF 内存整包缓冲。 */
  readonly streamUpload?: boolean;
  /** 流式下载透传(资料库下载/页图):直接管道转发上游 ReadableStream,不在 BFF 内存整包缓冲。 */
  readonly stream?: boolean;
  /** D6：请求未带 lawfulBasis 时由 BFF 注入租户的合法依据声明。 */
  readonly complianceInject?: true;
  /** 引擎同步模型生成(ICP/查询计划/草稿)最长等待;BFF 默认 30s 会提前掐断。 */
  readonly timeoutMs?: number;
}

export type BffRoute =
  | (BffRouteBase & { readonly access: 'member'; readonly workspaceAction?: SellerMemberAction })
  | (BffRouteBase & { readonly access: 'admin'; readonly workspaceAction?: SellerAdminAction });

export const BFF_ROUTES: readonly BffRoute[] = [
  // ── 模块 02 卖家知识中心（类型绑定 workspaceAction 与 access，防止前后端动作声明与守卫漂移）──
  { method: 'POST', saasPath: 'companies', enginePath: '/companies', access: 'admin', workspaceAction: 'company.manage' },
  { method: 'POST', saasPath: 'companies/:companyId/understanding/retry', enginePath: '/companies/:companyId/understanding/retry', access: 'admin', workspaceAction: 'company.manage' },
  { method: 'POST', saasPath: 'companies/:companyId/understanding/recompute', enginePath: '/companies/:companyId/understanding/recompute', access: 'member', workspaceAction: 'company.claims.draft' },
  { method: 'PATCH', saasPath: 'companies/:companyId', enginePath: '/companies/:companyId', access: 'admin', workspaceAction: 'company.manage' },
  { method: 'POST', saasPath: 'companies/:companyId/profile-suggestions', enginePath: '/companies/:companyId/profile-suggestions', access: 'member', workspaceAction: 'company.suggest' },
  { method: 'GET', saasPath: 'companies/:companyId/profile-suggestions', enginePath: '/companies/:companyId/profile-suggestions', access: 'admin', workspaceAction: 'company.manage' },
  { method: 'POST', saasPath: 'companies/:companyId/profile-suggestions/:suggestionId/approve', enginePath: '/companies/:companyId/profile-suggestions/:suggestionId/approve', access: 'admin', workspaceAction: 'company.manage' },
  { method: 'POST', saasPath: 'companies/:companyId/profile-suggestions/:suggestionId/reject', enginePath: '/companies/:companyId/profile-suggestions/:suggestionId/reject', access: 'admin', workspaceAction: 'company.manage' },
  { method: 'DELETE', saasPath: 'companies/:companyId', enginePath: '/companies/:companyId', access: 'admin', workspaceAction: 'company.manage' },
  { method: 'POST', saasPath: 'companies/:companyId/website-candidates', enginePath: '/companies/:companyId/website-candidates', access: 'member', workspaceAction: 'company.suggest' },
  // ── 模块 02 卖家资料库（Phase 2c / PR-3）：整文件 PUT .../content 走流式转发（≤200MB 不缓冲进内存），分片走 6MB binary ──
  { method: 'POST', saasPath: 'companies/:companyId/seller-documents/presign', enginePath: '/companies/:companyId/seller-documents/presign', access: 'member', workspaceAction: 'company.materials.upload' },
  { method: 'PUT', saasPath: 'companies/:companyId/seller-documents/:documentId/content', enginePath: '/companies/:companyId/seller-documents/:documentId/content', access: 'member', workspaceAction: 'company.materials.upload', streamUpload: true, timeoutMs: 600_000 },
  { method: 'POST', saasPath: 'companies/:companyId/seller-documents/:documentId/multipart/init', enginePath: '/companies/:companyId/seller-documents/:documentId/multipart/init', access: 'member', workspaceAction: 'company.materials.upload' },
  { method: 'PUT', saasPath: 'companies/:companyId/seller-documents/:documentId/parts/:partNumber', enginePath: '/companies/:companyId/seller-documents/:documentId/parts/:partNumber', access: 'member', workspaceAction: 'company.materials.upload', binary: true, timeoutMs: 180_000 },
  { method: 'POST', saasPath: 'companies/:companyId/seller-documents/:documentId/multipart/complete', enginePath: '/companies/:companyId/seller-documents/:documentId/multipart/complete', access: 'member', workspaceAction: 'company.materials.upload' },
  { method: 'POST', saasPath: 'companies/:companyId/seller-documents/:documentId/commit', enginePath: '/companies/:companyId/seller-documents/:documentId/commit', access: 'member', workspaceAction: 'company.materials.upload' },
  { method: 'GET', saasPath: 'companies/:companyId/seller-documents', enginePath: '/companies/:companyId/seller-documents', access: 'member' },
  { method: 'GET', saasPath: 'companies/:companyId/seller-documents/search', enginePath: '/companies/:companyId/seller-documents/search', access: 'member' },
  { method: 'GET', saasPath: 'seller-documents/:documentId', enginePath: '/seller-documents/:documentId', access: 'member' },
  { method: 'GET', saasPath: 'seller-documents/:documentId/download-url', enginePath: '/seller-documents/:documentId/download-url', access: 'member' },
  { method: 'GET', saasPath: 'seller-documents/:documentId/content', enginePath: '/seller-documents/:documentId/content', access: 'member', stream: true, timeoutMs: 180_000 },
  { method: 'GET', saasPath: 'seller-documents/:documentId/pages/:pageNumber/image', enginePath: '/seller-documents/:documentId/pages/:pageNumber/image', access: 'member', stream: true, timeoutMs: 60_000 },
  { method: 'POST', saasPath: 'seller-documents/:documentId/retry', enginePath: '/seller-documents/:documentId/retry', access: 'admin', workspaceAction: 'company.materials.manage' },
  { method: 'DELETE', saasPath: 'seller-documents/:documentId', enginePath: '/seller-documents/:documentId', access: 'admin', workspaceAction: 'company.materials.manage' },
  { method: 'GET', saasPath: 'companies/:companyId/seller-documents/:documentId/chunks/:seq', enginePath: '/companies/:companyId/seller-documents/:documentId/chunks/:seq', access: 'member' },
  { method: 'POST', saasPath: 'companies/:companyId/seller-documents/:documentId/claim-previews', enginePath: '/companies/:companyId/seller-documents/:documentId/claim-previews', access: 'member', workspaceAction: 'company.claims.draft' },
  { method: 'POST', saasPath: 'companies/:companyId/seller-documents/:documentId/claim-drafts', enginePath: '/companies/:companyId/seller-documents/:documentId/claim-drafts', access: 'member', workspaceAction: 'company.claims.draft' },
  { method: 'GET', saasPath: 'companies', enginePath: '/companies', access: 'member' },
  { method: 'GET', saasPath: 'companies/:companyId', enginePath: '/companies/:companyId', access: 'member' },
  { method: 'GET', saasPath: 'companies/:companyId/completeness', enginePath: '/companies/:companyId/completeness', access: 'member' },
  { method: 'GET', saasPath: 'companies/:companyId/understanding-preview', enginePath: '/companies/:companyId/understanding-preview', access: 'member' },
  { method: 'POST', saasPath: 'companies/:companyId/confirm', enginePath: '/companies/:companyId/confirm', access: 'admin', workspaceAction: 'company.manage' },
  { method: 'GET', saasPath: 'companies/:companyId/market-recommendations', enginePath: '/companies/:companyId/market-recommendations', access: 'member' },
  { method: 'GET', saasPath: 'companies/:companyId/offerings', enginePath: '/companies/:companyId/offerings', access: 'member' },
  { method: 'GET', saasPath: 'companies/:companyId/claims', enginePath: '/companies/:companyId/claims', access: 'member' },
  { method: 'GET', saasPath: 'companies/:companyId/claims/groups', enginePath: '/companies/:companyId/claims/groups', access: 'member' },
  { method: 'POST', saasPath: 'companies/:companyId/claims', enginePath: '/companies/:companyId/claims', access: 'member', workspaceAction: 'company.claims.draft' },
  { method: 'POST', saasPath: 'claims/:claimId/approve', enginePath: '/claims/:claimId/approve', access: 'admin', workspaceAction: 'company.claims.review' },
  { method: 'POST', saasPath: 'claims/:claimId/reject', enginePath: '/claims/:claimId/reject', access: 'admin', workspaceAction: 'company.claims.review' },
  { method: 'POST', saasPath: 'claims/:claimId/revoke', enginePath: '/claims/:claimId/revoke', access: 'admin', workspaceAction: 'company.claims.review' },
  { method: 'GET', saasPath: 'companies/:companyId/conflicts', enginePath: '/companies/:companyId/conflicts', access: 'member' },
  { method: 'POST', saasPath: 'conflicts/:conflictId/resolve', enginePath: '/conflicts/:conflictId/resolve', access: 'admin', workspaceAction: 'company.claims.review' },
  // Wave 1：公司触发信号与法人实体核验外链（只读，scope acquisition:read）
  { method: 'GET', saasPath: 'companies/:companyId/signals', enginePath: '/companies/:companyId/signals', access: 'member' },
  { method: 'GET', saasPath: 'companies/:companyId/legal-links', enginePath: '/companies/:companyId/legal-links', access: 'member' },

  { method: 'GET', saasPath: 'companies/:companyId/market-candidate-sets/latest', enginePath: '/companies/:companyId/market-candidate-sets/latest', access: 'member' },
  { method: 'GET', saasPath: 'market-candidate-sets/:setId', enginePath: '/market-candidate-sets/:setId', access: 'member' },
  { method: 'GET', saasPath: 'market-candidate-sets/:setId/revisions', enginePath: '/market-candidate-sets/:setId/revisions', access: 'member' },
  { method: 'GET', saasPath: 'market-candidate-sets/:setId/revisions/:revision', enginePath: '/market-candidate-sets/:setId/revisions/:revision', access: 'member' },
  { method: 'POST', saasPath: 'market-candidate-sets/:setId/candidates/:candidateId/feedback', enginePath: '/market-candidate-sets/:setId/candidates/:candidateId/feedback', access: 'member' },
  { method: 'POST', saasPath: 'companies/:companyId/market-candidate-generations', enginePath: '/companies/:companyId/market-candidate-generations', access: 'member' },
  { method: 'POST', saasPath: 'companies/:companyId/market-candidate-generations/preview', enginePath: '/companies/:companyId/market-candidate-generations/preview', access: 'member', timeoutMs: 240_000 },
  { method: 'GET', saasPath: 'market-candidate-generations/:generationId', enginePath: '/market-candidate-generations/:generationId', access: 'member' },
  { method: 'POST', saasPath: 'market-candidate-generations/:generationId/execute', enginePath: '/market-candidate-generations/:generationId/execute', access: 'member', timeoutMs: 240_000 },
  { method: 'POST', saasPath: 'market-candidate-generations/:generationId/recover', enginePath: '/market-candidate-generations/:generationId/recover', access: 'member' },

  // ── 模块 04 ICP 与发现 ──
  { method: 'GET', saasPath: 'vertical-packs', enginePath: '/vertical-packs', access: 'member' },
  { method: 'POST', saasPath: 'companies/:companyId/icps', enginePath: '/companies/:companyId/icps', access: 'member', timeoutMs: 240_000 },
  { method: 'GET', saasPath: 'icps', enginePath: '/icps', access: 'member' },
  { method: 'GET', saasPath: 'icps/:icpId', enginePath: '/icps/:icpId', access: 'member' },
  { method: 'PATCH', saasPath: 'icps/:icpId', enginePath: '/icps/:icpId', access: 'member' },
  { method: 'POST', saasPath: 'icps/:icpId/activate', enginePath: '/icps/:icpId/activate', access: 'member' },
  { method: 'POST', saasPath: 'icps/:icpId/rules', enginePath: '/icps/:icpId/rules', access: 'member' },
  { method: 'PATCH', saasPath: 'icp-rules/:ruleId', enginePath: '/icp-rules/:ruleId', access: 'member' },
  { method: 'DELETE', saasPath: 'icp-rules/:ruleId', enginePath: '/icp-rules/:ruleId', access: 'admin' },
  { method: 'POST', saasPath: 'icps/:icpId/backtests', enginePath: '/icps/:icpId/backtests', access: 'member' },
  { method: 'GET', saasPath: 'icps/:icpId/backtests', enginePath: '/icps/:icpId/backtests', access: 'member' },
  { method: 'POST', saasPath: 'icps/:icpId/query-plans', enginePath: '/icps/:icpId/query-plans', access: 'member', timeoutMs: 240_000 },
  { method: 'GET', saasPath: 'icps/:icpId/query-plans', enginePath: '/icps/:icpId/query-plans', access: 'member' },
  { method: 'GET', saasPath: 'query-plans/:planId/confirmation-preview', enginePath: '/query-plans/:planId/confirmation-preview', access: 'member', confirmation: true },
  { method: 'POST', saasPath: 'query-plans/:planId/confirmations', enginePath: '/query-plans/:planId/confirmations', access: 'member', confirmation: true },
  { method: 'GET', saasPath: 'query-plans/:planId/confirmation-attempts/:attemptId', enginePath: '/query-plans/:planId/confirmation-attempts/:attemptId', access: 'member', confirmation: true },
  { method: 'POST', saasPath: 'query-plans/:planId/confirm', enginePath: '/query-plans/:planId/confirm', access: 'member' },
  { method: 'POST', saasPath: 'query-plans/:planId/execute', enginePath: '/query-plans/:planId/execute', access: 'member' },
  { method: 'GET', saasPath: 'discovery-runs/:runId', enginePath: '/discovery-runs/:runId', access: 'member' },
  { method: 'POST', saasPath: 'discovery-runs/:runId/cancel', enginePath: '/discovery-runs/:runId/cancel', access: 'member' },
  { method: 'GET', saasPath: 'discovery-runs/:runId/events', enginePath: '/discovery-runs/:runId/events', access: 'member' },
  { method: 'GET', saasPath: 'discovery-runs/:runId/jobs', enginePath: '/discovery-runs/:runId/jobs', access: 'member' },
  { method: 'GET', saasPath: 'discovery-runs/:runId/streaming-progress', enginePath: '/discovery-runs/:runId/streaming-progress', access: 'member' },
  { method: 'GET', saasPath: 'discovery-runs/:runId/result-view', enginePath: '/discovery-runs/:runId/result-view', access: 'member' },
  // ── 模块 04 线索工作台 ──
  { method: 'POST', saasPath: 'icps/:icpId/qualify', enginePath: '/icps/:icpId/qualify', access: 'member' },
  // Wave 1：存量线索重判（OpenAPI 声明 acquisition:write）
  { method: 'POST', saasPath: 'icps/:icpId/rejudge', enginePath: '/icps/:icpId/rejudge', access: 'member' },
  // M2 反馈闭环：聚合与建议卡（只读）+ 幂等重算 + Phase 3B 结构化反馈学习与摘要。
  { method: 'GET', saasPath: 'icps/:icpId/feedback', enginePath: '/icps/:icpId/feedback', access: 'member' },
  { method: 'POST', saasPath: 'icps/:icpId/feedback/recompute', enginePath: '/icps/:icpId/feedback/recompute', access: 'member' },
  { method: 'POST', saasPath: 'icps/:icpId/feedback/record', enginePath: '/icps/:icpId/feedback/record', access: 'member' },
  { method: 'GET', saasPath: 'icps/:icpId/feedback/summary', enginePath: '/icps/:icpId/feedback/summary', access: 'member' },
  { method: 'GET', saasPath: 'leads', enginePath: '/leads', access: 'member' },
  { method: 'GET', saasPath: 'icps/:icpId/lead-queues', enginePath: '/icps/:icpId/lead-queues', access: 'member' },
  { method: 'GET', saasPath: 'leads/:leadId/package', enginePath: '/leads/:leadId/package', access: 'member' },
  { method: 'POST', saasPath: 'leads/:leadId/outcomes', enginePath: '/leads/:leadId/outcomes', access: 'member' },
  { method: 'GET', saasPath: 'leads/:leadId/outreach-drafts', enginePath: '/leads/:leadId/outreach-drafts', access: 'member' },
  { method: 'POST', saasPath: 'leads/:leadId/outreach-drafts', enginePath: '/leads/:leadId/outreach-drafts', access: 'member', timeoutMs: 240_000 },
  { method: 'POST', saasPath: 'leads/:leadId/outreach-drafts/preview', enginePath: '/leads/:leadId/outreach-drafts/preview', access: 'member', timeoutMs: 240_000 },
  { method: 'POST', saasPath: 'leads/:leadId/accept', enginePath: '/leads/:leadId/accept', access: 'member' },
  { method: 'POST', saasPath: 'leads/:leadId/reject', enginePath: '/leads/:leadId/reject', access: 'member' },
  { method: 'POST', saasPath: 'leads/:leadId/sanctions-review', enginePath: '/leads/:leadId/sanctions-review', access: 'admin' },

  // ── 模块 03 知识视图 ──
  { method: 'GET', saasPath: 'canonical-companies', enginePath: '/canonical-companies', access: 'member' },
  // 决策人（联系人挖掘 M4）：引擎这些端点要求 compliance:manage + contact-discovery:read,
  // 两个 scope 都只映射给 saas-admin(见 deploy/engine-integration.md 的 role map)。
  // 部署侧 scope 未就绪时这些路由按「授权对接未就绪」502 降级。
  { method: 'GET', saasPath: 'canonical-companies/:id', enginePath: '/canonical-companies/:id', access: 'admin' },
  { method: 'POST', saasPath: 'canonical-companies/:id/published-numbers/:numberId/assign-contact', enginePath: '/canonical-companies/:id/published-numbers/:numberId/assign-contact', access: 'admin' },
  { method: 'POST', saasPath: 'canonical-companies/:id/discover-contacts', enginePath: '/canonical-companies/:id/discover-contacts', access: 'admin', timeoutMs: 240_000, complianceInject: true },
  { method: 'POST', saasPath: 'canonical-companies/:id/enrich-contacts', enginePath: '/canonical-companies/:id/enrich-contacts', access: 'admin', timeoutMs: 240_000, complianceInject: true },
  // 联系人补强结果与质量事实（Batch 1.6 / Track 3B）：
  // GET 需 acquisition:read + contact-discovery:read，recover 需 acquisition:write + contact-discovery:read + compliance:manage；
  // 均仅映射给 saas-admin，且不做合法依据注入。
  { method: 'GET', saasPath: 'canonical-companies/:id/contact-enrichment-results', enginePath: '/canonical-companies/:id/contact-enrichment-results', access: 'admin' },
  { method: 'GET', saasPath: 'canonical-companies/:id/contact-enrichment-results/:operationRef', enginePath: '/canonical-companies/:id/contact-enrichment-results/:operationRef', access: 'admin' },
  { method: 'POST', saasPath: 'canonical-companies/:id/contact-enrichment-results/:operationRef/recover', enginePath: '/canonical-companies/:id/contact-enrichment-results/:operationRef/recover', access: 'admin' },
  { method: 'GET', saasPath: 'canonical-companies/:id/contact-enrichment-quality-facts', enginePath: '/canonical-companies/:id/contact-enrichment-quality-facts', access: 'admin' },
  { method: 'GET', saasPath: 'canonical-companies/:id/contact-enrichment-quality-facts/:operationRef', enginePath: '/canonical-companies/:id/contact-enrichment-quality-facts/:operationRef', access: 'admin' },
  { method: 'POST', saasPath: 'canonical-companies/:id/guess-emails', enginePath: '/canonical-companies/:id/guess-emails', access: 'admin', timeoutMs: 240_000, complianceInject: true },
  { method: 'POST', saasPath: 'contact-points/:pointId/verify', enginePath: '/contact-points/:pointId/verify', access: 'admin', timeoutMs: 120_000, complianceInject: true },

  // ── 工作空间级渠道禁联（精简个人级合规；要求 compliance:manage，仅 saas-admin）──
  { method: 'POST', saasPath: 'outreach/dnc/workspace/suppress', enginePath: '/outreach/dnc/workspace/suppress', access: 'admin' },
  { method: 'POST', saasPath: 'outreach/dnc/workspace/revoke', enginePath: '/outreach/dnc/workspace/revoke', access: 'admin' },
  { method: 'GET', saasPath: 'outreach/dnc/workspace/suppressions', enginePath: '/outreach/dnc/workspace/suppressions', access: 'admin' },
  { method: 'POST', saasPath: 'outreach/dnc/workspace/check-channels', enginePath: '/outreach/dnc/workspace/check-channels', access: 'admin' },

  // ── 周报与多通道作战清表(D10/D11 / Batch 1.4-C；ReportController 要求 acquisition:read + acquisition:export，仅 saas-admin)──
  { method: 'GET', saasPath: 'reports/weekly', enginePath: '/reports/weekly', access: 'admin' },
  { method: 'GET', saasPath: 'reports/battle-csv', enginePath: '/reports/battle-csv', access: 'admin' },

  // ── 判定复核队列(引擎 P3 J17;scope acquisition:review / acquisition:read)──
  // 两个 scope 都映射给 saas-admin 与 saas-member,队列与裁决对成员开放
  // (与 leads accept/reject 的裁决面同一授权口径)。
  { method: 'GET', saasPath: 'judgment-reviews', enginePath: '/judgment-reviews', access: 'member' },
  { method: 'POST', saasPath: 'judgment-reviews/:id/claim', enginePath: '/judgment-reviews/:id/claim', access: 'member' },
  { method: 'POST', saasPath: 'judgment-reviews/:id/resolve', enginePath: '/judgment-reviews/:id/resolve', access: 'member' },
  // 统计必须先于 :id 注册:BFF 按表顺序匹配,否则 GET /judgments/stats 会被当成判定明细。
  { method: 'GET', saasPath: 'judgments/stats', enginePath: '/judgments/stats', access: 'member' },
  { method: 'GET', saasPath: 'judgments/:id', enginePath: '/judgments/:id', access: 'member' },

  // ── 度量(ch01 PR-04;只读,scope acquisition:read,成员可用)──
  { method: 'GET', saasPath: 'metrics/vric', enginePath: '/metrics/vric', access: 'member' },
  { method: 'GET', saasPath: 'metrics/catalog', enginePath: '/metrics/catalog', access: 'member' },
  { method: 'GET', saasPath: 'metrics/observations', enginePath: '/metrics/observations', access: 'member' },
  { method: 'GET', saasPath: 'metrics/rollups', enginePath: '/metrics/rollups', access: 'member' },
  { method: 'GET', saasPath: 'metrics/source-yield', enginePath: '/metrics/source-yield', access: 'member' },
];

export interface EngineRequestOptions {
  /** 引擎是否已支持 discover-contacts 的 attemptId。默认关闭，兼容未升级的引擎镜像。 */
  readonly discoverAttemptId?: boolean;
  /** 引擎是否已支持重试 attempt 维度（`ENGINE_RETRY_ATTEMPT_ID_ENABLED`，P1）。默认关闭时
   *  三类写路由（ICP 生成 / 查询计划生成 / 计划执行）的 attemptId 会从转发体里剥离。 */
  readonly writeAttemptId?: boolean;
  /** 已部署支持厂家证明的引擎后才启用；请求仍须显式携带已知版本。 */
  readonly manufacturerNetwork?: boolean;
  /** Only while validating a saved receipt. Allocation must still reject historical limits. */
  readonly historicalReplay?: boolean;
}

/** P1 attempt 维度覆盖的三类写路由（引擎 #791 起接受可选 body.attemptId）。 */
const WRITE_ATTEMPT_ENGINE_PATHS: ReadonlySet<string> = new Set([
  '/companies/:companyId/icps',
  '/icps/:icpId/query-plans',
  '/query-plans/:planId/execute',
]);

function writeAttemptBody(
  body: unknown,
  options: EngineRequestOptions,
): { readonly body?: { readonly attemptId: string } } {
  if (!options.writeAttemptId) return {};
  const attemptId = (body as { attemptId?: unknown } | null)?.attemptId;
  if (typeof attemptId !== 'string' || attemptId.length === 0) return {};
  return { body: { attemptId } };
}

/** 已部署合同中明确支持的采集版本；未知值不能静默降级。 */
export type ManufacturerNetworkRevision = NonNullable<
  components['schemas']['ExecuteQueryPlanDto']['manufacturerNetworkRevision']
>;

export function isManufacturerNetworkRevision(value: unknown): value is ManufacturerNetworkRevision {
  return value === 'manufacturer-network/v1' || value === 'manufacturer-network/v2';
}

export function deliveryOptions(input: Record<string, unknown>) {
  if (!validDeliveryOptions(input)) throw new Error('DELIVERY_TARGET_INVALID');
  const { deliveryMode, mandateVersion } = input as CanonicalExecuteBody;
  return {
    ...(deliveryMode === undefined ? {} : { deliveryMode }),
    ...(mandateVersion === undefined ? {} : { mandateVersion }),
  };
}

/** 规范化 execute 请求字段，供实际发单与 TaskRun 请求指纹使用。 */
type CanonicalExecuteBody = Pick<components['schemas']['ExecuteQueryPlanDto'],
  'attemptId' | 'manufacturerNetworkRevision' | 'deliveryTarget' | 'resumeRunId' | 'deliveryMode' | 'mandateVersion'>;

export function canonicalExecuteBody(body: unknown, options: EngineRequestOptions = {}): CanonicalExecuteBody {
  const input = body && typeof body === 'object' && !Array.isArray(body)
    ? body as Record<string, unknown> : {};
  const value = input.manufacturerNetworkRevision;
  if (value !== undefined && !isManufacturerNetworkRevision(value)) {
    throw new Error('MANUFACTURER_NETWORK_REVISION_INVALID');
  }
  if (value !== undefined && !options.manufacturerNetwork) {
    throw new Error('MANUFACTURER_NETWORK_NOT_AVAILABLE');
  }
  const deliveryTarget = input.deliveryTarget;
  if (deliveryTarget !== undefined && !isDiscoveryDeliveryTarget(deliveryTarget)
      && !(options.historicalReplay && deliveryTarget === 1000)) {
    throw new Error('DELIVERY_TARGET_INVALID');
  }
  const resumeRunId = input.resumeRunId;
  if (resumeRunId !== undefined && (typeof resumeRunId !== 'string' || !UUID.test(resumeRunId))) {
    throw new Error('RESUME_RUN_ID_INVALID');
  }
  return {
    ...writeAttemptBody(body, { ...options, writeAttemptId: options.writeAttemptId || isManufacturerNetworkRevision(value) }).body,
    ...(isManufacturerNetworkRevision(value) ? { manufacturerNetworkRevision: value } : {}),
    ...(deliveryTarget === undefined ? {} : { deliveryTarget }),
    ...(resumeRunId === undefined ? {} : { resumeRunId }),
    ...deliveryOptions(input),
  };
}

/**
 * 平台级合法依据引用（2026-11-04 产品负责人决定：取消租户声明）。
 *
 * 平台以 OWNER-DECISION-2026-10-11 的 LIA 口径统一覆盖所有租户的联系人操作，
 * 与引擎 run 内联系人阶段使用的 interim LIA 同一引用。引擎请求级字段与校验不变，
 * 因此随时可恢复「租户声明」模式（历史声明只读留存，见 ComplianceDeclarationService.history）。
 * 文本由产品负责人签字，见 docs/technical/platform-lia-and-privacy-placeholder.md。
 */
export const PLATFORM_LAWFUL_BASIS = Object.freeze({
  basis: 'legitimate_interest',
  ref: 'OWNER-DECISION-2026-10-11',
  note: 'platform LIA (OWNER-DECISION-2026-10-11); tenant declarations retired 2026-11-04',
});

/**
 * 请求未显式携带 lawfulBasis 时，注入平台级合法依据引用。
 * 显式携带（per-call override）时不覆盖。
 */
export function injectPlatformLawfulBasis(body: unknown): unknown {
  if (body && typeof body === 'object' && (body as Record<string, unknown>).lawfulBasis) return body;
  return {
    ...(typeof body === 'object' && body ? body : {}),
    lawfulBasis: PLATFORM_LAWFUL_BASIS.basis,
    lawfulBasisRef: PLATFORM_LAWFUL_BASIS.ref,
    lawfulBasisNote: PLATFORM_LAWFUL_BASIS.note,
  };
}

/**
 * 引擎未升级时的转发体兼容层：从 discover-contacts 请求体里移除 attemptId，
 * 避免旧 DTO 因未知字段拒绝（SaaS 前端总是发送该幂等键）。
 */
export function engineRequestBody(
  route: BffRoute,
  body: unknown,
  options: EngineRequestOptions = {},
): unknown {
  // The tenant lead workbench uses this entry point for acquisition rejections.
  // Outreach results must carry provenance through the outreach relay.
  if (route.enginePath === '/icps/:icpId/feedback/record') {
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        !Object.hasOwn(body, 'outcome') || (body as { outcome: unknown }).outcome !== 'rejected') {
      throw new Error('ICP_FEEDBACK_REJECTION_ONLY');
    }
  }
  const explicitManufacturer = route.enginePath === '/query-plans/:planId/execute'
    && canonicalExecuteBody(body, options).manufacturerNetworkRevision !== undefined;
  // 旧引擎镜像不认识 attemptId：未升级前从转发体里剥离，保持 requestSha256 与 DTO 校验兼容。
  // discover-contacts 由其专用开关控制；三类写路由由 `writeAttemptId`（P1）控制。
  const needsStrip =
    (route.enginePath === '/canonical-companies/:id/discover-contacts' && !options.discoverAttemptId) ||
    (WRITE_ATTEMPT_ENGINE_PATHS.has(route.enginePath) && !options.writeAttemptId && !explicitManufacturer);
  if (!needsStrip || !body || typeof body !== 'object' || Array.isArray(body)) {
    return body;
  }
  return Object.fromEntries(
    Object.entries(body as Record<string, unknown>).filter(([key]) => key !== 'attemptId'),
  );
}
