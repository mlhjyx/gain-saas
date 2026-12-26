import dayjs from 'dayjs';

export function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
}

export function formatDateTime(raw: unknown, empty = '—', pattern = 'YYYY-MM-DD HH:mm'): string {
  if (typeof raw !== 'string' || !raw) return empty;
  const date = dayjs(raw);
  if (!date.isValid()) return empty;
  return pattern === 'local' ? date.toDate().toLocaleString() : date.format(pattern);
}
