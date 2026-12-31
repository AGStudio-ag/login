// AG 考勤 PWA Service Worker
// 原则：只满足 PWA 安装与常驻条件，不缓存 HTML/API/静态资源（避免任何 stale 缓存），
// 仅对导航请求提供最小离线兜底页；页面刷新永远拿到最新版本。
const CACHE_PREFIX = 'ag-pwa-';
const CACHE = CACHE_PREFIX + 'v1';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    try {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter(k => k.startsWith(CACHE_PREFIX) && k !== CACHE).map(k => caches.delete(k))
      );
    } catch (e) {}
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  // 只兜底导航失败；其他请求（API、资源）完全不拦截
  if (event.request.mode !== 'navigate') return;
  event.respondWith(
    fetch(event.request).catch(() => new Response(
      '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>网络不可用</title>'
      + '<div style="font-family:system-ui,-apple-system,sans-serif;padding:28px;color:#52525b;line-height:1.7;">'
      + '<h2 style="color:#09090b;font-size:18px;margin:0 0 10px;">当前网络不可用</h2>'
      + '<p style="margin:0;">联网后刷新页面即可继续使用，已保存的数据不会丢失。</p></div>',
      { headers: { 'Content-Type': 'text/html; charset=utf-8' } }
    ))
  );
});
