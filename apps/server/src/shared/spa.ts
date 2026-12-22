import { realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import express, { type Express } from 'express';

// 与 Vite 的 chunkFileNames、entryFileNames、assetFileNames 保持一致。
// 只接受构建器生成的单层 JS/CSS 路径，不从上一版读取 HTML、运行时配置或源码映射。
const previousChunk = /^\/(?:(?:js\/|jse\/index-)\w[\w.-]*-[\w-]{8}\.js|css\/\w[\w.-]*-[\w-]{8}\.css)$/;
const assetPath = /^\/(?:js|jse|css|assets)(?:\/|$)|\.(?:[cm]?js|css|map|wasm|json|webmanifest|png|jpe?g|gif|svg|ico|webp|avif|woff2?|ttf|otf|eot)\/?$/i;
const backendPath = /^\/(?:api|health|\.well-known|v1)(?:\/|$)/;

export function registerSpa(app: Pick<Express, 'use'>, distDir: string, previousDistDir?: string) {
  app.use('/assets', express.static(join(distDir, 'assets')));
  // ACME HTTP-01 challenge（Let's Encrypt 经隧道回源）；dotfiles 默认被 static 忽略。
  app.use('/.well-known/acme-challenge', express.static(join(distDir, '.well-known/acme-challenge'), { dotfiles: 'allow', fallthrough: false }));
  app.use(express.static(distDir, { index: 'index.html', extensions: ['html'] }));

  const previous = previousDistDir && resolve(previousDistDir);
  app.use(async (req, res, next) => {
    if ((req.method !== 'GET' && req.method !== 'HEAD') || backendPath.test(req.path)) return next();

    // 旧标签页仍会按上一版的哈希请求懒加载模块。拒绝编码路径和指向构建目录外的符号链接。
    if (previous && previousChunk.test(req.path)) {
      const file = join(previous, req.path);
      if ((await realpath(file).catch(() => null)) === file) {
        return res.sendFile(req.path.slice(1), { root: previous });
      }
    }

    // 缺失的静态文件不能进入 SPA 路由回退，否则浏览器会把 HTML 当成模块加载。
    if (assetPath.test(req.path)) return res.set('Cache-Control', 'no-store').status(404).end();
    if (req.method === 'GET') return res.sendFile('index.html', { root: distDir });
    return next();
  });
}
