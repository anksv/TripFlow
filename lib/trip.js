// Glues the pieces together, in two steps so the first result comes quickly:
//
// planTrip(): validates the request, geocodes, fetches the sights (one Overpass query) and plans
//   every day with estimated travel times. Days come back with `pending: true`.
// loadDay(plan, i): one small Overpass query for that day only (stops around its sights, the
//   hotel and an airport or station; restaurants and bars around its meal points), then re-routes
//   the day with real public transport and adds the lunch, dinner and evening suggestions.
//
// Which sights go on which day is decided in the first step, because sharing them fairly needs all
// of them at once; loadDay only re-orders a day (and may drop a sight that no longer fits).
//
// A day trip (body.dayTrip) takes the longest full day: the town's sights are fetched with the
// city's, and that day runs hotel → town → its sights → hotel. dayTripIdeas() suggests towns.

import { distanceKm, parseTime, weekdayOf } from './geo.js';
import { geocode, fetchSights, fetchDayData, fetchTowns, fetchSitelinks } from './osm.js';
import { rankPois, PREFERENCES, FAITHS } from './places.js';
import { Transport, toStops, mapsUrl } from './transport.js';
import { buildItinerary, planDays, routeDay, renderDay, tripWindow, PACES } from './planner.js';
import { parseOpeningHours, isOpenAt } from './openingHours.js';
import { t, setLanguage, language } from './i18n.js';

const MAX_DAYS = 14;
const HOTEL_AREA_KM = 5;       // extra search circle around a hotel far from the centre
const MIN_SIGHTS_PER_DAY = 4;  // below this, "famous only" is relaxed
const PICKED_HOTEL_MAX_KM = 80; // a hotel position from the dropdown further than this is ignored
const HOTEL_MAX_KM = 30;       // a typed hotel or area is only looked up this close to the city
const HUB_MAX_KM = 150;        // airports can be far out (Frankfurt-Hahn, Paris-Beauvais)
const FAR_HOTEL_KM = 15;       // a hotel further than this from the centre gets a warning
const STOP_KM = 1;            // stops searched around each of a day's places
const HUB_STOP_KM = 2.2;      // and around an airport or station, which is large
const LUNCH_KM = 0.8;         // lunch is between sights, so stay close
const DINNER_KM = 1.2;        // dinner is from the hotel and may be a short ride
const BAR_KM = 1.5;
const DAY_TRIP_MIN_KM = 12;     // closer than this is part of the city, not a day trip
const DAY_TRIP_MAX_KM = 200;
const DAY_TRIP_IDEAS_KM = 150;  // how far the suggestions reach
const TOWN_KM = 4;              // sights searched around a day-trip town's centre
const DIETS = ['vegetarian', 'vegan', 'halal', 'kosher', 'gluten_free'];
const HUB_WORDS = { airport: 'airport', train: 'train station', bus: 'bus station' };

class InputError extends Error {}

function splitDateTime(value, label) {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(String(value || ''));
  if (!m) throw new InputError(t('err.dateTime', { field: label }));
  return { date: m[1], time: parseTime(m[2]) };
}

/**
 * Typed place -> position, within `maxKm` of the city. Text with the city name added first; then the
 * text alone, but only around the city: unbounded, "Rome Train station" finds a shuttle bus stop
 * named "… to Train Station" in Civitavecchia, 62 km away, and the whole trip runs from there.
 */
async function locate(text, cityHit, label, maxKm) {
  const q = String(text || '').trim();
  if (!q) throw new InputError(t('err.required', { field: label }));
  const near = (hit) => hit && distanceKm(hit, cityHit) <= maxKm;
  const withCity = await geocode(`${q}, ${cityHit.name}`);
  if (near(withCity)) return withCity;
  const around = await geocode(q, { near: { lat: cityHit.lat, lon: cityHit.lon, km: maxKm } });
  if (near(around)) return around;
  throw new InputError(t('err.notNear', { field: label, q, city: cityHit.name }));
}

