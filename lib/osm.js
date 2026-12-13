// OpenStreetMap data: Nominatim for geocoding, Overpass for sights, stops and restaurants, and
// Wikidata for how well-known a sight is. Works in the browser and in Node.
//
// Answers are cached (14 days) so repeated plans for a city are instant and the free public
// services are not hammered. The cache is pluggable: the page uses the browser's Cache Storage
// (lib/browserCache.js), Node scripts use files (scripts/fileCache.js), and without either it
// only lasts for the session. Nominatim's policy allows at most one request per second.

const IN_BROWSER = typeof window !== 'undefined';
const USER_AGENT = 'PlanYourTrip/0.1 (self-hosted trip planner)';
// Browsers send their own User-Agent and refuse to let pages set one, so only Node sets it.
const HEADERS = IN_BROWSER ? {} : { 'User-Agent': USER_AGENT };
const NOMINATIM = 'https://nominatim.openstreetmap.org/search';
const DEFAULT_OVERPASS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];
const WIKIDATA = 'https://www.wikidata.org/w/api.php';
const CACHE_DAYS = 14;

/** Session-only cache, used until configure() is given a persistent one. */
function memoryStore() {
  const m = new Map();
  return {
    async get(ns, key) { return m.get(`${ns}\n${key}`) || null; },
    async set(ns, key, entry) { m.set(`${ns}\n${key}`, entry); },
  };
}

let store = memoryStore();
let overpassEndpoints = DEFAULT_OVERPASS;

/**
 * @param {{ cache?: { get(ns, key): Promise<{t:number, v:any}|null>, set(ns, key, entry): Promise<void> },
 *           overpassUrls?: string[] }} options
 */
function configure({ cache, overpassUrls } = {}) {
  if (cache) store = cache;
  if (overpassUrls?.length) overpassEndpoints = overpassUrls;
}

async function cached(namespace, key, fetcher) {
  try {
    const hit = await store.get(namespace, key);
    if (hit && Date.now() - hit.t < CACHE_DAYS * 864e5) return hit.v;
  } catch { /* unreadable cache: fetch again */ }
  const value = await fetcher();
  try { await store.set(namespace, key, { t: Date.now(), v: value }); } catch { /* full or blocked: carry on */ }
  return value;
}

let nominatimQueue = Promise.resolve();
function nominatimSlot() {
  const slot = nominatimQueue.then(() => new Promise((r) => setTimeout(r, 1100)));
  const turn = nominatimQueue;
  nominatimQueue = slot;
  return turn;
}

/** Free-text place -> { name, lat, lon, type, bbox } or null. */
async function geocode(query) {
  const q = String(query || '').trim();
  if (!q) return null;
  const results = await cached('geocode', q.toLowerCase(), async () => {
    await nominatimSlot();
    const url = `${NOMINATIM}?format=jsonv2&limit=1&accept-language=en&q=${encodeURIComponent(q)}`;
    const res = await fetch(url, { headers: HEADERS });
    if (!res.ok) throw new Error(`Geocoding failed (${res.status}) for "${q}"`);
    return res.json();
  });
  const r = results[0];
  if (!r) return null;
  return {
    name: r.name || r.display_name.split(',')[0],
    displayName: r.display_name,
    lat: Number(r.lat),
    lon: Number(r.lon),
    type: `${r.category}/${r.type}`,
    addresstype: r.addresstype,
    bbox: r.boundingbox?.map(Number), // [south, north, west, east]
  };
}

