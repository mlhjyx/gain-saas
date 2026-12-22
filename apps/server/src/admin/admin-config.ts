/** No tenant configuration, dotenv, database or worker dependencies. */
export function readAdminConfig(env: NodeJS.ProcessEnv) {
  const raw = env.ADMIN_PORT ?? '0';
  if (!/^(?:0|[1-9]\d{0,4})$/.test(raw) || Number(raw) > 65535) {
    throw new Error('ADMIN_PORT must be a port number (0 selects a free port)');
  }
  return { host: '127.0.0.1', port: Number(raw) } as const;
}