/** "Shuttle Bus …, Via …, Borgo Odescalchi, Civitavecchia, Roma Capitale, …" -> a short where. */
function shortPlace(hit) {
  return String(hit.displayName || hit.name || '').split(',').slice(0, 2).join(',').trim();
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
  const diets = (Array.isArray(body.diet) ? body.diet : []).filter((d) => DIETS.includes(d));
  // Faiths whose places of worship may be planned; none chosen, or all of them, means no filter.
  const chosen = Array.isArray(body.faiths) ? FAITHS.filter((f) => body.faiths.includes(f)) : FAITHS;
  const faiths = chosen.length && chosen.length < FAITHS.length ? chosen : null;
  const dayTrip = String(body.dayTrip || '').trim();
  return {
    city, arrival, departure, prefs, pace, diets, faiths, dayTrip,
    arrivalKind: kind(body.arrivalKind), departureKind: kind(body.departureKind),
  };
}

function radiusKm(cityHit, override) {
  if (override > 0) return override;
  if (!cityHit.bbox) return 6;
  const [s, n, w, e] = cityHit.bbox;
  const diag = distanceKm({ lat: s, lon: w }, { lat: n, lon: e });
  return Math.min(15, Math.max(5, diag / 2));
}

/** The dietary needs a restaurant says it caters for (OSM diet:*=yes|only, or its cuisine). */
function dietsOf(t) {
  const yes = (k) => t[`diet:${k}`] === 'yes' || t[`diet:${k}`] === 'only';
  const cuisine = String(t.cuisine || '').toLowerCase();
  const out = new Set();
  if (yes('vegan') || /\bvegan\b/.test(cuisine)) out.add('vegan');
  if (yes('vegetarian') || out.has('vegan') || /\bvegetarian\b/.test(cuisine)) out.add('vegetarian');
  if (yes('halal') || /halal/.test(cuisine)) out.add('halal');
  if (yes('kosher') || /kosher/.test(cuisine)) out.add('kosher');
  if (yes('gluten_free') || /gluten.?free/.test(cuisine)) out.add('gluten_free');
  return [...out];
}

function rankFood(elements, point, minute, date, wantAmenities, maxKm, city, diets = []) {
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
      const has = dietsOf(t);
      const matched = diets.filter((d) => has.includes(d));
      // A place that caters for every chosen diet beats a nearer one that doesn't (8 = 2 km).
      if (diets.length) score += matched.length === diets.length ? 8 : matched.length * 2;
      return {
        diets: matched,
        dietOk: diets.length > 0 && matched.length === diets.length,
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
  const hotel = picked || await locate(body.hotel, cityHit, t('field.hotel'), HOTEL_MAX_KM);
  const hubText = (text, kind) => String(text || '').trim() || `${cityHit.name} ${HUB_WORDS[kind]}`;
  const arrivalText = hubText(body.arrivalPlace, v.arrivalKind);
  const departureText = hubText(body.departurePlace, v.departureKind);
  const arrivalPlace = await locate(arrivalText, cityHit, t('field.arrivalPoint'), HUB_MAX_KM);
  const departurePlace = departureText.toLowerCase() === arrivalText.toLowerCase()
    ? arrivalPlace
    : await locate(departureText, cityHit, t('field.departurePoint'), HUB_MAX_KM);

  const town = v.dayTrip ? await locateTown(v.dayTrip, body.dayTripPoint, cityHit) : null;

  const km = radiusKm(cityHit, Number(options.searchRadiusKm));
  // Always the city centre (that's where most sights are); a hotel near or past the edge of that
  // circle adds its own neighbourhood too.
  const areas = [{ center: cityHit, km }];
  if (distanceKm(cityHit, hotel) > km - HOTEL_AREA_KM) areas.push({ center: hotel, km: HOTEL_AREA_KM });
  if (town) areas.push({ center: town, km: TOWN_KM });
  progress(t('progress.sights', { city: cityHit.name }));
  const sightEls = await fetchSights(areas);
  const wikidataIds = sightEls.map((el) => el.tags?.wikidata).filter(Boolean);
  progress(t('progress.fame'));
  const sitelinks = await fetchSitelinks(wikidataIds).catch((e) => {
    console.warn(`Wikidata unavailable, ranking without popularity: ${e.message}`);
    return {};
  });
  const warnings = [];
  const hotelKm = distanceKm(cityHit, hotel);
  if (hotelKm > FAR_HOTEL_KM) {
    warnings.push(t('warn.farHotel', { km: Math.round(hotelKm), city: cityHit.name, place: shortPlace(hotel) }));
  }
  // The day-trip town's sights came with the city's; keep them apart.
  const inTown = (el) => town && distanceKm(town, { lat: el.lat ?? el.center?.lat, lon: el.lon ?? el.center?.lon }) <= TOWN_KM + 0.5;
  const cityEls = sightEls.filter((el) => !inTown(el));
  const townEls = sightEls.filter(inTown);
  let pois = rankPois(cityEls, v.prefs, sitelinks, v.faiths);
  // "Famous only" can leave too little to fill the trip (or nothing, where few sights have
  // Wikipedia articles); then fill up with lesser-known ones rather than plan empty days.
  const tripDays = (Date.parse(v.departure.date) - Date.parse(v.arrival.date)) / 864e5 + 1;
  if (v.prefs.includes('famous') && pois.length < tripDays * MIN_SIGHTS_PER_DAY) {
    const relaxed = rankPois(cityEls, v.prefs.filter((p) => p !== 'famous'), sitelinks, v.faiths);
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
    diets: v.diets,
  };
  progress(t('progress.route'));
  // No stops yet: travel times are estimated from distance until a day is loaded.
  const estimate = new Transport([], { estimate: true });
  const dayTrip = town ? chooseTripDay(input, town, townEls, v, sitelinks, estimate, warnings) : null;
  const plan = buildItinerary(input, pois, estimate, dayTrip);
  plan.warnings.unshift(...warnings);
  plan.days.forEach((d) => { d.pending = true; });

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
    // What loadDay needs, kept with the plan (it is saved in the browser and must stay plain JSON).
    basis: {
      input, city: cityHit.name, sights: plan.orders.map((order) => order.map(slimPoi)),
      dayTrip: dayTrip ? { index: dayTrip.index, town: dayTrip.town } : null,
    },
  };
}

