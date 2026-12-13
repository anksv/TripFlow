// Travel-time model between two points.
//
// There is no free worldwide public-transport router, so legs are estimated: short hops are walked,
// longer ones go by the best kind of public transport that has a stop near both ends (named from
// OpenStreetMap), and a taxi is suggested when neither works. Every leg carries a Google Maps link
// with live transit directions for the exact connection.

import { distanceKm } from './geo.js';
import { t, fmtKm } from './i18n.js';

const WALK_KMH = 4.8;
const DETOUR = 1.3;          // streets are not straight lines
const MAX_WALK_KM = 1.2;     // walk anything shorter
const STOP_RADIUS_KM = 0.9;  // how far you'd walk to a stop
const HUB_STOP_RADIUS_KM = 2;
const TAXI_KMH = 24;
// Without stop data (the quick first plan), a longer leg is assumed to be a typical city ride:
// walking to and from stops, waiting, and riding at city speed for the first few km; beyond that,
// at regional-train speed on a straighter line (an airport 30 km out is not 90 min by city bus).
const ESTIMATE = { access: 10, wait: 6, kmh: 20, cityKm: 6, trainKmh: 50, trainDetour: 1.15 };
const INTERCITY_KM = 15; // longer legs are between towns (a day trip, a far airport)

function estimateMinutes(km) {
  const cityKm = Math.min(km, ESTIMATE.cityKm);
  return Math.round(ESTIMATE.access + ESTIMATE.wait + (cityKm * DETOUR * 60) / ESTIMATE.kmh
    + ((km - cityKm) * ESTIMATE.trainDetour * 60) / ESTIMATE.trainKmh);
}

// Best first. Speed is the in-vehicle average including stops; wait is the average headway / 2.
const KINDS = [
  { kind: 'rail', kmh: 32, wait: 5 },
  { kind: 'tram', kmh: 17, wait: 6 },
  { kind: 'bus', kmh: 16, wait: 8 },
];

const walkMinutes = (km) => (km * DETOUR * 60) / WALK_KMH;

function stopKind(t) {
  if (t.station === 'subway' || t.railway === 'station' || t.railway === 'halt' || t.station === 'light_rail' || t.subway === 'yes' || t.train === 'yes') return 'rail';
  if (t.railway === 'tram_stop' || t.tram === 'yes') return 'tram';
  if (t.highway === 'bus_stop' || t.bus === 'yes' || t.amenity === 'bus_station') return 'bus';
  return null;
}

/** OSM elements -> [{ name, lat, lon, kind }] */
function toStops(elements) {
  const out = [];
  for (const el of elements) {
    const t = el.tags || {};
    const kind = stopKind(t);
    const lat = el.lat ?? el.center?.lat;
    const lon = el.lon ?? el.center?.lon;
    if (kind && t.name && lat != null) out.push({ name: t.name, lat, lon, kind });
  }
  return out;
}

function mapsUrl(a, b) {
  return `https://www.google.com/maps/dir/?api=1&origin=${a.lat},${a.lon}&destination=${b.lat},${b.lon}&travelmode=transit`;
}

class Transport {
  /** @param options {{ estimate?: boolean }} estimate: no stops known yet, assume public transport */
  constructor(stops = [], { estimate = false } = {}) {
    this.estimate = estimate;
    // Grid index so nearest-stop lookups stay fast with thousands of bus stops.
    this.cell = 0.01;
    this.grid = new Map();
    for (const s of stops) {
      const key = this.key(s.lat, s.lon);
      if (!this.grid.has(key)) this.grid.set(key, []);
      this.grid.get(key).push(s);
    }
    this.nearCache = new Map();
    this.legCache = new Map();
  }

  key(lat, lon) {
    return `${Math.floor(lat / this.cell)}:${Math.floor(lon / this.cell)}`;
  }

