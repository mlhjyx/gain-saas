import { ApiError } from '@/api/http';

export function formatError(error: unknown, fallback: string): string {
  if (error instanceof ApiError) return error.userCopy?.title || error.message || fallback;
  return error instanceof Error && error.message ? error.message : fallback;
}

export function errorFormatter(fallback: () => string, messages: Record<string, () => string> = {}) {
  return (error: unknown, override = fallback()) =>
    (error instanceof ApiError && messages[error.code]?.()) || formatError(error, override);
}
