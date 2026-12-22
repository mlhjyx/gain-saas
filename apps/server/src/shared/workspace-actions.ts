export type WorkspaceRole = 'admin' | 'member';

/**
 * 卖家资料与档案协作的成员动作（与 BFF_ROUTES access:'member' 一一对齐）：
 * 成员可上传卖家资料、基于资料/档案起草待审事实并提交建档或档案修改建议，
 * 不得直接建档、修改/确认正式档案、删改/重解析正式资料或审批核心声明。
 */
export const SELLER_MEMBER_ACTIONS = Object.freeze([
  'company.suggest',
  'company.materials.upload',
  'company.claims.draft',
] as const);

/** 卖家正式档案、资料管理与核心声明审批的管理员动作（与 BFF_ROUTES access:'admin' 一一对齐）。 */
export const SELLER_ADMIN_ACTIONS = Object.freeze([
  'company.manage',
  'company.materials.manage',
  'company.claims.review',
  'onboarding.complete',
] as const);

export type SellerMemberAction = (typeof SELLER_MEMBER_ACTIONS)[number];
export type SellerAdminAction = (typeof SELLER_ADMIN_ACTIONS)[number];
export type SellerAction = SellerMemberAction | SellerAdminAction;

export const ALLOWED_ACTIONS = Object.freeze({
  admin: Object.freeze([
    'workspace.rename',
    'workspace.leave',
    'members.manage',
    'company.manage',
    'company.suggest',
    'company.materials.upload',
    'company.materials.manage',
    'company.claims.draft',
    'company.claims.review',
    'acquisition.run',
    'leads.review',
    'qgo.manage',
    't0.outreach',
    'reports.weekly.member',
    'campaigns.view',
    'campaigns.draft',
    'campaigns.manage',
    'campaigns.approve',
    'outreach.view',
    'outreach.draft',
    'outreach.manage',
    'outreach.approve',
    'outreach.send',
    'outreach.warmup.view',
    'settings.manage',
    'audit.view',
    'onboarding.complete',
  ] as const),
  member: Object.freeze([
    'workspace.leave',
    'company.suggest',
    'company.materials.upload',
    'company.claims.draft',
    'acquisition.run',
    'leads.review',
    'qgo.manage',
    't0.outreach',
    'reports.weekly.member',
    'campaigns.view',
    'outreach.view',
    'outreach.draft',
  ] as const),
} satisfies Record<WorkspaceRole, readonly string[]>);

export type WorkspaceAction = (typeof ALLOWED_ACTIONS)[WorkspaceRole][number];

export function allowedActionsForRole(role: string): WorkspaceAction[] {
  if (role === 'admin') return [...ALLOWED_ACTIONS.admin];
  if (role === 'member') return [...ALLOWED_ACTIONS.member];
  return [];
}

export const DEFAULT_STORAGE_QUOTA = Object.freeze({
  maxDocumentsPerWorkspace: 500,
  maxDocumentsPerCompany: 200,
  maxBytesPerWorkspace: 2_147_483_648n,
  maxExportsPerDay: 10,
});
