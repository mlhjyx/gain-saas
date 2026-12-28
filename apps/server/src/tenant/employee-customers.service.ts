import { Inject, Injectable } from '@nestjs/common';
import { jwtVerify, SignJWT } from 'jose';
import { z } from 'zod';
import { EngineHttp } from '../bff/engine-http.js';
import type { EmployeeLeadPage, VerifiedAvatarDelivery } from '../bff/employee-lead-read.js';
import type { AppConfig } from '../config/configuration.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PrismaService } from '../shared/prisma.service.js';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import {
  decodeEmployeeAvatarWebp,
  serializeEmployeeContactAvatars,
  type RawEmployeeAvatarContact,
} from './employee-contact-avatars.js';
import {
  customerId,
  customerHex,
  customerRequestExpiry,
  digestCustomer,
  employeeAvatarRouteEnabled,
  employeeRouteEnabled,
  originalActor,
  rejectCustomer,
  type AvatarPurpose,
} from './employee-customer-access.js';
import type { TenantRequestContext } from './tenant.guard.js';

const cursorType = 'gain-customer-page+jwt';
const cursorClaims = z.strictObject({
  v: z.literal(1),
  binding: customerHex,
  authorityRef: customerHex,
  sessionRef: customerId,
  scopeVersion: customerHex,
  afterLeadId: customerId,
  orderVersion: customerHex,
  exp: z.int().positive(),
  iat: z.int().positive(),
});

export const customerQuery = z.strictObject({
  q: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .refine(
      (q) => !/@|:\/\/|[\p{Cc}]/u.test(q) && !(/^[+\d().\s-]+$/u.test(q) && q.replace(/\D/g, '').length >= 7),
    )
    .optional(),
  icpId: customerId.optional(),
  status: z.enum(['QUALIFIED', 'CONTACTED', 'CONVERTED']).optional(),
  queue: z.enum(['recommended', 'needs_review', 'rejected', 'suppressed', 'sanctions_hold']).optional(),
  limit: z
    .string()
    .regex(/^(?:[1-9]|[1-9][0-9]|100)$/)
    .transform(Number)
    .default(20),
  cursor: z.string().min(1).max(2048).optional(),
});
type Filters = z.infer<typeof customerQuery>;

// Only a digest of the caller and normalized filters is exposed. An anchor
// never substitutes for a fresh permission or ranking decision.
function binding(who: TenantRequestContext, filters: Filters) {
  const { q, icpId, status, queue, limit } = filters;
  return digestCustomer([
    1,
    who.workspaceId,
    who.userId,
    q ?? null,
    icpId ?? null,
    status ?? null,
    queue ?? null,
    limit,
  ]);
}
function key(config: AppConfig) {
  const secret = config.EMPLOYEE_CUSTOMER_CURSOR_KEY;
  if (
    !secret ||
    secret.trim() !== secret ||
    Buffer.byteLength(secret) < 32 ||
    secret === config.SESSION_SECRET ||
    secret === config.ENGINE_JWT_PRIVATE_KEY
  )
    rejectCustomer('CUSTOMER_READ_UNAVAILABLE');
  return new TextEncoder().encode(secret);
}
export async function readCustomerPage(
  who: TenantRequestContext,
  filters: Filters,
  config: AppConfig,
): Promise<EmployeeLeadPage> {
  const { cursor, ...page } = filters;
  if (!cursor) return page;
  const secret = key(config);
  try {
    const { payload } = await jwtVerify(cursor, secret, {
      typ: cursorType,
      algorithms: ['HS256'],
      clockTolerance: 0,
    });
    const c = cursorClaims.parse(payload);
    if (c.binding !== binding(who, filters) || c.iat > Math.floor(Date.now() / 1000) || c.exp - c.iat > 300) {
      return rejectCustomer('CUSTOMER_VIEW_CHANGED');
    }
    return {
      ...page,
      expectedSession: c.sessionRef,
      expectedAuthority: c.authorityRef,
      expectedScope: c.scopeVersion,
      afterLeadId: c.afterLeadId,
      orderVersion: c.orderVersion,
    };
  } catch {
    return rejectCustomer('CUSTOMER_VIEW_CHANGED');
  }
}

