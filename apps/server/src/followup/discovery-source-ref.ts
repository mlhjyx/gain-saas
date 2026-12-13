export type DiscoverySourceRef = {
  run_id: string;
  provider_key: string;
  query_ordinal: number;
  record_index: number;
};

const batch = /^qualify:([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}):[0-9]+$/i;

export function sourceRunId(value: unknown): string | undefined {
  return typeof value === 'string' ? batch.exec(value)?.[1]?.toLowerCase() : undefined;
}

function ordinal(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 2147483647;
}

export function validDiscoverySource(value: unknown, batchRef: unknown): value is DiscoverySourceRef {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const ref = value as Record<string, unknown>;
  return Object.keys(ref).length === 4 &&
    typeof ref.run_id === 'string' && ref.run_id === sourceRunId(batchRef) &&
    typeof ref.provider_key === 'string' && /^[a-z][a-z0-9_.-]{0,127}$/i.test(ref.provider_key) &&
    ordinal(ref.query_ordinal) && ordinal(ref.record_index);
}
