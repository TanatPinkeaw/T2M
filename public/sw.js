/* Minimal service worker: network first, fall back to the cached shell when offline.
   Never caches /api responses (jobs are private and must stay fresh). */
const CACHE = 't2m-shell-v5';
const SHELL = ['/', '/style.css?v=5', '/app.js?v=7', '/img/vice-hero.jpg', '/img/vice-skyline.jpg'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .catch(() => {})
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  // Never intercept page navigations: Cloudflare Access answers an expired
  // session with a redirect to its login page, which only the browser can
  // follow correctly (a service worker fetch would see an opaqueredirect).
  if (req.method !== 'GET' || req.mode === 'navigate' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok && (url.pathname === '/' || /\.(css|js|jpg|png|svg|webmanifest)$/.test(url.pathname))) {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req).then((hit) => hit || caches.match('/'))),
  );
});