@Injectable()
export class EmployeeCustomersService {
  constructor(
    private readonly db: PrismaService,
    private readonly engine: EngineHttp,
    private readonly crypto: PiiCryptoService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  private enabled(who: TenantRequestContext) {
    if (
      !who.identityOnly ||
      !who.onboardingCompleted ||
      !employeeRouteEnabled(this.config, who.workspaceId, 'employee.customer')
    )
      rejectCustomer('COMPANY_ACCESS_PENDING');
  }

  private avatarPurpose(who: TenantRequestContext): AvatarPurpose {
    originalActor(who);
    if (!who.onboardingCompleted) {
      rejectCustomer(who.identityOnly ? 'COMPANY_ACCESS_PENDING' : 'CUSTOMER_ACTION_DENIED');
    }
    if (who.identityOnly) {
      if (!employeeRouteEnabled(this.config, who.workspaceId, 'employee.customer')) {
        rejectCustomer('COMPANY_ACCESS_PENDING');
      }
      if (who.role !== 'member' || !employeeAvatarRouteEnabled(this.config, who.workspaceId, 'employee.customer')) {
        rejectCustomer('CUSTOMER_ACTION_DENIED');
      }
      return 'employee.customer';
    }
    if (who.role !== 'member' || !employeeAvatarRouteEnabled(this.config, who.workspaceId, 'legacy.assigned-avatar')) {
      rejectCustomer('CUSTOMER_ACTION_DENIED');
    }
    return 'legacy.assigned-avatar';
  }

  async list(who: TenantRequestContext, filters: Filters) {
    this.enabled(who);
    const secret = key(this.config);
    const page = await readCustomerPage(who, filters, this.config);
    const result = await this.engine.readEmployeeCustomers(
      this.db,
      who,
      { purpose: 'employee.customer', action: 'query' },
      this.crypto,
      page,
    );
    try {
      return await this.pageResponse(who, filters, secret, result);
    } catch (error) {
      // An expired cursor or a signing failure after T4 must be reconciled
      // against the original decision even if the audit already committed.
      await result.discardPage?.();
      throw error;
    }
  }

  private async pageResponse(
    who: TenantRequestContext, filters: Filters, secret: Uint8Array,
    result: Awaited<ReturnType<EngineHttp['readEmployeeCustomers']>>,
  ) {
    const { data, authorityRef, sessionRef, scopeVersion, orderVersion, authorizationDeadline } = result;
    if (!('items' in data) || !orderVersion) rejectCustomer('CUSTOMER_CONTRACT_MISMATCH');
    const now = Math.floor(Date.now() / 1000);
    const { items, totalLeads, totalBuyers, byQueue, nextAfterLeadId } = data;
    const expires = Math.min(who.exp, now + 300, Math.floor((authorizationDeadline ?? Infinity) / 1000));
    if (nextAfterLeadId && expires <= now) rejectCustomer('CUSTOMER_VIEW_CHANGED');
    const nextCursor = nextAfterLeadId
      ? await new SignJWT({
          v: 1,
          binding: binding(who, filters),
          authorityRef,
          sessionRef,
          scopeVersion,
          orderVersion,
          afterLeadId: nextAfterLeadId,
        })
          .setProtectedHeader({ alg: 'HS256', typ: cursorType })
          .setIssuedAt(now)
          .setExpirationTime(expires)
          .sign(secret)
      : null;
    if ((authorizationDeadline !== undefined && authorizationDeadline <= Date.now()) ||
        (nextCursor && expires * 1000 <= Date.now()))
      rejectCustomer('CUSTOMER_VIEW_CHANGED');
    return { data: { items, totalLeads, totalBuyers, byQueue, nextCursor } };
  }

  async get(who: TenantRequestContext, leadId: string, qualifiedLeadId?: string, personal = false) {
    this.enabled(who);
    const action = personal ? 'candidates' : qualifiedLeadId ? 'delivery' : 'detail';
    const { data } = await this.engine.readEmployeeCustomers(
      this.db,
      who,
      { purpose: 'employee.customer', action, leadId, qualifiedLeadId },
      this.crypto,
    );
    if (personal && 'contacts' in data) {
      return {
        data: {
          contacts: data.contacts.map(({ contactId, contactPointId, name, email }) => ({
            contactId,
            contactPointId,
            name,
            email,
          })),
        },
      };
    }
    if (qualifiedLeadId && 'publicRoles' in data) return { data };
    if (!qualifiedLeadId && 'queue' in data) return { data };
    return rejectCustomer('CUSTOMER_CONTRACT_MISMATCH');
  }

  async listContactAvatars(who: TenantRequestContext, leadId: string) {
    const purpose = this.avatarPurpose(who);
    const initial = await this.engine.employeeAvatarDeliveries(this.db, who, purpose, leadId);
    const allRawRows: RawEmployeeAvatarContact[] = [];
    const verifiedDeliveries: VerifiedAvatarDelivery[] = [];
    let finalized = false;

    try {
      for (const qualifiedLeadId of initial.qualifiedLeadIds) {
        const intent = { purpose, action: 'avatars' as const, leadId, qualifiedLeadId };
        const result = await this.engine.readEmployeeContactAvatars(this.db, who, intent, this.crypto, true);
        if (
          !('contacts' in result.data) ||
          !result.data.contacts.every((c) => 'avatarVersion' in c) ||
          !result.avatarCheck ||
          result.metaValidUntil === undefined ||
          result.effectiveDeadline === undefined ||
          !result.discardRead
        ) {
          rejectCustomer('CUSTOMER_CONTRACT_MISMATCH');
        }
        const rawContacts = result.rawAvatarContacts ?? (result.data.contacts as RawEmployeeAvatarContact[]);
        allRawRows.push(...rawContacts);
        verifiedDeliveries.push({
          qualifiedLeadId,
          intent,
          request: result.avatarCheck,
          expectedScopeVersion: result.scopeVersion,
          metaValidUntil: result.metaValidUntil,
          effectiveDeadline: result.effectiveDeadline,
          rawContacts,
          discardRead: result.discardRead,
        });
      }

      const finalizedResult = await this.engine.finalizeEmployeeAvatarList(
        this.db,
        who,
        purpose,
        leadId,
        initial,
        verifiedDeliveries,
        this.crypto,
      );
      const contacts = serializeEmployeeContactAvatars(leadId, allRawRows, finalizedResult.deliveries);
      // Synchronous pre-release gate after every await has completed.
      const releaseNow = Date.now();
      const callerDeadline = customerRequestExpiry(who) * 1000;
      if (callerDeadline <= releaseNow || verifiedDeliveries.some((d) => d.request.exp * 1000 <= releaseNow)) {
        rejectCustomer('AUTH_REQUIRED');
      }
      const earliestDeadline = Math.min(
        callerDeadline,
        initial.deadline,
        finalizedResult.effectiveDeadline,
        ...verifiedDeliveries.map((d) => Math.min(d.request.exp * 1000, d.metaValidUntil, d.effectiveDeadline)),
      );
      if (releaseNow >= earliestDeadline) {
        rejectCustomer('CUSTOMER_READ_UNAVAILABLE');
      }
      finalized = true;
      return {
        data: {
          leadId,
          contacts,
        },
      };
    } catch (error) {
      if (!finalized) {
        for (const entry of verifiedDeliveries) {
          await entry.discardRead();
        }
      }
      throw error;
    }
  }

  async getContactAvatarImage(
    who: TenantRequestContext,
    leadId: string,
    qualifiedLeadId: string,
    contactId: string,
    contactPointId: string,
    avatarVersion: string,
  ): Promise<{ bytes: Buffer; contentType: 'image/webp' }> {
    const purpose = this.avatarPurpose(who);
    const result = await this.engine.readEmployeeContactAvatars(
      this.db,
      who,
      { purpose, action: 'avatar', leadId, qualifiedLeadId, contactId, contactPointId, avatarVersion },
      this.crypto,
    );
    if (!('contacts' in result.data) || result.data.contacts.length !== 1) {
      rejectCustomer('CUSTOMER_CONTRACT_MISMATCH');
    }
    const [entry] = result.data.contacts;
    if (
      !entry ||
      !('avatarVersion' in entry) ||
      !('contentBase64' in entry) ||
      entry.contactId !== contactId ||
      entry.contactPointId !== contactPointId ||
      entry.avatarVersion !== avatarVersion
    ) {
      rejectCustomer('CUSTOMER_CONTRACT_MISMATCH');
    }
    let finalized = false;
    try {
      const bytes = result.avatarBytes ?? decodeEmployeeAvatarWebp(entry.contentBase64);
      // Synchronous pre-release gate after every await has completed.
      const releaseNow = Date.now();
      const callerDeadline = customerRequestExpiry(who) * 1000;
      const signedDeadline = result.avatarCheck ? result.avatarCheck.exp * 1000 : 0;
      if (callerDeadline <= releaseNow || signedDeadline <= releaseNow) {
        rejectCustomer('AUTH_REQUIRED');
      }
      if (
        result.metaValidUntil === undefined ||
        result.effectiveDeadline === undefined ||
        releaseNow >= Math.min(callerDeadline, signedDeadline, result.metaValidUntil, result.effectiveDeadline)
      ) {
        rejectCustomer('CUSTOMER_READ_UNAVAILABLE');
      }
      finalized = true;
      return { bytes, contentType: 'image/webp' };
    } catch (error) {
      if (!finalized) {
        await result.discardRead?.();
      }
      throw error;
    }
  }
}
