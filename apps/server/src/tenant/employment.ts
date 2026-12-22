import { ConflictException, ForbiddenException } from '@nestjs/common';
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

// Serialize both legacy admission paths with each other and with orphan cleanup.
// Read history in a fresh statement after acquiring the row lock.
export async function lockFirstEmployment(tx: Prisma.TransactionClient, userId: string) {
  await tx.$queryRaw`SELECT id FROM public.users WHERE id = ${userId}::uuid FOR UPDATE`;
  const [result] = await tx.$queryRaw<Array<{ allowed: boolean }>>`
    SELECT public.app_legacy_first_employment(${userId}::uuid) AS allowed`;
  if (!result?.allowed) {
    throw new ConflictException({
      error: { code: 'EMPLOYMENT_CONFLICT', message: '无法建立此任职，请联系企业管理员核实' },
    });
  }
}
