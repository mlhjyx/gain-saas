import { z } from 'zod';

const CONTROL_CHAR_RE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const noControl = (val: string) => !CONTROL_CHAR_RE.test(val);

export const VERTICAL_PACK_ARCHETYPE_MODES = ['engineering_spec', 'cultural_provenance'] as const;
export const verticalPackArchetypeModeSchema = z.enum(VERTICAL_PACK_ARCHETYPE_MODES);

export const verticalPackSnapshotSchema = z.strictObject({
  packKey: z.string().max(120).regex(/^industry\.[a-z0-9][a-z0-9_]*(?:\.[a-z0-9][a-z0-9_]*)*$/),
  version: z.string().max(60).regex(/^\d+\.\d+\.\d+$/),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  profileId: z
    .string()
    .min(1)
    .max(120)
    .refine((val) => noControl(val) && val.trim() === val),
});

export const verticalPackItemSchema = verticalPackSnapshotSchema.extend({
  title: z
    .string()
    .max(200)
    .refine(noControl)
    .transform((val) => val.trim())
    .pipe(z.string().min(1).max(200)),
  archetypeMode: verticalPackArchetypeModeSchema,
});

export const verticalPackListSchema = z
  .strictObject({
    items: z.array(verticalPackItemSchema).max(200),
  })
  .refine((payload) => {
    const seen = new Set<string>();
    for (const item of payload.items) {
      const key = `${item.packKey}@${item.version}#${item.profileId}`;
      if (seen.has(key)) return false;
      seen.add(key);
    }
    return true;
  });

export type VerticalPackArchetypeMode = z.infer<typeof verticalPackArchetypeModeSchema>;
export type VerticalPackSnapshot = z.infer<typeof verticalPackSnapshotSchema>;
export type VerticalPackItem = z.infer<typeof verticalPackItemSchema>;
export type VerticalPackListPayload = z.infer<typeof verticalPackListSchema>;

export function projectVerticalPackSnapshot(raw: unknown): VerticalPackSnapshot | undefined {
  const parsed = verticalPackSnapshotSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

export function extractVerticalPackSnapshot(
  item: Pick<VerticalPackSnapshot, 'packKey' | 'version' | 'digest' | 'profileId'>,
): VerticalPackSnapshot | undefined {
  return projectVerticalPackSnapshot({
    packKey: item.packKey,
    version: item.version,
    digest: item.digest,
    profileId: item.profileId,
  });
}

export function projectVerticalPackItem(raw: unknown): VerticalPackItem | undefined {
  const parsed = verticalPackItemSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

export function projectVerticalPackList(raw: unknown): VerticalPackListPayload | undefined {
  const parsed = verticalPackListSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

export function verticalPackOptionKey(
  item: Pick<VerticalPackSnapshot, 'packKey' | 'version' | 'digest' | 'profileId'>,
): string {
  return `${item.packKey}@${item.version}#${item.profileId}:${item.digest}`;
}

export function sameVerticalPackSnapshot(
  left: VerticalPackSnapshot | null | undefined,
  right: VerticalPackSnapshot | null | undefined,
): boolean {
  const a = left ?? null;
  const b = right ?? null;
  if (a === null || b === null) return a === b;
  return (
    a.packKey === b.packKey &&
    a.version === b.version &&
    a.digest === b.digest &&
    a.profileId === b.profileId
  );
}
