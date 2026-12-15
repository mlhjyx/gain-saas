import { requestClient } from './request';

export type DeliveryDiscoverySource =
  | {
      status: 'recorded';
      scope: 'scoring_run_first';
      label: { zh: string; en: string };
      knownProvider: boolean;
    }
  | {
      status: 'missing';
      reason: 'not_recorded_at_delivery' | 'unverified';
    };

export interface Source {
  sellerCompanyId: string;
  id: string;
  origin: 'manual' | 'form' | 'mail' | 'chat' | 'delivery';
  kind: 'site' | 'whatsapp' | 'email' | 'phone' | 'social' | 'fair' | 'manual' | 'delivery';
  account: string;
  threadId?: string | null;
  externalId: string;
  revision: number;
  occurredAt: string;
  summary: string;
  projectIds: string[];
  discoverySource?: DeliveryDiscoverySource;
}

export interface Project {
  sellerCompanyId: string;
  id: string;
  title: string;
  version: number;
  state: 'pending' | 'accepted' | 'quoted' | 'won' | 'lost' | 'review';
  ownerMembershipId: string | null;
  buyerId: string | null;
  buyerName: string | null;
  products: string[];
  participants: string[];
  nextStep: string;
  sourceIds: string[];
  deliveryIds: string[];
  directLead?: boolean;
  relatedLead?: boolean;
  relatedConversation?: boolean;
  currentOutcomeId: string | null;
  events: {
    id: string;
    kind: string;
    version: number;
    occurredAt: string;
    recordedAt: string;
    actorId: string | null;
    detail: Record<string, unknown>;
  }[];
}

export interface PurchaseTotals {
  projects: number;
  accepted: number;
  won: number;
  lost: number;
  unattributed: number;
  amounts: Record<string, string>;
  eligible: boolean;
  reportedAmounts?: Record<string, string>;
  verifiedWon?: number;
  quoted?: number;
  buyers?: number;
  review?: number;
}

export interface PurchaseData {
  mode: 'legacy' | 'active' | 'paused';
  canManage: boolean;
  membershipId: string;
  members: { id: string; name: string }[];
  sellerCompanyId: string | null;
  deliveries: {
    sellerCompanyId: string | null;
    id: string;
    leadId: string;
    buyerCompanyId: string;
    companyName: string | null;
    planStatus: string | null;
    planMissingReason?: string | null;
    sourceCount: number;
    discoverySource?: DeliveryDiscoverySource;
  }[];
  sources: Source[];
  projects: Project[];
  nextCursor: string | null;
  nextSourceCursor: string | null;
  legacy: {
    opportunityId: string;
    qgoId: string;
    saoId: string | null;
    title: string;
    state: string;
    leadId: string;
    decision: string | null;
    outcomes: { outcome: string; occurredAt: string }[];
  }[];
  report: PurchaseTotals & {
    totals?: PurchaseTotals;
    rows?: {
      projectId: string;
      disputed: boolean;
      firstSourceId: string | null;
      primarySourceId: string | null;
      assistSourceIds: string[];
    }[];
  };
}

export const purchases = {
  read: (
    params: {
      leadId?: string;
      conversationId?: string;
      cursor?: string;
      sourceBefore?: string;
      focusId?: string;
    } = {},
  ) => requestClient.get<PurchaseData>('/purchases', { params }),
  importChat: (conversationId: string, messageId: string, projectId?: string) =>
    requestClient.post<{ projectId: null; sourceId: string }>(
      '/channels/chat/conversations/' +
        encodeURIComponent(conversationId) +
        '/messages/' +
        encodeURIComponent(messageId) +
        '/purchase-source',
      projectId ? { projectId } : {},
    ),
  act: (body: { commandId: string; kind: string }) =>
    requestClient.post<{ projectId: string | null; sourceId: string | null }>('/purchases/actions', body),
};
