import { $t } from '#/locales';

interface OpsErrorBody {
  error?: { message?: string; userCopy?: { title?: string; next?: string } };
  message?: string;
  meta?: { opsDetail?: string };
}

export function opsErrorText(body: OpsErrorBody | null, status: number, fallback?: string): string {
  const copy = body?.error?.userCopy;
  const title = copy?.title ?? fallback ?? body?.error?.message ?? body?.message ?? `HTTP ${status}`;
  const detail = body?.meta?.opsDetail;
  return [
    title,
    copy?.next,
    detail && detail !== title ? `${$t('gainos.findBuyers.technicalDetails')} · ${detail}` : undefined,
  ].filter(Boolean).join(' · ');
}