async function overpassOnce(endpoint, query) {
  const host = new URL(endpoint).host;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { ...HEADERS, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `data=${encodeURIComponent(query)}`,
    signal: AbortSignal.timeout(150_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Overpass ${res.status} from ${host}`);
  let body;
  try { body = JSON.parse(text); } catch { throw new Error(`Overpass at ${host} is busy (non-JSON answer)`); }
  // A timed-out or out-of-memory query still answers 200, with partial data and a remark.
  if (body.error) throw new Error(`Overpass at ${host}: ${body.error}`); // e.g. rate limit or ban notice
  if (!Array.isArray(body.elements)) throw new Error(`Overpass at ${host}: unexpected answer`);
  if (body.remark && /error/i.test(body.remark)) throw new Error(`Overpass at ${host}: ${body.remark}`);
  return body.elements;
}

// Public Overpass servers allow ~2 concurrent queries per client; run ours one at a time.
let overpassQueue = Promise.resolve();

function overpass(query) {
  return cached('overpass', query, () => {
    const run = overpassQueue.then(async () => {
      let lastErr;
      const endpoints = overpassEndpoints;
      for (const [i, endpoint] of [...endpoints, endpoints[0]].entries()) {
        if (i === endpoints.length) await new Promise((r) => setTimeout(r, 5000)); // last try: main server again
        try {
          return await overpassOnce(endpoint, query);
        } catch (e) {
          lastErr = e;
          console.warn(e.message);
        }
      }
      throw lastErr;
    });
    overpassQueue = run.catch(() => {});
    return run;
  });
}

const r6 = (x) => Number(x).toFixed(5);
const around = (km, p) => `(around:${Math.round(km * 1000)},${r6(p.lat)},${r6(p.lon)})`;

/** Sights in any of `areas` ([{ center, km }], e.g. the city centre and a hotel outside it). */
function fetchSights(areas) {
  const parts = areas.map(({ center, km }) => around(km, center)).flatMap((a) => [
    `nwr["tourism"~"^(museum|gallery|attraction|viewpoint|zoo|aquarium)$"]["name"]${a};`,
    `nwr["historic"~"^(monument|city_gate|castle|palace|fort|ruins|archaeological_site|church|monastery|cathedral)$"]["name"]${a};`,
    `nwr["historic"="memorial"]["name"]["wikidata"]["memorial"!~"stolperstein|plaque"]${a};`,
    `nwr["leisure"~"^(park|garden)$"]["name"]["wikidata"]${a};`,
    `nwr["amenity"="place_of_worship"]["name"]["wikidata"]${a};`,
    `nwr["amenity"="marketplace"]["name"]${a};`,
  ]);
  return overpass(`[out:json][timeout:120];\n(\n${parts.join('\n')}\n);\nout center tags;`);
}

/** Public-transport stops in `areas` plus around the arrival/departure hubs and the hotel. */
function fetchStops(sightAreas, extraPoints) {
  const areas = [...sightAreas.map(({ center, km }) => around(km, center)), ...extraPoints.map((p) => around(2, p))];
  const parts = areas.flatMap((a) => [
    `nwr["public_transport"="station"]["name"]${a};`,
    `nwr["railway"~"^(station|halt|tram_stop)$"]["name"]${a};`,
    `node["highway"="bus_stop"]["name"]${a};`,
  ]);
  return overpass(`[out:json][timeout:120];\n(\n${parts.join('\n')}\n);\nout center tags;`);
}

/** Restaurants (and, if wanted, bars/clubs) around each meal point. */
function fetchFood(points, includeNightlife) {
  const parts = points.flatMap((p) => {
    const q = [`nwr["amenity"="restaurant"]["name"]${around(1.2, p)};`];
    if (includeNightlife) q.push(`nwr["amenity"~"^(bar|pub|nightclub)$"]["name"]${around(1.5, p)};`);
    return q;
  });
  return overpass(`[out:json][timeout:90];\n(\n${parts.join('\n')}\n);\nout center tags;`);
}

/** Wikidata id -> number of Wikipedia articles about it (a popularity signal). */
async function fetchSitelinks(ids) {
  const out = {};
  const unique = [...new Set(ids.filter((id) => /^Q\d+$/.test(id)))].sort();
  const batches = [];
  for (let i = 0; i < unique.length; i += 50) batches.push(unique.slice(i, i + 50));
  const one = (batch) => cached('wikidata', batch.join('|'), async () => {
      // origin=* is what lets a web page call the Wikidata API.
      const url = `${WIKIDATA}?action=wbgetentities&format=json&origin=*&props=sitelinks&ids=${batch.join('|')}`;
      const res = await fetch(url, { headers: HEADERS });
      if (!res.ok) throw new Error(`Wikidata ${res.status}`);
      const body = await res.json();
      const c = {};
      for (const [id, e] of Object.entries(body.entities || {})) {
        c[id] = Object.keys(e.sitelinks || {}).filter((k) => k.endsWith('wiki') && k !== 'commonswiki').length;
      }
      return c;
  });
  for (let i = 0; i < batches.length; i += 4) { // a few at a time, to be polite
    (await Promise.all(batches.slice(i, i + 4).map(one))).forEach((c) => Object.assign(out, c));
  }
  return out;
}

export { configure, geocode, fetchSights, fetchStops, fetchFood, fetchSitelinks };
