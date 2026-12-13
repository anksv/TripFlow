// Service worker: makes the installed app open offline.
// - The site's own files: network first (so a new version shows up at once), cache as fallback.
//   Always asked of the server (not the browser's HTTP cache: GitHub Pages lets files be cached for
//   10 minutes), so a page never mixes a new index.html with an old app.js or style.css.
// - Leaflet and the fonts from their CDNs: cache first (they never change at a given version).
// - Map data and tiles are not touched here; the planner caches map data itself (lib/browserCache.js).

const SHELL = 'tripflow-shell-v6';
const FILES = [
  './', 'index.html', 'style.css', 'app.js', 'placeSearch.js', 'manifest.webmanifest',
  'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png', 'icons/apple-touch-icon.png',
  'lib/browserCache.js', 'lib/geo.js', 'lib/i18n.js', 'lib/openingHours.js', 'lib/osm.js', 'lib/places.js', 'lib/placeSearch.js',
  'lib/planner.js', 'lib/transport.js', 'lib/trip.js',
];
const CDN = ['https://unpkg.com/', 'https://fonts.googleapis.com/', 'https://fonts.gstatic.com/'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(SHELL)
    .then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      // Older versions, including those from when the app was called PlanYourTrip.
      if ((key.startsWith('tripflow-shell-') || key.startsWith('planyourtrip-shell-')) && key !== SHELL) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);

  if (url.origin === self.location.origin) {
    event.respondWith((async () => {
      const cache = await caches.open(SHELL);
      try {
        // A new request (a navigation request can't be re-used with options); no-cache revalidates
        // with the server, which answers 304 Not Modified when nothing changed.
        const fresh = await fetch(request.url, { cache: 'no-cache', credentials: 'same-origin' });
        if (fresh.ok) cache.put(request, fresh.clone());
        return fresh;
      } catch {
        return (await cache.match(request, { ignoreSearch: true })) || (await cache.match('./')) || Response.error();
      }
    })());
  } else if (CDN.some((prefix) => request.url.startsWith(prefix))) {
    event.respondWith((async () => {
      const cache = await caches.open(SHELL);
      const hit = await cache.match(request);
      if (hit) return hit;
      const fresh = await fetch(request);
      if (fresh.ok || fresh.type === 'opaque') cache.put(request, fresh.clone());
      return fresh;
    })());
  }
});
