// Glues the pieces together: validates the request, geocodes, fetches OSM data, runs the planner,
// then attaches restaurant and nightlife suggestions to the meal and evening steps.

import { distanceKm, parseTime, weekdayOf } from './geo.js';
import { geocode, fetchSights, fetchStops, fetchFood, fetchSitelinks } from './osm.js';
import { rankPois, PREFERENCES } from './places.js';
import { Transport, toStops, mapsUrl } from './transport.js';
import { buildItinerary, PACES } from './planner.js';
import { parseOpeningHours, isOpenAt } from './openingHours.js';
import { t, setLanguage, language } from './i18n.js';

const MAX_DAYS = 14;
const HOTEL_AREA_KM = 5;       // extra search circle around a hotel far from the centre
const MIN_SIGHTS_PER_DAY = 4;  // below this, "famous only" is relaxed
const PICKED_HOTEL_MAX_KM = 80; // a hotel position from the dropdown further than this is ignored
const HUB_WORDS = { airport: 'airport', train: 'train station', bus: 'bus station' };

class InputError extends Error {}

function splitDateTime(value, label) {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(String(value || ''));
  if (!m) throw new InputError(t('err.dateTime', { field: label }));
  return { date: m[1], time: parseTime(m[2]) };
}

async function locate(text, city, label) {
  const q = String(text || '').trim();
  if (!q) throw new InputError(t('err.required', { field: label }));
  const hit = (await geocode(`${q}, ${city}`)) || (await geocode(q));
  if (!hit) throw new InputError(t('err.notFound', { field: label, q }));
  return hit;
}

function validate(body) {
  const city = String(body.destination || '').trim();
  if (!city) throw new InputError(t('err.required', { field: t('field.destination') }));
  const arrival = splitDateTime(body.arrivalAt, t('field.arrival'));
  const departure = splitDateTime(body.departureAt, t('field.departure'));
  if (String(body.departureAt) <= String(body.arrivalAt)) throw new InputError(t('err.order'));
  const days = (Date.parse(departure.date) - Date.parse(arrival.date)) / 864e5 + 1;
  if (days > MAX_DAYS) throw new InputError(t('err.maxDays', { n: MAX_DAYS }));
  const prefs = (Array.isArray(body.prefs) ? body.prefs : []).filter((p) => p in PREFERENCES);
  const pace = body.pace in PACES ? body.pace : 'normal';
  const kind = (k) => (k in HUB_WORDS ? k : 'airport');
  return { city, arrival, departure, prefs, pace, arrivalKind: kind(body.arrivalKind), departureKind: kind(body.departureKind) };
}

function radiusKm(cityHit, override) {
  if (override > 0) return override;
  if (!cityHit.bbox) return 6;
  const [s, n, w, e] = cityHit.bbox;
  const diag = distanceKm({ lat: s, lon: w }, { lat: n, lon: e });
  return Math.min(15, Math.max(5, diag / 2));
}

function rankFood(elements, point, minute, date, wantAmenities, maxKm, city) {
  const wd = weekdayOf(date);
  return elements
    .filter((el) => wantAmenities.includes(el.tags?.amenity) && el.tags?.name)
    .map((el) => {
      const t = el.tags;
      const p = { lat: el.lat ?? el.center?.lat, lon: el.lon ?? el.center?.lon };
      const km = distanceKm(point, p);
      const hours = parseOpeningHours(t.opening_hours);
      const open = hours ? isOpenAt(hours, wd, minute) : null;
      let score = -km * 4;
      if (t.cuisine) score += 1.5;
      if (t.website || t['contact:website']) score += 1;
      if (t.wikidata) score += 1;
      if (open === true) score += 1.5;
      if (open === false) score -= 10;
      return {
        name: t.name, ...p, km, score, open,
        type: t.amenity,
        cuisine: t.cuisine ? t.cuisine.split(';').map((c) => c.replace(/_/g, ' ')).join(', ') : null,
        website: t.website || t['contact:website'] || null,
        hours: t.opening_hours || null,
        mapsUrl: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${t.name}, ${t['addr:street'] || ''} ${city}`.replace(/\s+/g, ' '))}`,
      };
    })
    .filter((r) => r.km <= maxKm && r.open !== false)
    .sort((a, b) => b.score - a.score);
}

