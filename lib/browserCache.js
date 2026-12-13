// Persistent cache for map data in the browser, in Cache Storage (much roomier than localStorage:
// one city's stops can be a few MB). Falls back to null when unavailable, e.g. on plain http
// outside localhost; the planner then only caches for the session.

// Named from when the app was called PlanYourTrip; kept, so visitors keep their cached map data.
const CACHE_NAME = 'planyourtrip-data-v1';

/** 53-bit string hash (cyrb53), hex. Keys are long Overpass queries; this keeps URLs short. */
function hash(str) {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
}

const urlFor = (ns, key) => `https://planyourtrip.cache/${ns}/${hash(key)}-${key.length}`;

function browserCache() {
  if (typeof caches === 'undefined') return null;
  return {
    async get(ns, key) {
      const res = await (await caches.open(CACHE_NAME)).match(urlFor(ns, key));
      return res ? res.json() : null;
    },
    async set(ns, key, entry) {
      const body = JSON.stringify(entry);
      await (await caches.open(CACHE_NAME)).put(urlFor(ns, key), new Response(body, { headers: { 'Content-Type': 'application/json' } }));
    },
  };
}

/** Removes all cached map data (e.g. to re-fetch a city whose OSM data improved). */
async function clearBrowserCache() {
  if (typeof caches !== 'undefined') await caches.delete(CACHE_NAME);
}

export { browserCache, clearBrowserCache, CACHE_NAME };
