import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../shared/prisma.service.js';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface AttributionCampaignRow {
  campaignId: string;
  campaignName: string;
  campaignStatus: string;
  qgoCount: number;
  saoCount: number;
  positiveCount: number;
  replyCount: number;
  negativeCount: number;
}

export interface AttributionFunnel {
  campaigns: number;
  qgoCount: number;
  saoCount: number;
  positiveCount: number;
  replyCount: number;
  negativeCount: number;
}

export interface AttributionResponse {
  funnel: AttributionFunnel;
  campaigns: AttributionCampaignRow[];
}

type RawCampaignRow = {
  campaign_id: string;
  campaign_name: string;
  campaign_status: string;
  qgo_count: bigint;
  sao_count: bigint;
  positive_count: bigint;
  reply_count: bigint;
  negative_count: bigint;
};

function assertWorkspaceId(workspaceId: string): void {
  if (!UUID_RE.test(workspaceId)) {
    throw new BadRequestException({
      error: { code: 'VALIDATION', message: 'workspace id 必须是 UUID' },
    });
  }
}

@Injectable()
export class OpsAttributionService {
  constructor(private readonly prisma: PrismaService) {}

  async attribution(workspaceId: string): Promise<AttributionResponse> {
    assertWorkspaceId(workspaceId);
    const rawRows = await this.prisma.withWorkspace(workspaceId, (tx) =>
      tx.$queryRaw<RawCampaignRow[]>(Prisma.sql`
        SELECT *
        FROM "v_campaign_attribution"
        WHERE "workspace_id" = ${workspaceId}::uuid
        ORDER BY "campaign_name", "campaign_id"
      `),
    );
    const campaigns: AttributionCampaignRow[] = rawRows.map((row) => ({
      campaignId: row.campaign_id,
      campaignName: row.campaign_name,
      campaignStatus: row.campaign_status,
      qgoCount: Number(row.qgo_count),
      saoCount: Number(row.sao_count),
      positiveCount: Number(row.positive_count),
      replyCount: Number(row.reply_count),
      negativeCount: Number(row.negative_count),
    }));
    return {
      funnel: {
        campaigns: campaigns.length,
        qgoCount: campaigns.reduce((sum, row) => sum + row.qgoCount, 0),
        saoCount: campaigns.reduce((sum, row) => sum + row.saoCount, 0),
        positiveCount: campaigns.reduce((sum, row) => sum + row.positiveCount, 0),
        replyCount: campaigns.reduce((sum, row) => sum + row.replyCount, 0),
        negativeCount: campaigns.reduce((sum, row) => sum + row.negativeCount, 0),
      },
      campaigns,
    };
  }
}
