// Keeps the app shell available so the app opens even with a bad signal.
// Pages and files: network first, cached copy if offline. The API is never cached.
const CACHE = 'laterbase-shell-v3';
const SHELL = [
  '/',
  '/app.js',
  '/styles.css',
  '/vendor/preact-htm.js',
  '/manifest.webmanifest',
  '/icons/icon.svg',
  '/fonts/bricolage-grotesque.woff2',
  '/fonts/inter.woff2',
  '/fonts/jetbrains-mono.woff2',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)));
  self.skipWaiting();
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
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) {
    return;
  }
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(event.request, copy));
        }
        return response;
      })
      .catch(() =>
        caches.match(event.request).then((cached) => cached ?? caches.match('/')),
      ),
  );
});
