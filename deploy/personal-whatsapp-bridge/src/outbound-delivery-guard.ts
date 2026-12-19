import type { EchoDeliveryReceipt, EncryptedEchoRegistry, UnknownDeliveryEntry } from './echo-registry.js';
import type { BridgeSendResponse } from './send-plan.js';

export type GuardedDeliveryRejection =
  | {
      allowed: false;
      httpStatus: 422;
      code: 'DELIVERY_ID_REQUIRED' | 'DELIVERY_ID_INVALID';
      error: string;
    }
  | {
      allowed: false;
      httpStatus: 409;
      code: 'ECHO_REGISTRY_UNREADABLE';
      error: string;
    }
  | {
      allowed: false;
      httpStatus: 409;
      code: 'DELIVERY_ALREADY_SUBMITTED_TO_DEVICE';
      error: string;
      deliveryId: string;
      items: Array<{
        itemIndex: number;
        platformMessageId: string;
        generation: number;
        recordedAt: string;
      }>;
    }
  | {
      allowed: false;
      httpStatus: 409;
      code: 'DELIVERY_RESULT_UNKNOWN_LOCKED';
      error: string;
      deliveryId: string;
      previousErrorCode: string;
      generation: number;
      recordedAt: string;
    }
  | {
      allowed: false;
      httpStatus: 409;
      code: 'DELIVERY_ALREADY_IN_FLIGHT';
      error: string;
      deliveryId: string;
    };

export type GuardedDeliveryOutcome =
  | GuardedDeliveryRejection
  | {
      allowed: true;
      deliveryId: string;
      result: BridgeSendResponse;
    };

export function validateDeliveryIdInput(
  deliveryId: unknown,
): { ok: true; deliveryId: string } | Extract<GuardedDeliveryRejection, { httpStatus: 422 }> {
  if (deliveryId === undefined || deliveryId === null) {
    return {
      allowed: false,
      httpStatus: 422,
      code: 'DELIVERY_ID_REQUIRED',
      error: 'deliveryId is required to prevent duplicate device delivery',
    };
  }
  if (typeof deliveryId !== 'string') {
    return {
      allowed: false,
      httpStatus: 422,
      code: 'DELIVERY_ID_INVALID',
      error: 'deliveryId is invalid',
    };
  }
  const normalized = deliveryId.trim();
  if (!normalized) {
    return {
      allowed: false,
      httpStatus: 422,
      code: 'DELIVERY_ID_REQUIRED',
      error: 'deliveryId is required to prevent duplicate device delivery',
    };
  }
  if (deliveryId.length > 128 || normalized.length > 128) {
    return {
      allowed: false,
      httpStatus: 422,
      code: 'DELIVERY_ID_INVALID',
      error: 'deliveryId is invalid',
    };
  }
  return { ok: true, deliveryId: normalized };
}

export function formatGuardedDeliveryRejection(rejection: GuardedDeliveryRejection): Record<string, unknown> {
  if (rejection.code === 'DELIVERY_ALREADY_SUBMITTED_TO_DEVICE') {
    return {
      error: rejection.error,
      code: rejection.code,
      data: {
        deliveryId: rejection.deliveryId,
        items: rejection.items,
      },
    };
  }
  if (rejection.code === 'DELIVERY_RESULT_UNKNOWN_LOCKED') {
    return {
      error: rejection.error,
      code: rejection.code,
      data: {
        deliveryId: rejection.deliveryId,
        previousErrorCode: rejection.previousErrorCode,
        generation: rejection.generation,
        recordedAt: rejection.recordedAt,
      },
    };
  }
  if (rejection.code === 'DELIVERY_ALREADY_IN_FLIGHT') {
    return {
      error: rejection.error,
      code: rejection.code,
      data: {
        deliveryId: rejection.deliveryId,
      },
    };
  }
  return {
    error: rejection.error,
    code: rejection.code,
  };
}

/**
 * Outbound delivery deduplication guard backed strictly by the existing short-lived
 * `EncryptedEchoRegistry` (24h TTL, per-session encrypted disk state) and an in-memory
 * in-flight lock. Never extends retention or introduces external storage/endpoints.
 */
export class OutboundDeliveryGuard {
  private readonly inFlight = new Set<string>();

  constructor(
    private readonly echoRegistry: Pick<
      EncryptedEchoRegistry,
      | 'ensureRestored'
      | 'isUnreadable'
      | 'findByDeliveryId'
      | 'lookupUnknownDelivery'
      | 'record'
      | 'recordUnknownDelivery'
      | 'flush'
    >,
  ) {}