/** The fields routing and display use; drops OSM tags and ranking details. */
function slimPoi(p) {
  const keep = ['id', 'name', 'lat', 'lon', 'category', 'categoryLabel', 'duration', 'hours', 'hoursText', 'famous', 'website', 'wikipedia', 'score'];
  return Object.fromEntries(keep.map((k) => [k, p[k]]));
}

/** Points closer than 200 m to one already in the list add nothing to a search: skip them. */
function spread(points) {
  const out = [];
  for (const p of points) if (!out.some((q) => distanceKm(q, p) < 0.2 && q.km >= p.km)) out.push(p);
  return out;
}

/**
 * Day `index` of a plan from planTrip, with real public transport and meal suggestions.
 * Returns the new day; the plan itself is not changed.
 * @param options {{ lang?: 'en'|'de' }}
 */
async function loadDay(plan, index, options = {}) {
  setLanguage(options.lang || plan.lang);
  const { input, city, sights } = plan.basis;
  const pace = PACES[input.pace] || PACES.normal;
  const hotel = { ...input.hotel, name: input.hotel.name || t('hotel') };
  const pool = sights[index] || [];
  const town = plan.basis.dayTrip?.index === index ? plan.basis.dayTrip.town : null;
  const last = index === plan.days.length - 1;
  const nightlife = input.prefs?.includes('nightlife') && !last;

  const at = (p, km) => ({ lat: p.lat, lon: p.lon, km });
  const stopPoints = spread([
    at(hotel, STOP_KM),
    ...(town ? [at(town, HUB_STOP_KM)] : []), // the town's station is often outside its centre
    ...pool.map((p) => at(p, STOP_KM)),
    ...(index === 0 ? [at(input.arrival.place, HUB_STOP_KM)] : []),
    ...(last ? [at(input.departure.place, HUB_STOP_KM)] : []),
  ]);
  // Lunch happens next to a sight (or the hotel); dinner and drinks near the hotel.
  const mealPoints = spread([at(hotel, DINNER_KM), ...pool.map((p) => at(p, LUNCH_KM))]);
  const elements = await fetchDayData(stopPoints, mealPoints, nightlife ? [at(hotel, BAR_KM)] : []);

  const transport = new Transport(toStops(elements));
  const d = planDays(input, transport)[index];
  let order = [];
  if (town) {
    const { base, window } = tripWindow(d, hotel, town, transport);
    if (window.sightseeing && pool.length) order = routeDay(pool, window, base, transport, pace.maxStops);
  } else if (d.sightseeing && pool.length) {
    order = routeDay(pool, d, hotel, transport, pace.maxStops);
  }
  const day = renderDay(d, order, input, hotel, transport, town);
  const diets = input.diets || [];
  const place = town ? town.name : city; // for the restaurants' map links

  // Don't suggest a restaurant again that another loaded day already suggests.
  const seen = new Set(plan.days.filter((x, i) => i !== index && !x.pending)
    .flatMap((x) => x.steps.flatMap((s) => [...(s.restaurants || []), ...(s.venues || [])].map((r) => r.name))));
  for (const s of day.steps) {
    if (s.kind === 'nightlife') {
      s.venues = pick(rankFood(elements, s.point, 22 * 60, day.date, ['bar', 'pub', 'nightclub'], BAR_KM, place), 3, seen);
    } else if (s.kind === 'lunch' || s.kind === 'dinner') {
      s.restaurants = pick(rankFood(elements, s.point, s.mealMinute, day.date, ['restaurant'], s.kind === 'lunch' ? LUNCH_KM : DINNER_KM, place, diets), 3, seen);
      // OSM lists diets for few restaurants: say so rather than suggest places that may not fit.
      if (diets.length && !s.restaurants.some((r) => r.dietOk)) {
        s.dietNote = t('ui.noDietMatch', { diets: diets.map((x) => t(`diet.${x}`)).join(', ') });
      }
    }
    delete s.mealMinute;
  }
  return day;
}

