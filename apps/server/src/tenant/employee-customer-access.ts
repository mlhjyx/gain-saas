import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { HttpException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import type { AppConfig } from '../config/configuration.js';
import { followupDeliveryInput, followupRecord } from '../followup/delivery-projection.js';
import { employeeCustomerSchemaReady, type PrismaService } from '../shared/prisma.service.js';
import { currentShares, sharedRead, type SharedRead } from './employee-shared-reads.js';

type Tx = Prisma.TransactionClient;
const status = {
  VALIDATION_ERROR: 400,
  AUTH_REQUIRED: 401,
  CUSTOMER_ACTION_DENIED: 403,
  COMPANY_ACCESS_PENDING: 403,
  NOT_FOUND: 404,
  CUSTOMER_VIEW_CHANGED: 409,
  CUSTOMER_CONTRACT_MISMATCH: 502,
  CUSTOMER_READ_UNAVAILABLE: 503,
} as const;
export type CustomerCode = keyof typeof status;
export class CustomerReadError extends HttpException {
  constructor(readonly reason: CustomerCode) {
    super({ error: { code: reason } }, status[reason]);
  }
}
export function rejectCustomer(code: CustomerCode): never {
  throw new CustomerReadError(code);
}
export function digestCustomer(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}
export const customerId = z.uuid().refine((v) => v === v.toLowerCase());
export const customerHex = z.string().regex(/^[a-f0-9]{64}$/u);
const version = z.number().int().positive();
const ownerTarget = z.strictObject({
  leadId: customerId,
  icpId: customerId,
  buyerCompanyId: customerId,
  engagementId: customerId,
  engagementVersion: version,
});
const deliveryTarget = ownerTarget.extend({
  deliveryId: customerId,
  qualifiedLeadId: customerId,
  qualificationEventId: customerId,
  contactRevision: version.nullable(),
  contactSetDigest: customerHex,
});
const pointTarget = deliveryTarget.extend({ contactId: customerId, contactPointId: customerId });
const avatarTarget = pointTarget.extend({ avatarVersion: customerId });
const actionSchema = z.enum([
  'query',
  'detail',
  'delivery',
  'candidates',
  'avatars',
  'avatar',
  'legacy-handoff',
  'company-check',
  'verify',
]);
export type ReadAction = z.infer<typeof actionSchema>;
export type AvatarPurpose = 'employee.customer' | 'legacy.assigned-avatar';
export type ReadPurpose = AvatarPurpose | 'legacy.assigned-draft';
type Target =
  | z.infer<typeof ownerTarget>
  | z.infer<typeof deliveryTarget>
  | z.infer<typeof pointTarget>
  | z.infer<typeof avatarTarget>;
export const customerClaimSchema = z
  .strictObject({
    v: z.literal(1),
    actorKind: z.literal('employee'),
    enterpriseId: customerId.nullable(),
    membershipId: customerId,
    sessionRef: customerId,
    authorityRef: customerHex,
    action: actionSchema,
    purpose: z.enum(['employee.customer', 'legacy.assigned-draft', 'legacy.assigned-avatar']),
    fieldProfile: actionSchema,
    requestId: customerId,
    issuedAt: version,
    requestDigest: customerHex,
    target: z.union([ownerTarget, deliveryTarget, pointTarget, avatarTarget]).optional(),
  })
  .refine((c) => {
    const employee = c.purpose === 'employee.customer';
    if (employee && !c.enterpriseId) return false;
    const actions = employee
      ? ['query', 'detail', 'delivery', 'candidates', 'avatars', 'avatar']
      : c.purpose === 'legacy.assigned-avatar'
        ? ['avatars', 'avatar']
        : ['legacy-handoff', 'company-check', 'candidates', 'verify'];
    if (!actions.includes(c.action) || c.action !== c.fieldProfile) return false;
    if (c.action === 'query') return c.target === undefined;
    if (c.action === 'detail' || c.action === 'legacy-handoff') return ownerTarget.safeParse(c.target).success;
    if (c.action === 'verify') return pointTarget.safeParse(c.target).success;
    if (c.action === 'avatar') return avatarTarget.safeParse(c.target).success;
    return deliveryTarget.safeParse(c.target).success;
  });
export type CustomerClaim = z.infer<typeof customerClaimSchema>;
export const customerCheckSchema = z.strictObject({
  workspaceId: customerId,
  userId: customerId,
  exp: version,
  claim: customerClaimSchema,
});
export type CustomerCheck = z.infer<typeof customerCheckSchema>;
export type CustomerIntent = {
  purpose: ReadPurpose;
  action: ReadAction;
  leadId?: string;
  qualifiedLeadId?: string;
  engagementId?: string;
  contactId?: string;
  contactPointId?: string;
  avatarVersion?: string;
  expectedEmail?: string;
};
export type CustomerActor = {
  workspaceId: string;
  userId: string;
  jti?: string;
  exp?: number;
  initialExp?: number;
  role: 'admin' | 'member';
  senderActor?: unknown;
};
type Actor = Pick<CustomerActor, 'workspaceId' | 'userId'> & {
  jti?: string;
  exp: number;
  role?: string;
  sessionRef?: string;
};
type Principal = {
  enterpriseId: string | null;
  sessionRef: string;
  membershipId: string;
  role: string;
  position: string | null;
  deadline: Date;
  policy: boolean;
  activated: boolean;
  verified: boolean;
  continuity: string;
};
type Grant = { id: string; action: string; scope: 'enterprise' | 'self'; expiresAt: Date };
type Access = {
  identity: Principal;
  deadline: number;
  authorityRef: string;
  allCustomers: boolean;
  allDeliveries: boolean;
  maySeeDelivery: boolean;
  shared?: SharedRead;
  sharedOnly?: boolean;
};

export function isAvatarAction(action: ReadAction): action is 'avatars' | 'avatar' {
  return action === 'avatars' || action === 'avatar';
}

function isPersonalContactAction(action: ReadAction): boolean {
  return action === 'candidates' || action === 'verify' || isAvatarAction(action);
}

export function contactAvatarWorkspaceEnabled(
  config: Pick<AppConfig, 'CONTACT_AVATAR_ENABLED' | 'CONTACT_AVATAR_WORKSPACES'> | null | undefined,
  workspaceId: string,
): boolean {
  if (!config || !customerId.safeParse(workspaceId).success || config.CONTACT_AVATAR_ENABLED !== true) return false;
  return (
    Array.isArray(config.CONTACT_AVATAR_WORKSPACES) &&
    config.CONTACT_AVATAR_WORKSPACES.some(
      (id) => typeof id === 'string' && customerId.safeParse(id.trim().toLowerCase()).success && id.trim().toLowerCase() === workspaceId,
    )
  );
}

export function employeeAvatarWorkspaceEnabled(config: AppConfig, workspaceId: string): boolean {
  if (!contactAvatarWorkspaceEnabled(config, workspaceId)) return false;
  return (
    Array.isArray(config.CONTACT_AVATAR_EMPLOYEE_WORKSPACES) &&
    config.CONTACT_AVATAR_EMPLOYEE_WORKSPACES.some(
      (id) => typeof id === 'string' && customerId.safeParse(id.trim().toLowerCase()).success && id.trim().toLowerCase() === workspaceId,
    )
  );
}

export function employeeRouteEnabled(config: AppConfig, workspaceId: string, purpose: ReadPurpose) {
  const employee = config.EMPLOYEE_CUSTOMER_WORKSPACES?.includes(workspaceId) === true;
  const legacy = config.EMPLOYEE_ASSIGNED_DRAFT_WORKSPACES?.includes(workspaceId) === true;
  if (config.FOLLOWUP_ENGAGEMENTS_ENABLED !== true || employee === legacy) return false;
  if (purpose === 'legacy.assigned-draft') return legacy;
  if (purpose === 'legacy.assigned-avatar') return legacy && employeeAvatarWorkspaceEnabled(config, workspaceId);
  return employee && config.EMPLOYEE_CUSTOMER_READ_ENABLED === true;
}

export function employeeAvatarRouteEnabled(config: AppConfig, workspaceId: string, purpose: ReadPurpose) {
  if (purpose !== 'employee.customer' && purpose !== 'legacy.assigned-avatar') return false;
  return employeeRouteEnabled(config, workspaceId, purpose) && employeeAvatarWorkspaceEnabled(config, workspaceId);
}

export function customerRequestExpiry(tenant: CustomerActor): number {
  const { exp, initialExp = exp } = tenant;
  if (!exp || !initialExp || !Number.isSafeInteger(exp) || !Number.isSafeInteger(initialExp)) {
    rejectCustomer('AUTH_REQUIRED');
  }
  const deadline = Math.min(exp, initialExp);
  if (deadline * 1000 <= Date.now()) rejectCustomer('AUTH_REQUIRED');
  return deadline;
}

export function originalActor(tenant: CustomerActor): Actor {
  if (tenant.senderActor || !tenant.jti) rejectCustomer('AUTH_REQUIRED');
  return {
    workspaceId: tenant.workspaceId,
    userId: tenant.userId,
    role: tenant.role,
    jti: tenant.jti,
    exp: customerRequestExpiry(tenant),
  };
}

// The callback carries the session row ID, never the browser credential. Lock
// in the same order as suspension, then use fresh Read Committed statements.
async function principal(tx: Tx, who: Actor, legacy: boolean): Promise<Principal> {
  const { workspaceId: ws, userId: uid } = who;
  if (
    !Number.isSafeInteger(who.exp) ||
    who.exp * 1000 <= Date.now() ||
    !customerId.safeParse(ws).success ||
    !customerId.safeParse(uid).success ||
    (!who.jti && !who.sessionRef)
  )
    rejectCustomer('AUTH_REQUIRED');
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('enterprise-review-approval'))`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('workspace-membership'),hashtext(${ws}))`;
  const [member] = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT m.id FROM public.membership m
    JOIN public.users u ON u.id=m.user_id JOIN public.workspace w ON w.id=m.workspace_id
    WHERE m.workspace_id=${ws}::uuid AND m.user_id=${uid}::uuid AND m.status='active'
      AND u.status='active' AND w.status='ACTIVE' AND w.onboarding_completed_at IS NOT NULL
      AND w.onboarding_company_id IS NOT NULL AND public.app_can_login_workspace(m.user_id,m.workspace_id)
    FOR SHARE OF m,u,w`;
  if (!member) rejectCustomer('CUSTOMER_ACTION_DENIED');
  const [identity] = await tx.$queryRaw<Principal[]>`
    SELECT m.id AS "membershipId",m.role,m.position,e.id AS "enterpriseId",s.id AS "sessionRef",
      s.expires_at AT TIME ZONE 'UTC' AS deadline, e.verification_status='verified' AS verified,
      EXISTS (SELECT FROM public.workspace_employee_policy p WHERE p.workspace_id=w.id) AS policy,
      EXISTS (SELECT FROM public.enterprise_owner_activation a WHERE a.workspace_id=w.id) AS activated,
      jsonb_build_array(m.personal_authority_after,u.personal_authority_after,w.personal_authority_after,
        m.role,m.position,m.id,e.owner_membership_id,e.verification_status)::text AS continuity
    FROM public.session s
    JOIN public.workspace w ON w.id=s.workspace_id
    JOIN public.membership m ON m.workspace_id=w.id AND m.id=${member.id}::uuid
    JOIN public.users u ON u.id=m.user_id
    LEFT JOIN public.enterprise e ON e.workspace_id=w.id
    WHERE w.id=${ws}::uuid AND s.realm='tenant' AND s.subject_type='user' AND s.subject_id=${uid}
      AND ${who.sessionRef ? Prisma.sql`s.id=${who.sessionRef}::uuid` : Prisma.sql`s.jti=${who.jti!}`}
      AND s.revoked_at IS NULL AND s.expires_at AT TIME ZONE 'UTC'>clock_timestamp()
      AND ${who.exp}>extract(epoch FROM clock_timestamp())
      AND (m.personal_authority_after IS NULL OR s.created_at AT TIME ZONE 'UTC' > m.personal_authority_after)
      AND (u.personal_authority_after IS NULL OR s.created_at AT TIME ZONE 'UTC' > u.personal_authority_after)
      AND (w.personal_authority_after IS NULL OR s.created_at AT TIME ZONE 'UTC' > w.personal_authority_after)
      AND public.app_employee_undisputed() AND public.app_can_login_workspace(m.user_id,w.id)
    FOR SHARE OF s`;
  if (!identity || (who.role && who.role !== identity.role)) rejectCustomer('AUTH_REQUIRED');
  if (legacy) {
    if (
      identity.role !== 'member' ||
      identity.policy ||
      identity.activated ||
      (identity.enterpriseId !== null && !identity.verified)
    )
      rejectCustomer('CUSTOMER_ACTION_DENIED');
  } else if (!identity.policy || !identity.activated || !identity.verified || !identity.enterpriseId) {
    rejectCustomer('COMPANY_ACCESS_PENDING');
  }
  return identity;
}

export function employeeReadPrincipal(tx: Tx, who: CustomerActor) {
  return principal(tx, originalActor(who), false);
}

// An authenticated engine callback identifies the original session row.
// It cannot introduce a new browser credential or select a different tenant.
export function employeeResourcePrincipal(
  tx: Tx, who: Pick<Actor, 'workspaceId' | 'userId' | 'exp'> & { sessionRef: string },
) {
  return principal(tx, { workspaceId: who.workspaceId, userId: who.userId,
    exp: who.exp, sessionRef: who.sessionRef }, false);
}

async function access(tx: Tx, who: Actor, intent: CustomerIntent, config?: AppConfig): Promise<Access> {
  const allowedActions =
    intent.purpose === 'employee.customer'
      ? ['query', 'detail', 'delivery', 'candidates', 'avatars', 'avatar']
      : intent.purpose === 'legacy.assigned-avatar'
        ? ['avatars', 'avatar']
        : ['legacy-handoff', 'company-check', 'candidates', 'verify'];
  if (!allowedActions.includes(intent.action)) rejectCustomer('CUSTOMER_ACTION_DENIED');
  const legacy = intent.purpose !== 'employee.customer';
  const avatar = isAvatarAction(intent.action);
  const identity = await principal(tx, who, legacy);
  if (avatar && identity.role !== 'member') rejectCustomer('CUSTOMER_ACTION_DENIED');
  const deadline = Math.min(identity.deadline.getTime(), who.exp * 1000);
  const key = [identity.membershipId, identity.enterpriseId, identity.continuity, intent.purpose];
  if (legacy)
    return {
      identity,
      deadline,
      authorityRef: digestCustomer(key),
      allCustomers: false,
      allDeliveries: false,
      maySeeDelivery: true,
    };
  if (!(await employeeCustomerSchemaReady(tx))) rejectCustomer('CUSTOMER_READ_UNAVAILABLE');
  const grants = await tx.$queryRaw<Grant[]>`
    SELECT g.id,g.action,g.scope,g.expires_at AS "expiresAt"
    FROM public.app_employee_authority() a
    JOIN public.employee_customer_access g ON g.workspace_id=${who.workspaceId}::uuid
      AND g.membership_id=${identity.membershipId}::uuid
    JOIN public.membership m ON m.workspace_id=g.workspace_id AND m.id=g.membership_id
    JOIN public.users u ON u.id=m.user_id JOIN public.workspace w ON w.id=m.workspace_id
    WHERE a.owner_id IS NOT NULL AND a.seat_limit >= (
      SELECT count(*) FROM public.membership n WHERE n.workspace_id=g.workspace_id
        AND n.status NOT IN ('left','removed','departed','cancelled'))
      AND g.position=CASE WHEN a.owner_id=m.id THEN 'owner' ELSE m.position END
      AND ((m.role='admin' AND g.position IN ('owner','admin')) OR
           (m.role='member' AND g.position IN ('sales','supervisor')))
      AND (g.scope='self' OR (g.scope='enterprise' AND g.position IN ('owner','admin') AND g.action<>'contact.read'))
      AND g.revoked_at IS NULL AND g.issued_at<=clock_timestamp() AND g.expires_at>clock_timestamp()
      AND (m.personal_authority_after IS NULL OR g.issued_at>m.personal_authority_after)
      AND (u.personal_authority_after IS NULL OR g.issued_at>u.personal_authority_after)
      AND (w.personal_authority_after IS NULL OR g.issued_at>w.personal_authority_after)
      AND NOT EXISTS (SELECT FROM public.employee_operation o WHERE o.workspace_id=g.workspace_id
        AND o.membership_id=m.id AND o.action IN ('pause','resume','assign') AND o.created_at>=g.issued_at)
      -- A replacement decision must not silently re-enable an old device.
      -- Initial grants may still be issued after login. Only an intervening
      -- revocation of the SAME action requires a fresh login.
      AND NOT EXISTS (
        SELECT FROM public.employee_customer_access prior
        JOIN public.session original ON original.id=${identity.sessionRef}::uuid
        WHERE prior.workspace_id=g.workspace_id AND prior.membership_id=g.membership_id
          AND prior.action=g.action AND prior.revoked_at >= original.created_at AT TIME ZONE 'UTC')
    ORDER BY g.action,g.id`;
  const read = grants.find((g) => g.action === 'customer.read');
  const delivery = grants.find((g) => g.action === 'delivery.read');
  const personal = grants.find((g) => g.action === 'contact.read');
  const needsPersonal = intent.action === 'candidates' || avatar;
  const needsDelivery = intent.action === 'delivery' || needsPersonal;
  // A shared customer is an approved summary for a particular delivery.
  // This path must never participate in a contact, delivery, avatar or draft decision.
  const shared = intent.action === 'query' || intent.action === 'detail'
    ? await sharedRead(tx, config, who.workspaceId, identity.membershipId, 'customer.read',
      () => rejectCustomer('CUSTOMER_READ_UNAVAILABLE'))
    : undefined;
  if (
    (!read && !shared) ||
    (needsDelivery && !delivery) ||
    (needsPersonal && personal?.scope !== 'self') ||
    (avatar && (read?.scope !== 'self' || delivery?.scope !== 'self')) ||
    new Set(grants.map((g) => g.action)).size !== grants.length
  )
    rejectCustomer('CUSTOMER_ACTION_DENIED');
  const used = read ? [read] : [];
  if (read && delivery && intent.action !== 'query') used.push(delivery);
  if (personal && needsPersonal) used.push(personal);
  return {
    identity,
    deadline: Math.min(deadline, shared?.deadline ?? Infinity, ...used.map((g) => g.expiresAt.getTime())),
    authorityRef: digestCustomer([...key, used.map((g) => [g.id, g.action, g.scope]), ...(shared ? [shared.revision] : [])]),
    shared,
    sharedOnly: !read,
    allCustomers:
      read?.scope === 'enterprise' &&
      !needsPersonal &&
      (!needsDelivery || delivery?.scope === 'enterprise'),
    allDeliveries: !avatar && read?.scope === 'enterprise' && delivery?.scope === 'enterprise',
    maySeeDelivery: !!read && !!delivery,
  };
}

interface DeliveryRef {
  deliveryId: string;
  qualifiedLeadId: string;
  qualificationEventId: string;
  snapshotVersion: number;
  icpVersion: number;
  contactRevision: number | null;
  evidenceDigest: string | null;
  validUntil: string;
  deliveredAt: string;
}
type Relation = {
  leadId: string;
  buyerCompanyId: string;
  icpId: string;
  sellerBinding: 'exact' | 'resolveFromIcp';
  expectedSellerId: string | null;
};
type RecordRow = Relation &
  Partial<DeliveryRef> & {
    engagementId?: string;
    engagementVersion?: number;
    deliveries?: DeliveryRef[];
    contactIds?: string[];
    contactId?: string;
    contactPointId?: string;
  };
type Source = {
  leadId: string;
  buyerCompanyId: string;
  icpId: string;
  sellerId: string | null;
  engagementId: string;
  engagementVersion: number;
  ownerId: string;
  revision: string;
  deliveryId: string;
  qualifiedLeadId: string;
  qualificationEventId: string;
  snapshotVersion: number;
  icpVersion: number;
  contactRevision: number | null;
  evidenceDigest: string | null;
  validUntil: Date;
  deliveredAt: Date;
  snapshot: Prisma.JsonValue;
};
type Group = {
  relation: Relation;
  engagementId: string;
  engagementVersion: number;
  ownerId: string;
  deliveries: DeliveryRef[];
  versions: string[];
  companyName: string;
  domain: string | null;
  contacts: string[];
};

// Start at the recorded source, not at its active links. A new, unfiled
// source still constrains the seller. The last unlink leaves a source for
// review and cannot turn it back into a standalone engagement.
// Read no addresses here. Only a personal action needs projected contact IDs.
export function followupProjectBindings(workspaceId: string) {
  const wsId = Prisma.sql`${workspaceId}::uuid`;
  return Prisma.sql`
    WITH sources AS (
      SELECT s.workspace_id,s.id,d.engagement_id,s.delivery_id,s.seller_company_id,
             concat_ws('/',s.xmin,d.xmin) AS rv
      FROM public.purchase_source s
      JOIN public.followup_delivery d ON d.workspace_id=s.workspace_id AND d.id=s.delivery_id
      WHERE s.workspace_id=${wsId}
      UNION ALL
      SELECT s.workspace_id,s.id,t.engagement_id,NULL::uuid,s.seller_company_id,
             concat_ws('/',s.xmin,t.xmin)
      FROM public.purchase_source s
      JOIN public.followup_thread t ON t.workspace_id=s.workspace_id AND t.id=s.thread_id
      WHERE s.workspace_id=${wsId} AND s.origin='mail' AND t.claim_state='linked'
        AND t.engagement_id IS NOT NULL
    ), linked AS (
      SELECT s.*,l.project_id,l.xmin::text AS link_version,
        l.project_id IS NULL AND EXISTS (
          SELECT FROM public.purchase_link prior
          WHERE prior.workspace_id=s.workspace_id AND prior.source_id=s.id
        ) AS detached
      FROM sources s
      LEFT JOIN public.purchase_link l ON l.workspace_id=s.workspace_id AND l.source_id=s.id AND l.active
    ), projects AS (
      SELECT l.engagement_id, min(l.seller_company_id::text)::uuid AS seller_id,
        min(p.owner_membership_id::text)::uuid AS owner_id,
        bool_and(l.seller_company_id IS NOT NULL AND
          (l.project_id IS NULL OR (p.id IS NOT NULL AND p.owner_membership_id IS NOT NULL
            AND p.seller_company_id IS NOT NULL AND l.seller_company_id=p.seller_company_id)))
          AND count(DISTINCT l.seller_company_id)=1 AND count(DISTINCT p.owner_membership_id)<=1
          -- A linked mail thread constrains the entire engagement. If the
          -- last project goes away, wait for reclassification there too.
          AND NOT bool_or(l.detached AND l.delivery_id IS NULL)
          AND (count(l.project_id)>0 OR NOT bool_or(l.detached)) AS consistent,
        array_agg(l.delivery_id) FILTER (WHERE l.detached AND l.delivery_id IS NOT NULL) AS detached_deliveries,
        jsonb_agg(jsonb_build_array(l.id,p.id,p.version,l.rv,l.link_version,l.detached,p.xmin::text,last_event.id)
          ORDER BY p.id,l.id,l.delivery_id,l.rv) AS versions
      FROM linked l
      LEFT JOIN public.purchase_project p ON p.workspace_id=l.workspace_id AND p.id=l.project_id
      LEFT JOIN LATERAL (
        SELECT pe.id FROM public.purchase_event pe
        WHERE pe.workspace_id=l.workspace_id AND pe.project_id=l.project_id
          AND pe.kind IN ('handover_accept','handover_offer','handover_cancel')
        ORDER BY pe.version DESC NULLS LAST,pe.id DESC LIMIT 1
      ) last_event ON true
      GROUP BY l.engagement_id
    )`;
}

// Older event projections may lack a seller until a purchase source is
// established. Do not offer or issue a grant which cannot pass the reader.
export function shareableFollowups(workspaceId: string) {
  return Prisma.sql`
    ${followupProjectBindings(workspaceId)}
    SELECT f.id, f.state, f.owner_membership_id
    FROM public.followup_engagement f
    JOIN public.workspace w ON w.id=f.workspace_id
    LEFT JOIN projects p ON p.engagement_id=f.id
    WHERE f.workspace_id=${workspaceId}::uuid
      AND f.owner_membership_id IS NOT NULL
      AND f.state IN ('pending_contact','following_up','responded','opportunity')
      AND (f.hold_reason IS NULL OR f.hold_reason='live_qualification_required')
      AND coalesce(f.seller_company_id,p.seller_id)=w.onboarding_company_id
      AND (p.engagement_id IS NULL OR (p.consistent AND p.seller_id=w.onboarding_company_id
        AND p.detached_deliveries IS NULL AND (p.owner_id IS NULL OR p.owner_id=f.owner_membership_id)))
      AND (SELECT c.status FROM public.outreach_consent c
        WHERE c.workspace_id=f.workspace_id AND c.contact_ref=f.buyer_company_id AND c.channel='email'
        ORDER BY c.created_at DESC,c.id DESC LIMIT 1) IS DISTINCT FROM 'OPT_OUT'`;
}

async function visibleSources(tx: Tx, ws: string, access: Access, intent: CustomerIntent) {
  const personal = isPersonalContactAction(intent.action);
  const wsId = Prisma.sql`${ws}::uuid`;
  return tx.$queryRaw<Source[]>`
    ${followupProjectBindings(ws)}
    SELECT d.lead_id AS "leadId", f.buyer_company_id AS "buyerCompanyId", d.icp_id AS "icpId",
      coalesce(p.seller_id,f.seller_company_id) AS "sellerId", f.id AS "engagementId",
      f.version AS "engagementVersion",m.id AS "ownerId",
      concat_ws('/',f.xmin,d.xmin,q.xmin,m.xmin,u.xmin,p.versions) AS revision,
      d.id AS "deliveryId",d.qualified_lead_id AS "qualifiedLeadId",
      d.qualification_event_id AS "qualificationEventId",d.snapshot_version AS "snapshotVersion",
      d.icp_version AS "icpVersion",d.evidence_digest AS "evidenceDigest",
      d.contact_revision AS "contactRevision",d.valid_until AS "validUntil",d.created_at AS "deliveredAt",
      jsonb_build_object(
        'workspace_id',q.snapshot->'workspace_id','lead_id',q.snapshot->'lead_id','icp_id',q.snapshot->'icp_id',
        'company_ref',jsonb_build_object('canonical_company_id',q.snapshot#>'{company_ref,canonical_company_id}',
           'name',q.snapshot#>'{company_ref,name}','domain',q.snapshot#>'{company_ref,domain}'),
        'snapshot_version',q.snapshot->'snapshot_version','icp_version',q.snapshot->'icp_version',
        'evidence_digest',q.snapshot->'evidence_digest','valid_until',q.snapshot->'valid_until',
        'contact_refresh_revision',q.snapshot->'contact_refresh_revision',
        'contact_refs',${personal ? Prisma.sql`q.snapshot->'contact_refs'` : Prisma.sql`NULL::jsonb`}
      ) AS snapshot
    FROM public.followup_delivery d
    JOIN public.followup_engagement f ON f.workspace_id=d.workspace_id
      AND f.id=d.engagement_id AND f.product_line_id=d.icp_id
    JOIN public.membership m ON m.workspace_id=f.workspace_id AND m.id=f.owner_membership_id
    JOIN public.users u ON u.id=m.user_id
    JOIN public.qualified_lead q ON q.workspace_id=d.workspace_id AND q.id=d.qualified_lead_id
      AND q.event_id=d.qualification_event_id AND q.lead_id=d.lead_id::text
      AND (q.icp_id IS NULL OR q.icp_id=d.icp_id::text)
    LEFT JOIN projects p ON p.engagement_id=f.id
    WHERE d.workspace_id=${wsId} AND m.status='active' AND u.status='active'
      AND public.app_can_login_workspace(m.user_id,m.workspace_id)
      AND f.state IN ('pending_contact','following_up','responded','opportunity')
      AND (f.hold_reason IS NULL OR f.hold_reason='live_qualification_required')
      AND (p.engagement_id IS NULL OR (p.consistent AND (p.owner_id IS NULL OR p.owner_id=m.id)
        AND (p.detached_deliveries IS NULL OR d.id<>ALL(p.detached_deliveries))
        AND (f.seller_company_id IS NULL OR f.seller_company_id=p.seller_id)))
      ${access.allCustomers ? Prisma.empty : Prisma.sql`AND (
        ${access.sharedOnly ? Prisma.sql`false` : Prisma.sql`m.id=${access.identity.membershipId}::uuid`}
        ${access.shared ? Prisma.sql`OR EXISTS (SELECT FROM (${currentShares(access.shared)}) delegated
          WHERE delegated.resource_id=d.id AND delegated.owner_id=m.id)` : Prisma.empty}
      )`}
      ${intent.leadId ? Prisma.sql`AND d.lead_id=${intent.leadId}::uuid` : Prisma.empty}
      ${intent.qualifiedLeadId ? Prisma.sql`AND d.qualified_lead_id=${intent.qualifiedLeadId}::uuid` : Prisma.empty}
      AND d.valid_until>clock_timestamp() AND d.icp_version>0
      AND (d.snapshot_version=1 OR d.evidence_digest IS NOT NULL)
      AND (q.snapshot->>'redacted') IS DISTINCT FROM 'true'
      AND (q.snapshot->>'suppressed') IS DISTINCT FROM 'true'
      AND q.snapshot->>'suppression_state'='none'
      AND NOT EXISTS (
        SELECT FROM public.event_inbox i WHERE i.workspace_id=d.workspace_id
          AND i.aggregate_id=d.lead_id::text
          AND (i.event_id=d.qualification_event_id OR
            (i.type='LeadQualifiedContactsRefreshed' AND i.payload->>'qualification_event_id'=d.qualification_event_id))
          AND (i.projection_status IS DISTINCT FROM 'APPLIED' OR
            (i.type='LeadQualifiedContactsRefreshed' AND
            (d.contact_revision IS NULL OR jsonb_typeof(i.payload->'revision') IS DISTINCT FROM 'number'
              OR (i.payload->'revision')::text::numeric>d.contact_revision))))
      AND (SELECT c.status FROM public.outreach_consent c
        WHERE c.workspace_id=d.workspace_id AND c.contact_ref=f.buyer_company_id AND c.channel='email'
        ORDER BY c.created_at DESC,c.id DESC LIMIT 1) IS DISTINCT FROM 'OPT_OUT'
    ORDER BY d.lead_id,d.created_at,d.id`;
}

function groupSources(rows: Source[], intent: CustomerIntent, workspaceId: string) {
  const groups = new Map<string, Group>();
  const excluded = new Set<string>();
  for (const row of rows) {
    const {
      leadId,
      icpId,
      buyerCompanyId,
      ownerId,
      engagementId,
      engagementVersion,
      deliveryId,
      qualifiedLeadId,
      qualificationEventId,
      snapshotVersion,
      icpVersion,
      contactRevision,
      evidenceDigest,
      validUntil,
      deliveredAt,
      sellerId,
    } = row;
    const snapshot = followupRecord(row.snapshot);
    const parsed = followupDeliveryInput({
      workspaceId,
      id: qualifiedLeadId,
      eventId: qualificationEventId,
      leadId,
      icpId,
      createdAt: deliveredAt,
      snapshot: row.snapshot,
    });
    if (
      typeof parsed === 'string' ||
      parsed.buyerCompanyId !== buyerCompanyId ||
      parsed.icpVersion !== icpVersion ||
      parsed.snapshotVersion !== snapshotVersion ||
      parsed.contactRevision !== contactRevision ||
      parsed.evidenceDigest !== evidenceDigest ||
      parsed.validUntil?.getTime() !== validUntil.getTime() ||
      validUntil.getTime() <= Date.now()
    )
      continue;
    const first = groups.get(leadId);
    if (
      first &&
      (first.engagementId !== engagementId ||
        first.relation.expectedSellerId !== sellerId ||
        first.relation.buyerCompanyId !== buyerCompanyId ||
        first.relation.icpId !== icpId)
    ) {
      excluded.add(leadId);
      continue;
    }
    const company = followupRecord(snapshot?.company_ref);
    const group: Group = first ?? {
      relation: {
        leadId,
        icpId,
        buyerCompanyId,
        sellerBinding: sellerId ? 'exact' : 'resolveFromIcp',
        expectedSellerId: sellerId,
      },
      engagementId,
      engagementVersion,
      ownerId,
      deliveries: [],
      versions: [],
      contacts: [],
      companyName: typeof company?.name === 'string' ? company.name : '',
      domain: typeof company?.domain === 'string' ? company.domain : null,
    };
    if (isPersonalContactAction(intent.action)) {
      if (!Array.isArray(snapshot?.contact_refs)) continue;
      for (const item of snapshot.contact_refs) {
        const ref = followupRecord(item);
        if (
          !ref ||
          !customerId.safeParse(ref.contact_id).success ||
          ref.personal_data !== true ||
          typeof ref.has_verified_contact_point !== 'boolean'
        )
          rejectCustomer('CUSTOMER_READ_UNAVAILABLE');
        if (ref.has_verified_contact_point) group.contacts.push(String(ref.contact_id));
      }
      group.contacts = [...new Set(group.contacts)].sort();
    }
    group.versions.push(row.revision);
    group.deliveries.push({
      deliveryId,
      qualifiedLeadId,
      qualificationEventId,
      snapshotVersion,
      icpVersion,
      contactRevision,
      evidenceDigest,
      validUntil: validUntil.toISOString(),
      deliveredAt: deliveredAt.toISOString(),
    });
    groups.set(leadId, group);
  }
  for (const id of excluded) groups.delete(id);
  return groups;
}

export type CustomerDecision = {
  membershipId: string;
  enterpriseId: string | null;
  sessionRef: string;
  authorityRef: string;
  deadline: number;
  scopeVersion: string;
  target?: Target;
  rows: RecordRow[];
  groups: Map<string, Group>;
};

function materialize(group: Group, rights: Access, intent: CustomerIntent): { row: RecordRow; target?: Target } {
  if (intent.action === 'query') return { row: group.relation };
  const { engagementId, engagementVersion } = group;
  const { leadId, buyerCompanyId, icpId } = group.relation;
  const owner = { leadId, buyerCompanyId, icpId, engagementId, engagementVersion };
  if (intent.engagementId && intent.engagementId !== engagementId) rejectCustomer('NOT_FOUND');
  const row: RecordRow = { ...group.relation, engagementId, engagementVersion };
  if (intent.action === 'detail' || intent.action === 'legacy-handoff') {
    if (
      intent.action === 'detail' &&
      rights.maySeeDelivery &&
      (rights.allDeliveries || group.ownerId === rights.identity.membershipId)
    )
      row.deliveries = group.deliveries;
    return { row, target: owner };
  }
  const [delivery] = group.deliveries;
  if (!delivery || group.deliveries.length !== 1 || intent.qualifiedLeadId !== delivery.qualifiedLeadId) {
    rejectCustomer('NOT_FOUND');
  }
  const { deliveryId, qualifiedLeadId, qualificationEventId, contactRevision } = delivery;
  const base = { ...owner, deliveryId, qualifiedLeadId, qualificationEventId, contactRevision };
  if (intent.action === 'verify') {
    const { contactId, contactPointId } = intent;
    if (!contactId || !contactPointId || !group.contacts.includes(contactId)) rejectCustomer('NOT_FOUND');
    return {
      row: { ...row, ...delivery, contactId, contactPointId },
      target: { ...base, contactId, contactPointId, contactSetDigest: digestCustomer([contactId]) },
    };
  }
  if (intent.action === 'avatar') {
    const { contactId, contactPointId, avatarVersion } = intent;
    if (
      !contactId ||
      !contactPointId ||
      !avatarVersion ||
      !customerId.safeParse(avatarVersion).success ||
      !group.contacts.includes(contactId)
    )
      rejectCustomer('NOT_FOUND');
    return {
      row: { ...row, ...delivery, contactId, contactPointId },
      target: { ...base, contactId, contactPointId, contactSetDigest: digestCustomer([contactId]), avatarVersion },
    };
  }
  if (intent.action === 'candidates' || intent.action === 'avatars') row.contactIds = group.contacts;
  return {
    row: { ...row, ...delivery },
    target: { ...base, contactSetDigest: digestCustomer(row.contactIds ?? []) },
  };
}

async function decide(tx: Tx, who: Actor, intent: CustomerIntent, issue: boolean, config?: AppConfig) {
  const rights = await access(tx, who, intent, config);
  const { enterpriseId, membershipId, sessionRef } = rights.identity;
  const groups =
    issue && intent.action === 'query'
      ? new Map<string, Group>()
      : groupSources(await visibleSources(tx, who.workspaceId, rights, intent), intent, who.workspaceId);
  if (intent.action !== 'query' && (!intent.leadId || groups.size !== 1 || !groups.has(intent.leadId))) {
    rejectCustomer('NOT_FOUND');
  }
  const rows: RecordRow[] = [];
  const versions: unknown[] = [];
  let target: Target | undefined;
  let deadline = rights.deadline;
  for (const group of groups.values()) {
    const result = materialize(group, rights, intent);
    target = result.target;
    rows.push(result.row);
    versions.push([
      group.ownerId,
      group.engagementId,
      group.engagementVersion,
      group.versions,
      group.deliveries,
      ...(intent.action === 'avatar' ? [intent.avatarVersion] : []),
    ]);
    for (const delivery of group.deliveries) deadline = Math.min(deadline, Date.parse(delivery.validUntil));
  }
  if (!Number.isFinite(deadline) || deadline <= Date.now()) rejectCustomer('CUSTOMER_VIEW_CHANGED');
  const scopeVersion = digestCustomer([rights.authorityRef, rows, versions]);
  // A single resource is frozen from T1. The list is intentionally first
  // enumerated at T2; T4 re-evaluates the entire relation, including off-page rows.
  const authorityRef =
    intent.action === 'query' ? rights.authorityRef : digestCustomer([rights.authorityRef, scopeVersion]);
  return { enterpriseId, membershipId, sessionRef, authorityRef, deadline, scopeVersion, target, rows, groups };
}

export function assertCurrentRead(check: CustomerCheck, current: CustomerDecision) {
  const c = check.claim;
  if (
    current.enterpriseId !== c.enterpriseId ||
    current.membershipId !== c.membershipId ||
    current.sessionRef !== c.sessionRef ||
    current.authorityRef !== c.authorityRef ||
    !isDeepStrictEqual(current.target, c.target)
  )
    rejectCustomer('CUSTOMER_VIEW_CHANGED');
  const now = Date.now();
  if (
    c.issuedAt * 1000 > now ||
    check.exp <= c.issuedAt ||
    check.exp - c.issuedAt > 15 ||
    check.exp * 1000 <= now ||
    current.deadline <= now
  )
    rejectCustomer('AUTH_REQUIRED');
}

// Only an explicitly granted run summary may consume these internal links.
// Reuse the same qualified relations as the employee customer list. Never
// project names, channels or contact points into a run result request.
export async function runDeliveries(tx: Tx, config: AppConfig, who: Actor, icpId: string, sellerId: string) {
  if (!employeeRouteEnabled(config, who.workspaceId, 'employee.customer')) return null;
  try {
    const current = await decide(tx, who, { purpose: 'employee.customer', action: 'query' }, false, config);
    const rows = [...current.groups.values()].flatMap(({ relation, deliveries }) =>
      relation.icpId === icpId && (!relation.expectedSellerId || relation.expectedSellerId === sellerId)
        ? deliveries.map(ref => ({ ...ref, leadId: relation.leadId, buyerCompanyId: relation.buyerCompanyId, icpId }))
        : []);
    if (rows.length > 4096) rejectCustomer('CUSTOMER_READ_UNAVAILABLE');
    return { rows, deadline: current.deadline, revision: current.scopeVersion };
  } catch (error) {
    if (error instanceof CustomerReadError && error.reason === 'CUSTOMER_ACTION_DENIED') return null;
    throw error;
  }
}

function fromCheck(check: CustomerCheck) {
  const { claim, workspaceId, userId, exp } = check;
  const { action, purpose, target } = claim;
  const actor = { workspaceId, userId, exp, sessionRef: claim.sessionRef };
  const intent: CustomerIntent = {
    action,
    purpose,
    leadId: target?.leadId,
    engagementId: target?.engagementId,
    ...(target && 'qualifiedLeadId' in target && { qualifiedLeadId: target.qualifiedLeadId }),
    ...(target && 'contactId' in target && { contactId: target.contactId, contactPointId: target.contactPointId }),
    ...(target && 'avatarVersion' in target && { avatarVersion: target.avatarVersion }),
  };
  return { actor, intent };
}

export const freshCustomerRead = {
  requireTopLevel: true,
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
} as const;
export async function issueCustomerAccess(
  db: PrismaService,
  config: AppConfig,
  who: CustomerActor,
  intent: CustomerIntent,
) {
  if (isAvatarAction(intent.action)) {
    if (intent.purpose === 'employee.customer' && !employeeRouteEnabled(config, who.workspaceId, 'employee.customer')) {
      rejectCustomer('COMPANY_ACCESS_PENDING');
    }
    if (!employeeAvatarRouteEnabled(config, who.workspaceId, intent.purpose)) {
      rejectCustomer('CUSTOMER_ACTION_DENIED');
    }
  } else if (!employeeRouteEnabled(config, who.workspaceId, intent.purpose)) {
    rejectCustomer('COMPANY_ACCESS_PENDING');
  }
  return db.withWorkspace(
    who.workspaceId,
    (tx) => decide(tx, originalActor(who), intent, true, config),
    freshCustomerRead,
  );
}
export async function recheckCustomer(tx: Tx, config: AppConfig, check: CustomerCheck) {
  const { actor, intent } = fromCheck(check);
  const routeAllowed = isAvatarAction(intent.action)
    ? employeeAvatarRouteEnabled(config, check.workspaceId, intent.purpose)
    : employeeRouteEnabled(config, check.workspaceId, intent.purpose);
  if (!routeAllowed) rejectCustomer('CUSTOMER_ACTION_DENIED');
  const current = await decide(tx, actor, intent, false, config);
  assertCurrentRead(check, current);
  return current;
}

export async function checkEmployeeAvatarDeliveriesTx(
  tx: Tx,
  config: AppConfig,
  who: CustomerActor,
  purpose: AvatarPurpose,
  leadId: string,
) {
  if (purpose === 'employee.customer' && !employeeRouteEnabled(config, who.workspaceId, 'employee.customer')) {
    rejectCustomer('COMPANY_ACCESS_PENDING');
  }
  if (!employeeAvatarRouteEnabled(config, who.workspaceId, purpose)) {
    rejectCustomer('CUSTOMER_ACTION_DENIED');
  }
  const actor = originalActor(who);
  const intent: CustomerIntent = { purpose, action: 'avatars', leadId };
  const rights = await access(tx, actor, intent, config);
  const groups = groupSources(await visibleSources(tx, who.workspaceId, rights, intent), intent, who.workspaceId);
  const group = groups.get(leadId);
  if (!leadId || groups.size !== 1 || !group || group.deliveries.length === 0) {
    rejectCustomer('NOT_FOUND');
  }
  let deadline = rights.deadline;
  for (const delivery of group.deliveries) deadline = Math.min(deadline, Date.parse(delivery.validUntil));
  if (!Number.isFinite(deadline) || deadline <= Date.now()) rejectCustomer('CUSTOMER_VIEW_CHANGED');
  const scopeVersion = digestCustomer([
    rights.authorityRef,
    group.ownerId,
    group.engagementId,
    group.engagementVersion,
    group.versions,
    group.deliveries,
  ]);
  // Prefer newer deliveries first when deduplicating contacts across deliveries of the same lead.
  const qualifiedLeadIds = [...group.deliveries].reverse().map((d) => d.qualifiedLeadId);
  return { qualifiedLeadIds, scopeVersion, deadline };
}

export async function locateEmployeeAvatarDeliveries(
  db: PrismaService,
  config: AppConfig,
  who: CustomerActor,
  purpose: AvatarPurpose,
  leadId: string,
) {
  if (purpose === 'employee.customer' && !employeeRouteEnabled(config, who.workspaceId, 'employee.customer')) {
    rejectCustomer('COMPANY_ACCESS_PENDING');
  }
  if (!employeeAvatarRouteEnabled(config, who.workspaceId, purpose)) {
    rejectCustomer('CUSTOMER_ACTION_DENIED');
  }
  originalActor(who);
  return db.withWorkspace(
    who.workspaceId,
    (tx) => checkEmployeeAvatarDeliveriesTx(tx, config, who, purpose, leadId),
    freshCustomerRead,
  );
}

export async function legacyDeliveryOptions(
  db: PrismaService,
  tenant: CustomerActor,
  leadId: string,
  config: AppConfig,
) {
  const rights = await issueCustomerAccess(db, config, tenant, {
    purpose: 'legacy.assigned-draft',
    action: 'legacy-handoff',
    leadId,
  });
  const group = rights.groups.get(leadId)!;
  return group.deliveries.map((d) => ({
    id: d.qualifiedLeadId,
    icpId: group.relation.icpId,
    createdAt: new Date(d.deliveredAt),
  }));
}

// Existing write paths call this inside their own transaction. It cannot
// issue a token, confer sending privileges, or authorize a different delivery.
export async function assertLegacyDelivery(
  tx: Tx,
  tenant: CustomerActor,
  leadId: string,
  qualifiedLeadId: string,
  engagementId: string,
) {
  const rights = await decide(
    tx,
    originalActor(tenant),
    {
      purpose: 'legacy.assigned-draft',
      action: 'company-check',
      leadId,
      qualifiedLeadId,
      engagementId,
    },
    false,
  );
  if (rights.target?.engagementId !== engagementId) rejectCustomer('NOT_FOUND');
}
