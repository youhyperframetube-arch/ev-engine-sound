// Offline cache so the app keeps working in the car without a data connection.
const CACHE = 'ev-engine-sound-v24';
const FILES = ['./', 'index.html', 'app.js', 'obd.js', 'powertrain.js', 'sampler.js',
               'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png',
               'icon-maskable-512.png', 'apple-touch-icon.png'];

self.addEventListener('install', (e) => {
   e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
   e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim()));
});
// network first (to pick up updates), cache when offline. Code is always revalidated
// with the server so an update is never a mix of old and new files.
self.addEventListener('fetch', (e) => {
   if (e.request.method !== 'GET') return;
   e.respondWith(
      fetch(e.request, e.request.mode === 'navigate' || e.request.url.endsWith('.ogg') ? undefined : { cache: 'no-cache' }).then(res => {
         const copy = res.clone();
         caches.open(CACHE).then(c => c.put(e.request, copy));
         return res;
      }).catch(() => caches.match(e.request, { ignoreSearch: true }))
   );
});