/** The town of a day trip: the position picked from the list, or the name looked up near the city. */
async function locateTown(text, point, cityHit) {
  const label = t('field.dayTrip');
  let town;
  if (point && Number.isFinite(point.lat) && Number.isFinite(point.lon)) {
    town = { lat: point.lat, lon: point.lon, name: text.split(',')[0].trim() };
  } else {
    const hit = await geocode(text, { near: { lat: cityHit.lat, lon: cityHit.lon, km: DAY_TRIP_MAX_KM } });
    if (!hit) throw new InputError(t('err.notNear', { field: label, q: text, city: cityHit.name }));
    town = { lat: hit.lat, lon: hit.lon, name: hit.name };
  }
  const km = distanceKm(town, cityHit);
  if (km < DAY_TRIP_MIN_KM) throw new InputError(t('err.dayTripClose', { place: town.name, city: cityHit.name, km: Math.round(km) }));
  if (km > DAY_TRIP_MAX_KM) throw new InputError(t('err.dayTripFar', { place: town.name, km: Math.round(km), max: DAY_TRIP_MAX_KM }));
  return town;
}

/**
 * Which day goes to the town: the longest full day (not arrival or departure day). Null, with a
 * warning, when the trip has no such day or the town has no sights in the data.
 */
function chooseTripDay(input, town, townEls, v, sitelinks, transport, warnings) {
  const days = planDays(input, transport).filter((d) => !d.first && !d.last && d.sightseeing);
  if (!days.length) {
    warnings.push(t('warn.noTripDay', { place: town.name }));
    return null;
  }
  const day = days.reduce((a, b) => ((b.end - b.start) > (a.end - a.start) ? b : a));
  let pois = rankPois(townEls, v.prefs, sitelinks, v.faiths);
  // A small town has few famous sights or few of your interests: take what it has.
  if (pois.length < 3) pois = rankPois(townEls, [], sitelinks, v.faiths);
  if (!pois.length) {
    warnings.push(t('warn.noTripSights', { place: town.name }));
    return null;
  }
  return { index: day.index, town, pois };
}

/**
 * Towns worth a day trip from a city: cities and towns 25–150 km away, the best known first
 * (Wikipedia articles in many languages). [{ name, lat, lon, km, sitelinks }]
 * @param city {{ lat, lon }}
 */
async function dayTripIdeas(city, { lang = 'en', limit = 8 } = {}) {
  const els = await fetchTowns(city, DAY_TRIP_IDEAS_KM);
  const sitelinks = await fetchSitelinks(els.map((el) => el.tags?.wikidata).filter(Boolean)).catch(() => ({}));
  return els
    .map((el) => ({
      name: el.tags[`name:${lang}`] || el.tags['name:en'] || el.tags.name,
      lat: el.lat, lon: el.lon,
      km: Math.round(distanceKm(city, el)),
      sitelinks: sitelinks[el.tags.wikidata] || 0,
    }))
    .filter((x) => x.name && x.km >= 25)
    .sort((a, b) => b.sitelinks - a.sitelinks)
    .slice(0, limit);
}

export { planTrip, loadDay, dayTripIdeas, dietsOf, InputError, validate, DIETS };
