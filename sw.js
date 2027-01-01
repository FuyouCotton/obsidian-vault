// アプリ本体（HTML/CSS/JS）だけをキャッシュして、起動を速くする。
// Google の API やファイルの中身はここでは扱わない（IndexedDB 側で管理）。
// 更新を公開したら VERSION を上げる。
const VERSION = 'v14';
const SHELL = [
  './', 'index.html', 'config.js', 'css/app.css', 'manifest.webmanifest',
  'js/app.js', 'js/auth.js', 'js/db.js', 'js/drive.js', 'js/find.js', 'js/live.js', 'js/md.js', 'js/text.js', 'js/vault.js',
  'vendor/codemirror/state.js', 'vendor/codemirror/view.js', 'vendor/codemirror/crelt.js', 'vendor/codemirror/style-mod.js',
  'vendor/codemirror/w3c-keyname.js', 'vendor/codemirror/find-cluster-break.js',
  'icons/icon.svg', 'icons/icon-180.png', 'icons/icon-192.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.endsWith('/privacy.html')) return; // アプリとは別のページ
  const key = e.request.mode === 'navigate' ? 'index.html' : e.request;
  // 古いキャッシュをすぐ返し、裏で最新を取り直す
  e.respondWith(
    caches.open(VERSION).then(async (cache) => {
      const hit = await cache.match(key, { ignoreSearch: true });
      const net = fetch(e.request).then((res) => {
        if (res.ok) cache.put(key, res.clone());
        return res;
      }).catch(() => hit);
      return hit || net;
    }),
  );
});
