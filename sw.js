/* Cache-first, so the app opens with no network. VERSION is a hash of the files, set by build.py. */
const VERSION = 'coach-f6228ef6028a', FILES = ["./", "index.html", "app.css", "config.js", "content.js", "app.js", "hanken.woff2", "manifest.webmanifest", "icon-180.png", "icon-192.png", "icon-512.png"];
self.addEventListener('install', e => e.waitUntil(caches.open(VERSION).then(c => c.addAll(FILES.map(f => new Request(f, {cache: 'reload'})))).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(k => Promise.all(k.filter(n => n !== VERSION).map(n => caches.delete(n)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => { if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(caches.open(VERSION).then(async c => (e.request.mode === 'navigate' ? await c.match('./') : await c.match(e.request, {ignoreSearch: true})) || fetch(e.request))); });