  async execute(input: {
    workspaceId: string;
    channelId: string;
    generation: number;
    deliveryId: unknown;
    run: (hooks: {
      onSubmitted: (itemIndex: number, platformMessageId: string,
        evidence?: Pick<Partial<EchoDeliveryReceipt>, 'itemKind' | 'peerIdentifiers'>) => void;
    }) => Promise<BridgeSendResponse>;
  }): Promise<GuardedDeliveryOutcome> {
    const validated = validateDeliveryIdInput(input.deliveryId);
    if (!('ok' in validated)) {
      return validated;
    }
    const normalizedDeliveryId = validated.deliveryId;

    await this.echoRegistry.ensureRestored(input.workspaceId, input.channelId);

    // Atomic check-and-claim block (no await between checks and inFlight.add).
    if (this.echoRegistry.isUnreadable(input.workspaceId, input.channelId)) {
      return {
        allowed: false,
        httpStatus: 409,
        code: 'ECHO_REGISTRY_UNREADABLE',
        error: 'local echo receipt registry is unreadable; refusing outbound send until verified',
      };
    }

    const existingReceipts: EchoDeliveryReceipt[] = this.echoRegistry.findByDeliveryId(
      input.workspaceId,
      input.channelId,
      normalizedDeliveryId,
    );
    if (existingReceipts.length > 0) {
      return {
        allowed: false,
        httpStatus: 409,
        code: 'DELIVERY_ALREADY_SUBMITTED_TO_DEVICE',
        error: 'deliveryId already has submitted device receipts; refusing duplicate send',
        deliveryId: normalizedDeliveryId,
        items: existingReceipts.map((receipt) => ({
          itemIndex: receipt.itemIndex,
          platformMessageId: receipt.platformMessageId,
          generation: receipt.generation,
          recordedAt: receipt.recordedAt,
        })),
      };
    }

    const unknownAttempt: UnknownDeliveryEntry | undefined = this.echoRegistry.lookupUnknownDelivery(
      input.workspaceId,
      input.channelId,
      normalizedDeliveryId,
    );
    if (unknownAttempt) {
      return {
        allowed: false,
        httpStatus: 409,
        code: 'DELIVERY_RESULT_UNKNOWN_LOCKED',
        error: 'deliveryId previously ended with unknown device result; refusing automatic resend',
        deliveryId: normalizedDeliveryId,
        previousErrorCode: unknownAttempt.errorCode,
        generation: unknownAttempt.generation,
        recordedAt: unknownAttempt.recordedAt,
      };
    }

    const flightKey = `${input.workspaceId}:${input.channelId}:${normalizedDeliveryId}`;
    if (this.inFlight.has(flightKey)) {
      return {
        allowed: false,
        httpStatus: 409,
        code: 'DELIVERY_ALREADY_IN_FLIGHT',
        error: 'deliveryId is already in flight; refusing concurrent duplicate send',
        deliveryId: normalizedDeliveryId,
      };
    }

    this.inFlight.add(flightKey);
    let recordedAnyReceipt = false;
    let recordedUnknown = false;
    try {
      const result = await input.run({
        onSubmitted: (itemIndex, platformMessageId, evidence) => {
          recordedAnyReceipt = true;
          this.echoRegistry.record(input.workspaceId, input.channelId, platformMessageId, {
            ...evidence,
            deliveryId: normalizedDeliveryId,
            itemIndex,
            generation: input.generation,
          });
        },
      });

      const unknownItem = result.items.find((item) => item.status === 'result_unknown');
      if (unknownItem) {
        recordedUnknown = true;
        this.echoRegistry.recordUnknownDelivery(input.workspaceId, input.channelId, normalizedDeliveryId, {
          generation: input.generation,
          errorCode: unknownItem.errorCode ?? 'DELIVERY_RESULT_UNKNOWN',
        });
      }

      if (recordedAnyReceipt || recordedUnknown) {
        await this.echoRegistry.flush(input.workspaceId, input.channelId).catch(() => undefined);
      }

      return {
        allowed: true,
        deliveryId: normalizedDeliveryId,
        result,
      };
    } catch (error) {
      if (recordedAnyReceipt) {
        await this.echoRegistry.flush(input.workspaceId, input.channelId).catch(() => undefined);
      }
      throw error;
    } finally {
      this.inFlight.delete(flightKey);
    }
  }
}
