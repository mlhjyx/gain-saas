import path from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import vue from '@vitejs/plugin-vue';
import { defineConfig, type ProxyOptions } from 'vite';

function sanitizeChunkName(name: string): string {
  const cleaned = name.replace(/[^\w.-]/g, '_').replace(/^-+/, '');
  return /^\w/.test(cleaned) ? cleaned : `c_${cleaned || 'chunk'}`;
}

/**
 * 同源 /api 代理至本机 NestJS BFF（http://127.0.0.1:4020）：
 * - ws: false（无 WebSocket，仅 REST + SSE）
 * - changeOrigin: false（透传原始 Host / Cookie，严守同源鉴权与 SameSite Cookie）
 * - 关闭压缩与代理缓冲，保证 /api/v1/events/stream 与 /api/channels/events SSE 实时流式下发
 */
const apiProxy: Record<string, ProxyOptions> = {
  '/api': {
    target: 'http://127.0.0.1:4020',
    changeOrigin: false,
    ws: false,
    configure(proxy) {
      proxy.on('proxyRes', (proxyRes) => {
        const contentType = String(proxyRes.headers['content-type'] ?? '');
        if (contentType.includes('text/event-stream')) {
          proxyRes.headers['cache-control'] = 'no-cache, no-transform';
          proxyRes.headers['x-accel-buffering'] = 'no';
        }
      });
    },
  },
};

export default defineConfig({
  plugins: [vue(), tailwindcss()],
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, 'src'),
    },
  },
  // 待 Phase 1 拆出 @gain-saas/shared ESM / subpath exports 并引入运行时工具时再恢复按需 pre-bundle
  optimizeDeps: {},
  server: {
    host: '127.0.0.1',
    port: 5667,
    strictPort: true,
    allowedHosts: ['.ts.net'],
    proxy: apiProxy,
  },
  preview: {
    host: '127.0.0.1',
    port: 5667,
    strictPort: true,
    allowedHosts: ['.ts.net'],
    proxy: apiProxy,
  },
  build: {
    target: 'es2022',
    cssCodeSplit: true,
    rolldownOptions: {
      output: {
        sanitizeFileName: sanitizeChunkName,
        entryFileNames: 'jse/index-[name]-[hash:8].js',
        chunkFileNames: 'js/[name]-[hash:8].js',
        assetFileNames: (assetInfo) => {
          const names = assetInfo.names ?? [];
          const primary = names[0] ?? assetInfo.name ?? '';
          if (primary.endsWith('.css')) {
            return 'css/[name]-[hash:8][extname]';
          }
          return 'assets/[name]-[hash:8][extname]';
        },
        codeSplitting: {
          groups: [
            {
              name: 'vendor-vue',
              test: /[\\/]node_modules[\\/](?:vue|@vue|vue-router|pinia)[\\/]/,
              priority: 20,
            },
            {
              // Only the lazy analytics engine imports this renderer.
              name: 'chart-renderer',
              test: /[\\/]node_modules[\\/]zrender[\\/]/,
              priority: 15,
            },
          ],
        },
      },
    },
  },
});
