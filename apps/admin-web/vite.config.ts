import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vite';

export default defineConfig(({ command, mode }) => {
  const port = process.env.ADMIN_PORT;
  const rehearsal = command === 'serve' && mode === 'rehearsal';
  if (port && (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535)) {
    throw new Error('ADMIN_PORT must point to a running loopback management API');
  }
  return {
    plugins: [vue()],
    server: {
      host: '127.0.0.1',
      cors: false,
      proxy: port && !rehearsal ? { '/api/admin/v1': 'http://127.0.0.1:' + port } : undefined,
    },
    preview: { host: '127.0.0.1' },
  };
});
