import { Injectable } from '@nestjs/common';
import { PrismaService } from '../shared/prisma.service.js';

const LEASE_TTL_MS = 20_000;

@Injectable()
export class R4LeaseService {
  constructor(private readonly prisma: PrismaService) {}

  async renew(scheduleId: string, now = Date.now()): Promise<void> {
    const expiresAt = new Date(now + LEASE_TTL_MS);
    await this.prisma.r4ConsumerLease.upsert({
      where: { scheduleId },
      create: {
        scheduleId,
        state: 'ACTIVE',
        generation: 1n,
        ownershipGeneration: 1n,
        lastSeenAt: new Date(now),
        expiresAt,
      },
      update: {
        state: 'ACTIVE',
        lastSeenAt: new Date(now),
        expiresAt,
        lastTickAt: new Date(now),
        generation: { increment: 1n },
        ownershipGeneration: { increment: 1n },
      },
    });
  }

  async release(scheduleId: string, now = Date.now()): Promise<void> {
    await this.prisma.r4ConsumerLease.updateMany({
      where: { scheduleId },
      data: { state: 'RELEASED', lastSeenAt: new Date(now), expiresAt: new Date(now) },
    });
  }

  async read(scheduleId: string, now = Date.now()) {
    const lease = await this.prisma.r4ConsumerLease.findUnique({ where: { scheduleId } });
    if (lease?.state !== 'ACTIVE' || !lease.lastSeenAt || !lease.expiresAt) return null;
    const observedAt = lease.lastSeenAt.getTime();
    const validUntil = Math.min(lease.expiresAt.getTime(), observedAt + 30_000);
    if (observedAt > now || validUntil <= now) return null;
    return { scheduleId, observedAt, validUntil };
  }
}
