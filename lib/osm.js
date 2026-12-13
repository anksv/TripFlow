// OpenStreetMap data: Nominatim for geocoding, Overpass for sights, stops and restaurants, and
// Wikidata for how well-known a sight is. Works in the browser and in Node.
//
// Answers are cached (14 days) so repeated plans for a city are instant and the free public
// services are not hammered. The cache is pluggable: the page uses the browser's Cache Storage
// (lib/browserCache.js), Node scripts use files (scripts/fileCache.js), and without either it
// only lasts for the session. Nominatim's policy allows at most one request per second.

const IN_BROWSER = typeof window !== 'undefined';
const USER_AGENT = 'TripFlow/0.1 (self-hosted trip planner)';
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

/**
 * Free-text place -> { name, lat, lon, type, bbox } or null.
 * @param options {{ near?: { lat, lon, km } }} only places within that box around a point
 */
async function geocode(query, { near } = {}) {
  const q = String(query || '').trim();
  if (!q) return null;
  let box = '';
  if (near) {
    const dLat = near.km / 111.2;
    const dLon = near.km / (111.2 * Math.max(0.2, Math.cos((near.lat * Math.PI) / 180)));
    box = `&bounded=1&viewbox=${[near.lon - dLon, near.lat + dLat, near.lon + dLon, near.lat - dLat].map((x) => x.toFixed(4)).join(',')}`;
  }
  const results = await cached('geocode', q.toLowerCase() + box, async () => {
    await nominatimSlot();
    const url = `${NOMINATIM}?format=jsonv2&limit=1&accept-language=en&q=${encodeURIComponent(q)}${box}`;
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

// How long one Overpass server gets, and after how long without an answer a second server is
// asked as well (the first answer wins). Public servers are often slow or overloaded; waiting
// minutes for one of them was the main reason plans took so long.
const SIGHTS_TIMEOUT_S = 60;
const DAY_TIMEOUT_S = 30;
const HEDGE_MS = 12_000;

async function overpassOnce(endpoint, query, timeoutS, outer) {
  const host = new URL(endpoint).host;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutS * 1000);
  const stop = () => controller.abort();
  outer.addEventListener('abort', stop);
  try {
    let res;
    try {
      res = await fetch(endpoint, {
        method: 'POST',
        headers: { ...HEADERS, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `data=${encodeURIComponent(query)}`,
        signal: controller.signal,
      });
    } catch (e) {
      throw new Error(controller.signal.aborted ? `Overpass at ${host}: no answer within ${timeoutS} s` : `Overpass at ${host}: ${e.message}`);
    }
    const text = await res.text();
    if (!res.ok) throw new Error(`Overpass ${res.status} from ${host}`);
    let body;
    try { body = JSON.parse(text); } catch { throw new Error(`Overpass at ${host} is busy (non-JSON answer)`); }
    // A timed-out or out-of-memory query still answers 200, with partial data and a remark.
    if (body.error) throw new Error(`Overpass at ${host}: ${body.error}`); // e.g. rate limit or ban notice
    if (!Array.isArray(body.elements)) throw new Error(`Overpass at ${host}: unexpected answer`);
    if (body.remark && /error/i.test(body.remark)) throw new Error(`Overpass at ${host}: ${body.remark}`);
    return body.elements;
  } finally {
    clearTimeout(timer);
    outer.removeEventListener('abort', stop);
  }
}

/**
 * Asks the servers in turn: the next one as soon as one fails, or after HEDGE_MS if it is merely
 * slow (then both run, and the first good answer wins and cancels the other).
 */
function askServers(query, timeoutS) {
  const endpoints = overpassEndpoints;
  const outer = new AbortController();
  return new Promise((resolve, reject) => {
    let next = 0;
    let running = 0;
    let done = false;
    let lastErr = null;
    let timer = null;
    const launch = () => {
      clearTimeout(timer);
      if (done) return;
      if (next >= endpoints.length) {
        if (!running) { done = true; reject(lastErr || new Error('Overpass: no server answered')); }
        return;
      }
      const endpoint = endpoints[next++];
      running += 1;
      overpassOnce(endpoint, query, timeoutS, outer.signal).then((elements) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        outer.abort(); // cancel the other server, if one is still working
        resolve(elements);
      }, (e) => {
        running -= 1;
        if (done) return;
        lastErr = e;
        console.warn(e.message);
        launch();
      });
      timer = setTimeout(launch, HEDGE_MS);
    };
    launch();
  });
}

// Queries run one after another (public servers allow ~2 at a time per visitor, and a hedged query
// may already use both).
let overpassQueue = Promise.resolve();

// When every server turns us away quickly (502/504 "too busy" answers come within seconds), one
// more round after a short pause often works. Not after slow failures: that would only add waiting.
const RETRY_FAST_FAILURE_MS = 20_000;
const RETRY_PAUSE_MS = 4_000;

async function askServersTwice(query, timeoutS) {
  const started = Date.now();
  try {
    return await askServers(query, timeoutS);
  } catch (e) {
    if (Date.now() - started > RETRY_FAST_FAILURE_MS) throw e;
    await new Promise((r) => setTimeout(r, RETRY_PAUSE_MS));
    return askServers(query, timeoutS);
  }
}

function overpass(query, timeoutS) {
  return cached('overpass', query, () => {
    const run = overpassQueue.then(() => askServersTwice(query, timeoutS));
    overpassQueue = run.catch(() => {});
    return run;
  });
}

const r6 = (x) => Number(x).toFixed(5);
const around = (km, p) => `(around:${Math.round(km * 1000)},${r6(p.lat)},${r6(p.lon)})`;
// A box is much cheaper for Overpass than a circle of the same size (Rome: 41 s instead of 112 s).
function box(km, p) {
  const dLat = km / 111.2;
  const dLon = km / (111.2 * Math.max(0.2, Math.cos((p.lat * Math.PI) / 180)));
  return `(${r6(p.lat - dLat)},${r6(p.lon - dLon)},${r6(p.lat + dLat)},${r6(p.lon + dLon)})`;
}

/** Sights in any of `areas` ([{ center, km }], e.g. the city centre and a hotel outside it). */
function fetchSights(areas) {
  const parts = areas.map(({ center, km }) => box(km, center)).flatMap((a) => [
    `nwr["tourism"~"^(museum|gallery|attraction|viewpoint|zoo|aquarium)$"]["name"]${a};`,
    `nwr["historic"~"^(monument|city_gate|castle|palace|fort|ruins|archaeological_site|church|monastery|cathedral)$"]["name"]${a};`,
    `nwr["historic"="memorial"]["name"]["wikidata"]["memorial"!~"stolperstein|plaque"]${a};`,
    `nwr["leisure"~"^(park|garden)$"]["name"]["wikidata"]${a};`,
    `nwr["amenity"="place_of_worship"]["name"]["wikidata"]${a};`,
    `nwr["amenity"="marketplace"]["name"]${a};`,
  ]);
  return overpass(`[out:json][timeout:${SIGHTS_TIMEOUT_S}];\n(\n${parts.join('\n')}\n);\nout center tags;`, SIGHTS_TIMEOUT_S);
}

/**
 * One day's map data in one query, each list [{ lat, lon, km }]: public-transport stops around the
 * day's places, restaurants around its meal points, and bars, pubs and clubs around `barPoints`.
 */
function fetchDayData(stopPoints, mealPoints, barPoints = []) {
  const stops = stopPoints.flatMap((p) => {
    const a = around(p.km, p);
    return [
      `nwr["public_transport"="station"]["name"]${a};`,
      `nwr["railway"~"^(station|halt|tram_stop)$"]["name"]${a};`,
      `node["highway"="bus_stop"]["name"]${a};`,
    ];
  });
  const food = [
    ...mealPoints.map((p) => `nwr["amenity"="restaurant"]["name"]${around(p.km, p)};`),
    ...barPoints.map((p) => `nwr["amenity"~"^(bar|pub|nightclub)$"]["name"]${around(p.km, p)};`),
  ];
  return overpass(`[out:json][timeout:${DAY_TIMEOUT_S}];\n(\n${[...stops, ...food].join('\n')}\n);\nout center tags;`, DAY_TIMEOUT_S);
}

/** Cities and towns with a Wikidata entry within `km` of `center`: day-trip candidates. */
function fetchTowns(center, km) {
  return overpass(`[out:json][timeout:${DAY_TIMEOUT_S}];\nnode["place"~"^(city|town)$"]["wikidata"]${around(km, center)};\nout body qt;`, DAY_TIMEOUT_S); // body: nodes with their position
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

export { configure, geocode, fetchSights, fetchDayData, fetchTowns, fetchSitelinks };