  /** Nearest stop of each kind within `radius` km of p. */
  nearestStops(p, radius = STOP_RADIUS_KM) {
    const ck = `${p.lat.toFixed(5)},${p.lon.toFixed(5)},${radius}`;
    if (this.nearCache.has(ck)) return this.nearCache.get(ck);
    const best = {};
    const cy = Math.floor(p.lat / this.cell);
    const cx = Math.floor(p.lon / this.cell);
    const ry = Math.ceil(radius / 1.1);
    const rx = Math.ceil(radius / (1.1 * Math.max(0.2, Math.cos((p.lat * Math.PI) / 180))));
    for (let dy = -ry; dy <= ry; dy++) {
      for (let dx = -rx; dx <= rx; dx++) {
        for (const s of this.grid.get(`${cy + dy}:${cx + dx}`) || []) {
          const d = distanceKm(p, s);
          if (d <= radius && (!best[s.kind] || d < best[s.kind].km)) best[s.kind] = { stop: s, km: d };
        }
      }
    }
    this.nearCache.set(ck, best);
    return best;
  }

  /**
   * Fastest estimated way from a to b. Airports and big stations are large: `hub: true` on either
   * point lets its stop be further away from the geocoded spot.
   * @returns {{mode:'walk'|'transit'|'taxi', minutes:number, km:number, text:string, mapsUrl:string,
   *            kind?:string, fromStop?:string, toStop?:string}}
   */
  leg(a, b) {
    const ck = `${a.lat},${a.lon}>${b.lat},${b.lon}`;
    if (this.legCache.has(ck)) return this.legCache.get(ck);
    const km = distanceKm(a, b);
    const url = mapsUrl(a, b);
    const walk = walkMinutes(km);
    let best = { mode: 'walk', minutes: Math.max(1, Math.round(walk)), km, text: t('leg.walk', { dist: fmtKm(km) }), mapsUrl: url };

    if (km > MAX_WALK_KM && this.estimate) {
      const minutes = estimateMinutes(km);
      const text = km > INTERCITY_KM ? t('leg.intercity', { dist: fmtKm(km) }) : t('leg.estimate', { dist: fmtKm(km) });
      if (minutes < walk) best = { mode: 'transit', estimated: true, minutes, km, mapsUrl: url, text };
    } else if (km > MAX_WALK_KM) {
      const na = this.nearestStops(a, a.hub ? HUB_STOP_RADIUS_KM : STOP_RADIUS_KM);
      const nb = this.nearestStops(b, b.hub ? HUB_STOP_RADIUS_KM : STOP_RADIUS_KM);
      let transit = null;
      for (const k of KINDS) {
        const sa = na[k.kind];
        const sb = nb[k.kind];
        if (!sa || !sb || sa.stop.name === sb.stop.name) continue;
        // Between towns a train runs much faster than across town: beyond the first few km, count
        // regional-train speed on a straighter line.
        const rideKm = distanceKm(sa.stop, sb.stop);
        const ride = k.kind === 'rail' && rideKm > INTERCITY_KM
          ? (ESTIMATE.cityKm * DETOUR * 60) / k.kmh + ((rideKm - ESTIMATE.cityKm) * ESTIMATE.trainDetour * 60) / ESTIMATE.trainKmh
          : (rideKm * DETOUR * 60) / k.kmh;
        // Inside a hub terminal the walk to the platform is signposted and quick; cap it.
        const access = (s, p) => (p.hub ? Math.min(10, walkMinutes(s.km)) : walkMinutes(s.km));
        const minutes = Math.round(access(sa, a) + k.wait + ride + access(sb, b));
        if (!transit || minutes < transit.minutes) {
          transit = {
            mode: 'transit', kind: k.kind, minutes, km, mapsUrl: url,
            fromStop: sa.stop.name, toStop: sb.stop.name,
            text: t('leg.transit', { mode: t(`mode.${k.kind}`), from: sa.stop.name, to: sb.stop.name }),
          };
        }
      }
      const taxiMin = Math.round((km * DETOUR * 60) / TAXI_KMH + 5);
      if (transit && transit.minutes < walk) best = transit;
      else if (!transit && km > INTERCITY_KM) {
        // To another town with no station found near both ends: a train or regional bus still runs.
        best = { mode: 'transit', estimated: true, minutes: estimateMinutes(km), km, mapsUrl: url, text: t('leg.intercity', { dist: fmtKm(km) }) };
      } else if (!transit && walk > 35) best = { mode: 'taxi', minutes: taxiMin, km, text: t('leg.taxi', { dist: fmtKm(km) }), mapsUrl: url };
    }
    this.legCache.set(ck, best);
    return best;
  }
}

export { Transport, toStops, mapsUrl };
