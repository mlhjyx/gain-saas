import { ForbiddenException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

// Do not disclose the number, status or identity of any other employer.
export function ownershipReview(): ForbiddenException {
  return new ForbiddenException({
    error: { code: 'EMPLOYMENT_REVIEW_REQUIRED', message: '账号归属需要核实，请联系企业管理员' },
  });
}

export async function requireLoginWorkspace(db: Pick<Prisma.TransactionClient, '$queryRaw'>, userId: string, workspaceId: string) {
  const [result] = await db.$queryRaw<Array<{ allowed: boolean }>>`
    SELECT public.app_can_login_workspace(${userId}::uuid, ${workspaceId}::uuid) AS allowed`;
  if (!result?.allowed) throw ownershipReview();
}