/** Top `n`, preferring different cuisines and skipping names already suggested on the trip. */
function pick(list, n, seen) {
  const out = [];
  const cuisines = new Set();
  for (const pass of [true, false]) {
    for (const r of list) {
      if (out.length >= n) break;
      if (seen.has(r.name) || out.includes(r)) continue;
      if (pass && r.cuisine && cuisines.has(r.cuisine)) continue;
      out.push(r);
      if (r.cuisine) cuisines.add(r.cuisine);
    }
  }
  out.forEach((r) => seen.add(r.name));
  return out.map(({ score, ...r }) => ({ ...r, km: Math.round(r.km * 100) / 100 }));
}

/**
 * @param body the form: destination, hotel, arrivalAt, departureAt, kinds/places, prefs, pace;
 *   optional hotelPoint {lat, lon} when the hotel was picked from the dropdown
 * @param options {{ searchRadiusKm?: number, lang?: 'en'|'de', onProgress?: (message: string) => void }}
 *   lang: language of every text in the plan (default: the active one, see lib/i18n.js)
 */
async function planTrip(body, options = {}) {
  if (options.lang) setLanguage(options.lang);
  const progress = options.onProgress || (() => {});
  const v = validate(body);
  progress(t('progress.city', { city: v.city }));
  const cityHit = await geocode(v.city);
  if (!cityHit) throw new InputError(t('err.notFound', { field: t('field.destination'), q: v.city }));
  if (cityHit.addresstype === 'country') throw new InputError(t('err.country', { field: t('field.destination'), q: v.city }));

  progress(t('progress.places'));
  // A hotel or area picked from the page's dropdown comes with its position: use it, unless it is
  // nowhere near the destination (the destination was changed after picking it).
  const hp = body.hotelPoint;
  const picked = hp && Number.isFinite(hp.lat) && Number.isFinite(hp.lon) && distanceKm(hp, cityHit) < PICKED_HOTEL_MAX_KM
    ? { lat: hp.lat, lon: hp.lon, name: String(body.hotel || '').trim(), displayName: String(body.hotel || '').trim() }
    : null;
  if (picked && !picked.name) throw new InputError(t('err.required', { field: t('field.hotel') }));
  const hotel = picked || await locate(body.hotel, v.city, t('field.hotel'));
  const hubText = (text, kind) => String(text || '').trim() || `${cityHit.name} ${HUB_WORDS[kind]}`;
  const arrivalText = hubText(body.arrivalPlace, v.arrivalKind);
  const departureText = hubText(body.departurePlace, v.departureKind);
  const arrivalPlace = await locate(arrivalText, v.city, t('field.arrivalPoint'));
  const departurePlace = departureText.toLowerCase() === arrivalText.toLowerCase()
    ? arrivalPlace
    : await locate(departureText, v.city, t('field.departurePoint'));

  const km = radiusKm(cityHit, Number(options.searchRadiusKm));
  // Always the city centre (that's where most sights are); a hotel near or past the edge of that
  // circle adds its own neighbourhood too.
  const areas = [{ center: cityHit, km }];
  if (distanceKm(cityHit, hotel) > km - HOTEL_AREA_KM) areas.push({ center: hotel, km: HOTEL_AREA_KM });
  progress(t('progress.sights', { city: cityHit.name }));
  const sightEls = await fetchSights(areas);
  progress(t('progress.stops'));
  const stopEls = await fetchStops(areas, [arrivalPlace, departurePlace, hotel]);

  const transport = new Transport(toStops(stopEls));
  const wikidataIds = sightEls.map((el) => el.tags?.wikidata).filter(Boolean);
  progress(t('progress.fame'));
  const sitelinks = await fetchSitelinks(wikidataIds).catch((e) => {
    console.warn(`Wikidata unavailable, ranking without popularity: ${e.message}`);
    return {};
  });
  const warnings = [];
  let pois = rankPois(sightEls, v.prefs, sitelinks);
  // "Famous only" can leave too little to fill the trip (or nothing, where few sights have
  // Wikipedia articles); then fill up with lesser-known ones rather than plan empty days.
  const tripDays = (Date.parse(v.departure.date) - Date.parse(v.arrival.date)) / 864e5 + 1;
  if (v.prefs.includes('famous') && pois.length < tripDays * MIN_SIGHTS_PER_DAY) {
    const relaxed = rankPois(sightEls, v.prefs.filter((p) => p !== 'famous'), sitelinks);
    if (relaxed.length > pois.length) {
      warnings.push(t('warn.fewFamous', { n: pois.length }));
      pois = relaxed;
    }
  }
  if (!pois.length) {
    warnings.push(t('warn.noSights', { km: Math.round(km), city: cityHit.name }));
  }
  const input = {
    hotel: { lat: hotel.lat, lon: hotel.lon, name: String(body.hotel).trim() },
    arrival: { date: v.arrival.date, time: v.arrival.time, place: { lat: arrivalPlace.lat, lon: arrivalPlace.lon, name: arrivalPlace.name, hub: true }, kind: v.arrivalKind },
    departure: { date: v.departure.date, time: v.departure.time, place: { lat: departurePlace.lat, lon: departurePlace.lon, name: departurePlace.name, hub: true }, kind: v.departureKind },
    pace: v.pace,
    prefs: v.prefs,
  };
  progress(t('progress.route'));
  const plan = buildItinerary(input, pois, transport);
  plan.warnings.unshift(...warnings);

  // Meals and evenings: one Overpass call for every meal point on the trip.
  const mealSteps = plan.days.flatMap((d) => d.steps.filter((s) => s.kind === 'lunch' || s.kind === 'dinner' || s.kind === 'nightlife').map((s) => ({ d, s })));
  if (mealSteps.length) {
    const points = [];
    for (const { s } of mealSteps) if (!points.some((p) => distanceKm(p, s.point) < 0.2)) points.push(s.point);
    progress(t('progress.food'));
    const food = await fetchFood(points, v.prefs.includes('nightlife')).catch((e) => {
      console.warn(`Restaurants unavailable: ${e.message}`);
      plan.warnings.push(t('warn.noFood'));
      return [];
    });
    const seen = new Set();
    for (const { d, s } of mealSteps) {
      if (s.kind === 'nightlife') {
        s.venues = pick(rankFood(food, s.point, 22 * 60, d.date, ['bar', 'pub', 'nightclub'], 1.5, cityHit.name), 3, seen);
      } else {
        // Lunch is between sights, so stay close; dinner is from the hotel and may be a short ride.
        s.restaurants = pick(rankFood(food, s.point, s.mealMinute, d.date, ['restaurant'], s.kind === 'lunch' ? 0.8 : 1.2, cityHit.name), 3, seen);
      }
      delete s.mealMinute;
    }
  }

  return {
    destination: { name: cityHit.name, displayName: cityHit.displayName, lat: cityHit.lat, lon: cityHit.lon },
    hotel: { ...input.hotel, resolvedAs: hotel.displayName },
    arrival: { ...input.arrival.place, kind: v.arrivalKind, resolvedAs: arrivalPlace.displayName },
    departure: { ...input.departure.place, kind: v.departureKind, resolvedAs: departurePlace.displayName },
    prefs: v.prefs,
    pace: v.pace,
    sightsConsidered: pois.length,
    days: plan.days,
    unplanned: plan.unplanned.map((p) => ({ name: p.name, category: p.categoryLabel, lat: p.lat, lon: p.lon, mapsUrl: mapsUrl(input.hotel, p) })),
    warnings: plan.warnings,
    lang: language(),
  };
}

export { planTrip, InputError, validate };
