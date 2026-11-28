export function fetchEngineReadiness(engineOrigin: string): Promise<Response> {
  const base = engineOrigin.replace(/\/+$/, '');
  return fetch(`${base}/api/v1/health/ready`, {
    signal: AbortSignal.timeout(3_000),
  });
}
