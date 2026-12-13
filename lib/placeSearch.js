// City and country search as you type, from Photon (photon.komoot.io): a free OpenStreetMap search
// made for typing ("ber" → Berlin, Bern, Bergen, Bermuda…). Nominatim, used for planning, does not
// allow autocomplete. The dropdown that uses this is public/placeSearch.js.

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
  };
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

export { searchPlaces, rank, toPlace, flag, fold };
