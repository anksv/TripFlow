// Search as you type, from Photon (photon.komoot.io): a free OpenStreetMap search made for typing.
// Nominatim, used for planning, does not allow autocomplete. The dropdowns are public/placeSearch.js.
// - searchPlaces: cities and countries ("ber" → Berlin, Bern, Bergen, Bermuda…)
// - searchNearby: hotels and neighbourhoods inside a city ("bai" near Lisbon → Baixa, Bairro Alto)

import { distanceKm } from './geo.js';

const PHOTON = 'https://photon.komoot.io/api/';
const MAX_SHOWN = 8;
// Photon already orders by importance (Berlin before Bermuda before Bergamo); only push small places
// down, so "lisb" shows Lisbon before the village of Lisberg.
const TIER = { district: 1, borough: 1, suburb: 1, quarter: 1, village: 2, hamlet: 3, isolated_dwelling: 3 };

const flag = (cc) => (/^[a-z]{2}$/i.test(cc || '') ? String.fromCodePoint(...[...cc.toUpperCase()].map((c) => 0x1f1a5 + c.charCodeAt(0))) : '📍');
const fold = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

function toPlace(f) {
  const p = f.properties || {};
  const isCountry = p.type === 'country';
  return {
    name: p.name,
    country: p.country || '',
    countryCode: (p.countrycode || '').toLowerCase(),
    region: isCountry || p.state === p.name ? '' : p.state || '',
    isCountry,
    kind: isCountry ? 'country' : p.osm_value || p.type,
    extent: p.extent || null, // [west, north, east, south]
    ...lonLat(f),
  };
}

function lonLat(f) {
  const [lon, lat] = f.geometry?.coordinates || [];
  return Number.isFinite(lat) && Number.isFinite(lon) ? { lat, lon } : {};
}

// ---------- hotels and areas in a city ----------

const STAYS = ['hotel', 'hostel', 'guest_house', 'apartment', 'motel'];
const AREAS = ['suburb', 'neighbourhood', 'quarter', 'borough', 'district', 'city_block', 'locality', 'village', 'town'];

/** Photon feature → { name, kind: 'stay'|'area', detail, lat, lon }, or null for anything else. */
function toSpot(f) {
  const p = f.properties || {};
  const kind = p.osm_key === 'tourism' && STAYS.includes(p.osm_value) ? 'stay'
    : p.osm_key === 'place' && AREAS.includes(p.osm_value) ? 'area' : null;
  if (!kind || !p.name) return null;
  const street = [p.street, p.housenumber].filter(Boolean).join(' ');
  const detail = [...new Set([street, p.district || p.locality, p.city].filter((x) => x && x !== p.name))].join(', ');
  return { name: p.name, kind, osmValue: p.osm_value, detail, ...lonLat(f) };
}

function rankNearby(spots) {
  const kept = [];
  const ranked = spots
    .filter((s) => s && Number.isFinite(s.lat))
    // Photon's order (relevance, then distance to the city) stays; only vague places go last.
    .map((s, i) => ({ s, i, score: ['locality', 'city_block'].includes(s.osmValue) ? 1 : 0 }))
    .sort((a, b) => a.score - b.score || a.i - b.i)
    .map(({ s }) => s);
  for (const s of ranked) {
    // OSM often maps a hotel twice (a point and the building), and a neighbourhood as both a district
    // and a quarter: the same name within 300 m (hotels) or 3 km (areas) is one place.
    if (kept.some((k) => fold(k.name) === fold(s.name) && k.kind === s.kind && distanceKm(k, s) < (s.kind === 'area' ? 3 : 0.3))) continue;
    kept.push(s);
    if (kept.length === MAX_SHOWN) break;
  }
  return kept;
}

/**
 * Hotels (and hostels, guest houses…) and neighbourhoods matching `query` in and around a city.
 * `near`: { lat, lon, extent? } of the city; without it the search is worldwide.
 */
async function searchNearby(query, { lang = 'en', near = null, signal } = {}) {
  const params = new URLSearchParams({ q: query, limit: '20', lang });
  params.append('osm_tag', 'place');
  for (const v of STAYS) params.append('osm_tag', `tourism:${v}`);
  if (near && Number.isFinite(near.lat)) {
    params.set('lat', near.lat);
    params.set('lon', near.lon);
    // The city's own box with a margin (airport hotels, a hotel just outside), else about ±30 km.
    let [w, n, e, s] = near.extent || [near.lon - 0.3, near.lat + 0.3, near.lon + 0.3, near.lat - 0.3];
    const mx = (e - w) * 0.25;
    const my = (n - s) * 0.25;
    [w, n, e, s] = [w - mx, n + my, e + mx, s - my];
    params.set('bbox', [w, s, e, n].join(','));
  }
  const res = await fetch(`${PHOTON}?${params}`, { signal });
  if (!res.ok) throw new Error(`Photon ${res.status}`);
  return rankNearby(((await res.json()).features || []).map(toSpot));
}

function rank(places, query, countryCode) {
  const q = fold(query);
  const seen = new Set();
  return places
    .filter((p) => p.name && (!countryCode || (p.countryCode === countryCode && !p.isCountry)))
    .map((p, i) => ({ p, i, score: (TIER[p.kind] ?? 0) * 10 + (fold(p.name).startsWith(q) ? 0 : 5) }))
    .sort((a, b) => a.score - b.score || a.i - b.i)
    .map(({ p }) => p)
    .filter((p) => {
      const key = `${fold(p.name)}|${fold(p.region)}|${p.countryCode}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, MAX_SHOWN);
}

/**
 * Places matching `query` ([{ name, region, country, countryCode, isCountry, extent }], best first).
 * `country` ({ countryCode, extent }) limits the search to the cities of one country.
 */
async function searchPlaces(query, { lang = 'en', country = null, signal } = {}) {
  const cc = country?.countryCode || '';
  const params = new URLSearchParams({ q: query, limit: '20', lang });
  for (const layer of cc ? ['city'] : ['city', 'country', 'state']) params.append('layer', layer);
  if (country?.extent) {
    const [w, n, e, s] = country.extent;
    params.set('bbox', [w, s, e, n].join(','));
  }
  const res = await fetch(`${PHOTON}?${params}`, { signal });
  if (!res.ok) throw new Error(`Photon ${res.status}`);
  return rank(((await res.json()).features || []).map(toPlace), query, cc);
}

export { searchPlaces, searchNearby, rank, rankNearby, toPlace, toSpot, flag, fold };
