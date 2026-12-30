const CACHE_NAME = 'slopes-cam-v30';
const NETWORK_TIMEOUT = 4000;
const urlsToCache = [
  './',
  './index.html',
  './main.css',
  './main.js',
  './stream-routing.mjs',
  './save-image.mjs',
  './resort-bookmarks.mjs',
  './weather-data.mjs',
  './slope-status.mjs',
  './timelapse-slug.mjs',
  './timelapse-viewer.mjs',
  './webcam-reorders.mjs',
  './slope-map.html',
  './slope-map.mjs',
  './slope-map-buildings.mjs',
  './slope-map-render.mjs',
  './slope-map-text.mjs',
  './slope-map-app.mjs',
  './manifest-slope-map.json',
  './weather-map.html',
  './weather-map.mjs',
  './weather-map-app.mjs',
  './weather-map-base.json',
  './i18n.js',
  './lang/ko.json',
  './lang/en.json',
  './pwa.js',
  './analytics.js',
  './manifest.json',
  './favicon.ico',
  './icons/skiing-16x16.png',
  './icons/skiing-32x32.png',
  './icons/skiing-64x64.png',
  './icons/skiing-128x128.png',
  './icons/skiing-180x180.png',
  './icons/skiing-192x192.png',
  './icons/skiing-512x512.png',
  './icons/skiing-maskable-192x192.png',
  './icons/skiing-maskable-512x512.png',
  './preview.png',
  './vivaldi.html',
  './vivaldi.js',
  './vivaldi-player.js',
];

const externalResources = [
  'https://cdn.jsdelivr.net/npm/bootstrap@5.3.5/dist/css/bootstrap.min.css',
  'https://cdn.jsdelivr.net/npm/video.js@8.23.3/dist/video-js.min.css',
  'https://cdn.jsdelivr.net/npm/@videojs/themes@1/dist/forest/index.css',
  'https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/dist/web/variable/pretendardvariable-dynamic-subset.min.css',
  'https://cdn.jsdelivr.net/npm/video.js@8.23.3/dist/alt/video.novtt.min.js',
  'https://cdn.jsdelivr.net/npm/bootstrap-icons@1.11.0/font/bootstrap-icons.min.css',
  'https://buttons.github.io/buttons.js',
  'https://www.googletagmanager.com/gtag/js',
];

const isLocalhost = self.location.hostname === 'localhost' || self.location.hostname === '127.0.0.1';

self.addEventListener('install', event => {
  // New workers take over at once so a deploy reaches open tabs without waiting for every tab to close.
  self.skipWaiting();
  if (isLocalhost) return;

  event.waitUntil(
    // Each file is cached on its own so one missing file cannot block the update.
    caches.open(CACHE_NAME)
      .then(cache => Promise.allSettled([
        ...urlsToCache.map(url => cache.add(url)),
        ...externalResources.map(url => fetch(url, { mode: 'no-cors' }).then(response => cache.put(url, response))),
      ]))
  );
});

self.addEventListener('fetch', event => {
  if (isLocalhost || event.request.method !== 'GET') return;

  const requestUrl = new URL(event.request.url);
  if (requestUrl.pathname.startsWith('/relay/') || requestUrl.pathname.startsWith('/timelapse/') || requestUrl.pathname.startsWith('/weather-map-data/') || /\/(weather|weather\.grid|forecast|slope-status)\.json$/.test(requestUrl.pathname)) return;

  if (requestUrl.origin === self.location.origin) {
    // Site files come from the network first so every load runs the deployed code. The cached copy is used when the
    // network fails, answers with a server error or takes longer than NETWORK_TIMEOUT. Cache keys drop the query
    // because pages add cache-busting timestamps.
    const key = requestUrl.origin + requestUrl.pathname;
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
  if (externalResources.includes(event.request.url)) {
    event.respondWith(caches.match(event.request).then(cached => cached || fetch(event.request)));
  }
});

self.addEventListener('activate', event => {
  const cacheAllowlist = isLocalhost ? [] : [CACHE_NAME];

  event.waitUntil(
    caches.keys()
      // The /vinext/ app keeps its own caches under another prefix.
      .then(cacheNames => Promise.all(cacheNames
        .filter(cacheName => cacheName.startsWith('slopes-cam-') && !cacheAllowlist.includes(cacheName))
        .map(cacheName => caches.delete(cacheName))))
      .then(() => self.clients.claim())
  );
});
