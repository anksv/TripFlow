// Turns raw OpenStreetMap elements into scored points of interest.

import { distanceKm } from './geo.js';
import { parseOpeningHours } from './openingHours.js';
import { t as tr, language } from './i18n.js';

/** Preference keys the UI offers; labels are t('pref.<key>'). */
const PREFERENCES = Object.fromEntries(
  ['famous', 'museums', 'history', 'hidden', 'nature', 'religious', 'markets', 'nightlife'].map((k) => [k, k]),
);

/** Faiths whose places of worship can be kept or left out; labels are t('faith.<key>'). */
const FAITHS = ['christian', 'muslim', 'hindu', 'buddhist', 'jewish', 'sikh', 'other'];
// OSM religion=* values with their own choice; anything else (jain, shinto, taoist…) is 'other'.
const faithOf = (religion) => (religion ? (FAITHS.includes(religion) ? religion : 'other') : null);

// Visit length (minutes), fallback weekly hours when OSM has none, and which preferences it serves.
const CATEGORIES = {
  museum: { duration: 120, hours: 'Mo-Su 10:00-18:00', prefs: ['museums'] },
  gallery: { duration: 75, hours: 'Mo-Su 10:00-18:00', prefs: ['museums'] },
  castle: { duration: 105, hours: 'Mo-Su 10:00-17:00', prefs: ['history'] },
  monument: { duration: 25, hours: '24/7', prefs: ['history'] },
  ruins: { duration: 45, hours: 'Mo-Su 09:00-18:00', prefs: ['history'] },
  religious: { duration: 35, hours: 'Mo-Su 09:00-18:00', prefs: ['religious'] },
  viewpoint: { duration: 30, hours: 'Mo-Su 07:00-21:00', prefs: ['nature'] },
  park: { duration: 50, hours: 'Mo-Su 07:00-21:00', prefs: ['nature'] },
  market: { duration: 45, hours: 'Mo-Sa 08:00-18:00', prefs: ['markets'] },
  zoo: { duration: 150, hours: 'Mo-Su 09:00-18:00', prefs: ['nature'] },
  attraction: { duration: 60, hours: 'Mo-Su 09:00-19:00', prefs: [] },
};

function categoryOf(t) {
  if (t.tourism === 'museum') return 'museum';
  if (t.tourism === 'gallery') return 'gallery';
  if (t.tourism === 'zoo' || t.tourism === 'aquarium') return 'zoo';
  if (['castle', 'palace', 'fort'].includes(t.historic)) return 'castle';
  if (t.amenity === 'place_of_worship' || ['church', 'monastery', 'cathedral'].includes(t.historic)) return 'religious';
  if (['monument', 'memorial', 'city_gate'].includes(t.historic)) return 'monument';
  if (['ruins', 'archaeological_site'].includes(t.historic)) return 'ruins';
  if (t.tourism === 'viewpoint') return 'viewpoint';
  if (t.leisure === 'park' || t.leisure === 'garden') return 'park';
  if (t.amenity === 'marketplace') return 'market';
  if (t.tourism === 'attraction') return 'attraction';
  return null;
}

function pointOf(el) {
  if (el.lat != null) return { lat: el.lat, lon: el.lon };
  if (el.center) return { lat: el.center.lat, lon: el.center.lon };
  return null;
}

/** OSM element -> POI (without score), or null when it is not a sight. */
function toPoi(el) {
  const t = el.tags || {};
  const name = t[`name:${language()}`] || t['name:en'] || t.name;
  const point = pointOf(el);
  const category = categoryOf(t);
  if (!name || !point || !category) return null;
  const meta = CATEGORIES[category];
  const parsed = parseOpeningHours(t.opening_hours);
  return {
    id: `${el.type}/${el.id}`,
    name,
    localName: t.name !== name ? t.name : undefined,
    ...point,
    category,
    categoryLabel: tr(`cat.${category}`),
    duration: meta.duration,
    hours: parsed || parseOpeningHours(meta.hours),
    hoursText: parsed ? t.opening_hours : null,
    famous: Boolean(t.wikidata || t.wikipedia),
    website: t.website || t['contact:website'] || null,
    wikipedia: t.wikipedia || null,
    wikidata: t.wikidata || null,
    sitelinks: 0, // filled in from Wikidata: how many Wikipedias have an article on it
    prefs: meta.prefs,
    tags: { tourism: t.tourism, heritage: t.heritage, fee: t.fee },
    faith: category === 'religious' ? faithOf(t.religion) : null,
  };
}

const WELL_KNOWN = 8; // Wikipedia articles in this many languages = a well-known sight

/** Well-known by Wikipedia coverage; without popularity data, any Wikipedia/Wikidata link counts. */
function isWellKnown(p, popularityKnown) {
  if (!popularityKnown || !p.wikidata) return p.famous;
  return p.sitelinks >= WELL_KNOWN;
}

/** Higher is better. Returns -1 when the POI must not be planned at all for these preferences. */
function scorePoi(p, prefs, popularityKnown = false) {
  const want = new Set(prefs);
  const wellKnown = isWellKnown(p, popularityKnown);
  if (want.has('famous') && !wellKnown) return -1;

  // Popularity: articles in many Wikipedias = a sight people travel for (Eiffel Tower ~200,
  // a parish church 2-5). Without Wikidata, a Wikipedia link still counts for something.
  let s = p.sitelinks ? 1 + Math.min(7, Math.log2(1 + p.sitelinks)) : p.famous ? 2 : 0.5;
  if (p.tags.tourism === 'attraction') s += 1;
  if (p.tags.heritage) s += 0.5;
  if (p.hoursText) s += 0.3;
  if (p.website) s += 0.2;

  const matches = p.prefs.filter((k) => want.has(k)).length;
  s += Math.min(matches, 2) * 3;
  const lesserKnown = !wellKnown;
  if (want.has('hidden') && lesserKnown) s += 3;
  if (want.has('famous')) s += 1;

  const specific = [...want].filter((k) => k !== 'famous' && k !== 'hidden' && k !== 'nightlife');
  if (specific.length && matches === 0 && !(want.has('hidden') && lesserKnown)) s *= 0.35;
  return s;
}

/**
 * Score, filter and de-duplicate (OSM often has the same sight as a node and a building).
 * `sitelinks` maps Wikidata ids to their Wikipedia article counts.
 * `faiths`: if given, places of worship of other faiths are left out (e.g. temples but no mosques);
 * one whose faith is not recorded in OSM is kept.
 */
function rankPois(elements, prefs, sitelinks = null, faiths = null) {
  const popularityKnown = Boolean(sitelinks && Object.keys(sitelinks).length);
  const pois = [];
  for (const el of elements) {
    const p = toPoi(el);
    if (!p) continue;
    if (faiths && p.faith && !faiths.includes(p.faith)) continue;
    p.sitelinks = sitelinks?.[p.wikidata] || 0;
    p.famous = isWellKnown(p, popularityKnown);
    p.score = scorePoi(p, prefs, popularityKnown);
    if (p.score > 0) pois.push(p);
  }
  pois.sort((a, b) => b.score - a.score);
  const kept = [];
  for (const p of pois) {
    const dup = kept.some((k) => (k.name === p.name && distanceKm(k, p) < 0.4)
      || (p.wikidata && k.wikidata === p.wikidata)
      || distanceKm(k, p) < 0.03);
    if (!dup) kept.push(p);
  }
  return kept;
}

export { PREFERENCES, CATEGORIES, FAITHS, toPoi, scorePoi, rankPois };
