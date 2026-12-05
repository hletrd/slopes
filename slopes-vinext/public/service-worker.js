// Mirrors the main site's service worker: site files come from the network first so a deploy reaches open tabs,
// and the cache only covers offline use. The previous cache-first worker kept serving month-old copies.
const CACHE_NAME = 'slopes-vinext-v6';
const CACHE_PREFIX = 'slopes-vinext-';
const NETWORK_TIMEOUT = 4000;
const BASE = '/vinext/';

const APP_SHELL = [
  BASE,
  BASE + 'main.css',
  BASE + 'manifest.json',
  BASE + 'favicon.ico',
  BASE + 'icons/skiing-16x16.png',
  BASE + 'icons/skiing-32x32.png',
  BASE + 'icons/skiing-64x64.png',
  BASE + 'icons/skiing-128x128.png',
  BASE + 'icons/skiing-180x180.png',
  BASE + 'icons/skiing-192x192.png',
  BASE + 'icons/skiing-512x512.png',
  BASE + 'icons/skiing-maskable-192x192.png',
  BASE + 'icons/skiing-maskable-512x512.png',
  BASE + 'lang/ko.json',
  BASE + 'lang/en.json',
  BASE + 'vivaldi.html',
  BASE + 'vivaldi.js',
  BASE + 'vivaldi-player.js',
];

const EXTERNAL_RESOURCES = [
  'https://cdn.jsdelivr.net/npm/bootstrap@5.3.5/dist/css/bootstrap.min.css',
  'https://cdn.jsdelivr.net/npm/video.js@8.23.3/dist/video-js.min.css',
  'https://cdn.jsdelivr.net/npm/@videojs/themes@1/dist/forest/index.css',
  'https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/dist/web/variable/pretendardvariable-dynamic-subset.min.css',
  'https://cdn.jsdelivr.net/npm/bootstrap-icons@1.11.0/font/bootstrap-icons.min.css',
  'https://cdn.jsdelivr.net/npm/html2canvas@1.4.1/dist/html2canvas.min.js',
  'https://cdn.jsdelivr.net/npm/video.js@8.23.3/dist/alt/video.novtt.min.js',
];

// Live data is never answered from the cache: an old status or forecast is worse than none.
const NETWORK_ONLY = /\/(weather|weather\.grid|forecast|slope-status)\.json$/;

const isLocalhost = self.location.hostname === 'localhost' || self.location.hostname === '127.0.0.1';

self.addEventListener('install', event => {
  self.skipWaiting();
  if (isLocalhost) return;
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => Promise.allSettled([
      ...APP_SHELL.map(url => cache.add(url)),
      ...EXTERNAL_RESOURCES.map(url => fetch(url, { mode: 'no-cors' }).then(response => cache.put(url, response))),
    ]))
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      // Only this app's caches: the main site at / keeps its own under slopes-cam-.
      .then(names => Promise.all(names
        .filter(name => name.startsWith(CACHE_PREFIX) && (isLocalhost || name !== CACHE_NAME))
        .map(name => caches.delete(name))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  if (isLocalhost || event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.pathname.startsWith('/relay/') || NETWORK_ONLY.test(url.pathname)) return;

  if (url.origin === self.location.origin) {
    // Cache keys drop the query because pages add cache-busting timestamps.
    const key = url.origin + url.pathname;
    const network = fetch(event.request);
    event.waitUntil(network
      .then(response => {
        if (response.status === 200 && response.type === 'basic') {
          const copy = response.clone();
          return caches.open(CACHE_NAME).then(cache => cache.put(key, copy));
        }
      })
      .catch(() => {}));
    const cached = () => caches.match(key).then(hit => hit || caches.match(event.request, { ignoreSearch: true }));
    event.respondWith((async () => {
      let timer;
      const slow = new Promise(resolve => { timer = setTimeout(resolve, NETWORK_TIMEOUT); });
      try {
        const response = await Promise.race([network, slow]);
        if (response && response.status < 500) return response;
        return (await cached()) || await network;
      } catch (error) {
        return (await cached()) || Response.error();
      } finally {
        clearTimeout(timer);
      }
    })());
    return;
  }

  // Pinned third-party libraries never change at the same URL.
  if (EXTERNAL_RESOURCES.includes(event.request.url)) {
    event.respondWith(caches.match(event.request).then(hit => hit || fetch(event.request)));
  }
});

self.addEventListener('message', event => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});
