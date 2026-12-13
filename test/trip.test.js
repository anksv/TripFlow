// The whole pipeline (lib/trip.js) with the map services stubbed: no network.
// Scenario from a real report: hotel 18 km from the centre (Whitefield, Bengaluru), "famous only".
import test from 'node:test';
import assert from 'node:assert';
import { planTrip, loadDay, dietsOf } from '../lib/trip.js';
import { rankPois } from '../lib/places.js';
import { Transport } from '../lib/transport.js';

const CENTRE = { lat: 12.97, lon: 77.59 };
const HOTEL = { lat: 12.97, lon: 77.759 }; // ~18 km east
const AIRPORT = { lat: 13.2, lon: 77.71 };

const el = (id, lat, lon, tags) => ({ type: 'node', id, lat, lon, tags });
// Well-known sights near the centre (many Wikipedia languages), minor ones near the hotel.
const SIGHTS = [
  el(1, 12.95, 77.585, { name: 'Botanical Garden', leisure: 'garden', wikidata: 'Q1' }),
  el(2, 12.998, 77.592, { name: 'City Palace', historic: 'palace', tourism: 'attraction', wikidata: 'Q2' }),
  el(3, 12.979, 77.591, { name: 'Parliament House', tourism: 'attraction', wikidata: 'Q3' }),
  el(4, 12.959, 77.574, { name: 'Summer Palace', historic: 'palace', wikidata: 'Q4' }),
  el(5, 12.975, 77.597, { name: 'Modern Art Gallery', tourism: 'gallery', wikidata: 'Q5' }),
  el(6, 12.973, 77.596, { name: 'Science Museum', tourism: 'museum', wikidata: 'Q6' }),
  el(7, 12.97, 77.75, { name: 'Local Temple', amenity: 'place_of_worship', wikidata: 'Q7' }),
  el(8, 12.972, 77.765, { name: 'Lake Viewpoint', tourism: 'viewpoint' }),
];
const SITELINKS = { Q1: 30, Q2: 25, Q3: 22, Q4: 12, Q5: 9, Q6: 15, Q7: 1 };
const RESTAURANTS = [
  el(200, 12.9702, 77.7595, { name: 'Hotel Curry House', amenity: 'restaurant', cuisine: 'indian', opening_hours: 'Mo-Su 11:00-23:00' }),
  el(201, 12.9505, 77.5855, { name: 'Garden Cafe', amenity: 'restaurant', cuisine: 'cafe' }),
  el(202, 12.9715, 77.7605, { name: 'Green Leaf', amenity: 'restaurant', 'diet:vegetarian': 'only' }),
];
// A town ~37 km north for day trips, with sights of its own.
const TOWN = { lat: 13.3, lon: 77.59 };
const TOWN_SIGHTS = [
  el(300, 13.301, 77.591, { name: 'Hill Fort', historic: 'fort', wikidata: 'Q30' }),
  el(301, 13.298, 77.586, { name: 'Town Museum', tourism: 'museum', wikidata: 'Q31' }),
  el(302, 13.303, 77.595, { name: 'Old Temple', amenity: 'place_of_worship', religion: 'hindu', wikidata: 'Q32' }),
];
const STOPS = [
  el(100, 12.976, 77.59, { name: 'Central', railway: 'station', station: 'subway' }),
  el(101, 12.97, 77.755, { name: 'Hotel Metro', railway: 'station', station: 'subway' }),
  el(102, 12.996, 77.59, { name: 'North', railway: 'station', station: 'subway' }),
  el(103, 12.952, 77.586, { name: 'South', railway: 'station', station: 'subway' }),
];

function nominatim(q, bounded) {
  const hit = (name, p, extra = {}) => [{ name, display_name: `${name}, Test`, lat: String(p.lat), lon: String(p.lon), category: 'place', type: 'x', ...extra }];
  if (/whitefield/i.test(q)) return hit('Whitefield', HOTEL);
  // Like "Rome Train station": nothing with the city name, a namesake far away without it.
  if (/train station hotel/i.test(q)) {
    if (/testcity/i.test(q)) return [];
    return bounded ? hit('Central Station Hotel', { lat: 12.977, lon: 77.571 }) : hit('Shuttle to Train Station Hotel', { lat: 13.5, lon: 77.1 });
  }
  if (/faraway inn/i.test(q)) return bounded ? [] : hit('Faraway Inn', { lat: 14.5, lon: 76 });
  if (/hilltown/i.test(q)) return bounded ? hit('Hilltown', TOWN) : [];
  if (/emptytown/i.test(q)) return hit('Emptytown', { lat: 10, lon: 70 }, { boundingbox: ['9.9', '10.1', '69.9', '70.1'] });
  if (/airport/i.test(q)) return hit('City Airport', AIRPORT);
  return hit('Testcity', CENTRE, { boundingbox: ['12.75', '13.2', '77.35', '77.85'] });
}

function stubFetch(log) {
  return async (url, init = {}) => {
    const u = String(url);
    const json = (v) => new Response(JSON.stringify(v), { headers: { 'Content-Type': 'application/json' } });
    if (u.includes('nominatim')) return json(nominatim(new URL(u).searchParams.get('q'), new URL(u).searchParams.get('bounded') === '1'));
    if (u.includes('wikidata')) {
      const ids = new URL(u).searchParams.get('ids').split('|');
      const sitelinks = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`l${i}wiki`, {}]));
      return json({ entities: Object.fromEntries(ids.map((id) => [id, { sitelinks: sitelinks(SITELINKS[id] || 0) }])) });
    }
    const query = decodeURIComponent(String(init.body).replace(/^data=/, ''));
    log.push(query);
    if (query.includes('"tourism"')) return json({ elements: /\(13\.26\d+,/.test(query) ? [...SIGHTS, ...TOWN_SIGHTS] : SIGHTS });
    if (query.includes('public_transport')) return json({ elements: [...STOPS, ...RESTAURANTS] }); // one day's data
    return json({ elements: [] });
  };
}

const TRIP = {
  destination: 'Testcity', hotel: 'Whitefield', arrivalAt: '2027-03-03T09:00', departureAt: '2027-03-05T20:00',
  arrivalKind: 'airport', departureKind: 'airport', pace: 'normal',
};

test('a hotel far from the centre still gets the centre\'s sights, and "famous only" never plans empty days', async (t) => {
  const log = [];
  t.mock.method(globalThis, 'fetch', stubFetch(log));
  const plan = await planTrip({ ...TRIP, prefs: ['famous', 'museums'] });

  const sightsQuery = log.find((q) => q.includes('"tourism"'));
  assert.ok(sightsQuery.includes('(12.83511,77.45158,13.10489,77.72842)'), 'searches the city centre (15 km)');
  assert.ok(sightsQuery.includes('(12.92504,77.71286,13.01496,77.80514)'), 'and the hotel area (5 km)');
  assert.strictEqual(log.length, 1, 'only the sights are fetched up front, no stops or restaurants');

  const visits = plan.days.flatMap((d) => d.steps.filter((s) => s.kind === 'visit').map((s) => s.title));
  assert.ok(visits.includes('Botanical Garden') && visits.includes('City Palace'), `centre sights planned: ${visits}`);
  assert.ok(plan.warnings.some((w) => /well-known sight/.test(w)), 'says that lesser-known places filled up the days');
});

test('no sights at all gives a clear warning instead of silent empty days', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const u = String(url);
    if (u.includes('nominatim') || u.includes('wikidata')) return stubFetch([])(url, init);
    return new Response(JSON.stringify({ elements: [] }));
  });
  const plan = await planTrip({ ...TRIP, destination: 'Emptytown', hotel: 'Emptytown Inn', prefs: [] });
  assert.ok(plan.warnings.some((w) => /No sights found/.test(w)), plan.warnings.join(' | '));
});

test('the whole plan comes out in German with lang "de"', async (t) => {
  t.mock.method(globalThis, 'fetch', stubFetch([]));
  try {
    const plan = await planTrip({ ...TRIP, prefs: ['famous', 'museums'] }, { lang: 'de' });
    assert.strictEqual(plan.lang, 'de');
    assert.strictEqual(plan.days[0].weekday, 'Mittwoch'); // 2027-03-03
    assert.strictEqual(plan.days[0].title, 'Anreisetag');
    const titles = plan.days.flatMap((d) => d.steps.map((s) => s.title));
    assert.ok(titles.includes('Einchecken / Gepäck abgeben'), titles.join(' | '));
    assert.ok(plan.warnings.some((w) => /bekannte Orte gefunden/.test(w)), plan.warnings.join(' | '));
    const legs = plan.days.flatMap((d) => d.steps.filter((s) => s.leg).map((s) => s.leg.text));
    assert.ok(legs.every((l) => !/^(Walk|Taxi \/ ride-hail|Metro)/.test(l)), legs.join(' | '));
  } finally {
    const { setLanguage } = await import('../lib/i18n.js');
    setLanguage('en');
  }
});

test('a hotel picked from the dropdown is used by its position, not looked up by name', async (t) => {
  const log = [];
  t.mock.method(globalThis, 'fetch', stubFetch(log));
  const point = { lat: 12.98, lon: 77.6 };
  const plan = await planTrip({ ...TRIP, hotel: 'Some Boutique Hotel', hotelPoint: point, prefs: [] });
  assert.deepStrictEqual([plan.hotel.lat, plan.hotel.lon], [point.lat, point.lon]);
  assert.strictEqual(plan.hotel.name, 'Some Boutique Hotel');
});

test('a picked hotel position far from the destination is ignored (destination changed later)', async (t) => {
  t.mock.method(globalThis, 'fetch', stubFetch([]));
  const plan = await planTrip({ ...TRIP, hotelPoint: { lat: 48.85, lon: 2.35 }, prefs: [] }); // Paris
  assert.deepStrictEqual([plan.hotel.lat, plan.hotel.lon], [HOTEL.lat, HOTEL.lon]); // looked up "Whitefield"
});

test('a day is loaded on its own: real stops, re-routed, with restaurants', async (t) => {
  const log = [];
  t.mock.method(globalThis, 'fetch', stubFetch(log));
  const plan = await planTrip({ ...TRIP, prefs: ['famous', 'museums'] });
  assert.ok(plan.days.every((d) => d.pending), 'the first plan is rough');
  const rough = plan.days[1].steps.filter((s) => s.leg && s.leg.mode !== 'walk');
  assert.ok(rough.length && rough.every((s) => s.leg.estimated), rough.map((s) => s.leg.text).join(' | '));

  const before = log.length;
  const day = await loadDay(JSON.parse(JSON.stringify(plan)), 1); // as saved in the browser
  assert.strictEqual(log.length - before, 1, 'one query for the day');
  const dayQuery = log.at(-1);
  assert.ok(dayQuery.includes('"bus_stop"') && dayQuery.includes('"restaurant"'), 'stops and restaurants together');
  assert.ok(!dayQuery.includes('around:2200'), 'no airport stops on a middle day');
  assert.ok(!day.pending);
  const legs = day.steps.filter((s) => s.leg);
  assert.ok(legs.some((s) => s.leg.mode === 'transit' && s.leg.fromStop), legs.map((s) => s.leg.text).join(' | '));
  assert.ok(legs.every((s) => !s.leg.estimated));
  const dinner = day.steps.find((s) => s.kind === 'dinner');
  assert.strictEqual(dinner.restaurants[0].name, 'Hotel Curry House');
  assert.strictEqual(dinner.mealMinute, undefined);

  // The arrival day also looks for stops around the airport.
  await loadDay(plan, 0);
  assert.ok(log.at(-1).includes('around:2200,13.20000,77.71000'));
});

test('a typed hotel is looked up near the city, not at a namesake far away', async (t) => {
  t.mock.method(globalThis, 'fetch', stubFetch([]));
  const plan = await planTrip({ ...TRIP, hotel: 'Train Station Hotel', prefs: [] });
  assert.deepStrictEqual([plan.hotel.lat, plan.hotel.lon], [12.977, 77.571]);
  assert.ok(!plan.warnings.some((w) => /km from the centre/.test(w)), plan.warnings.join(' | '));
});

test('a hotel found only far from the city is refused with a clear message', async (t) => {
  t.mock.method(globalThis, 'fetch', stubFetch([]));
  await assert.rejects(planTrip({ ...TRIP, hotel: 'Faraway Inn', prefs: [] }), /could not find "Faraway Inn" in or near Testcity/);
});

test('a hotel well outside the centre gets a warning', async (t) => {
  t.mock.method(globalThis, 'fetch', stubFetch([]));
  const plan = await planTrip({ ...TRIP, prefs: [] }); // Whitefield, ~18 km out
  assert.ok(plan.warnings.some((w) => /18 km from the centre of Testcity \(Whitefield, Test\)/.test(w)), plan.warnings.join(' | '));
});

test('places of worship of faiths you did not pick are left out; untagged ones stay', () => {
  const pw = (id, name, religion) => el(id, 12.97, 77.59 + id / 1000, { name, amenity: 'place_of_worship', wikidata: `Q${id}`, ...(religion ? { religion } : {}) });
  const els = [pw(1, 'St Mary', 'christian'), pw(2, 'Grand Mosque', 'muslim'), pw(3, 'Shiva Temple', 'hindu'), pw(4, 'Old Shrine', 'jain'), pw(5, 'Chapel', null)];
  const names = (faiths) => rankPois(els, ['religious'], null, faiths).map((p) => p.name).sort();
  assert.deepStrictEqual(names(['hindu']), ['Chapel', 'Shiva Temple']);
  assert.deepStrictEqual(names(['hindu', 'other']), ['Chapel', 'Old Shrine', 'Shiva Temple']);
  assert.strictEqual(names(null).length, 5);
});

test('a restaurant\'s diets come from diet:* tags or its cuisine', () => {
  assert.deepStrictEqual(dietsOf({ 'diet:vegan': 'only' }).sort(), ['vegan', 'vegetarian']);
  assert.deepStrictEqual(dietsOf({ cuisine: 'turkish;halal' }), ['halal']);
  assert.deepStrictEqual(dietsOf({ 'diet:vegetarian': 'no', cuisine: 'pizza' }), []);
  assert.deepStrictEqual(dietsOf({ 'diet:gluten_free': 'yes' }), ['gluten_free']);
});

test('restaurants that suit your diet come first, and you are told when none nearby do', async (t) => {
  t.mock.method(globalThis, 'fetch', stubFetch([]));
  const veg = await planTrip({ ...TRIP, prefs: [], diet: ['vegetarian'] });
  const day = await loadDay(veg, 1);
  const dinner = day.steps.find((s) => s.kind === 'dinner');
  assert.strictEqual(dinner.restaurants[0].name, 'Green Leaf');
  assert.deepStrictEqual(dinner.restaurants[0].diets, ['vegetarian']);
  assert.strictEqual(dinner.dietNote, undefined);

  const kosher = await planTrip({ ...TRIP, prefs: [], diet: ['kosher'] });
  const dinner2 = (await loadDay(kosher, 1)).steps.find((s) => s.kind === 'dinner');
  assert.match(dinner2.dietNote, /Kosher/);
});

test('rides between towns are estimated by train, not as a city bus or taxi', () => {
  const leg = new Transport([]).leg({ lat: 41.9, lon: 12.5 }, { lat: 41.9 + 40 / 111.2, lon: 12.5 });
  assert.strictEqual(leg.mode, 'transit');
  assert.match(leg.text, /Train or regional bus/);
  assert.ok(leg.minutes > 50 && leg.minutes < 100, String(leg.minutes));
});

test('a day trip takes the full middle day: ride out, the town\'s sights, ride back', async (t) => {
  const log = [];
  t.mock.method(globalThis, 'fetch', stubFetch(log));
  const plan = await planTrip({ ...TRIP, prefs: ['famous', 'museums'], dayTrip: 'Hilltown' });
  const trip = plan.days[1];
  assert.strictEqual(trip.title, 'Day trip to Hilltown');
  assert.deepStrictEqual(trip.dayTrip, { name: 'Hilltown', lat: TOWN.lat, lon: TOWN.lon });
  const visits = trip.steps.filter((s) => s.kind === 'visit').map((s) => s.title);
  assert.ok(visits.length && visits.every((v) => TOWN_SIGHTS.some((x) => x.tags.name === v)), visits.join(' | '));
  const others = plan.days.filter((d, i) => i !== 1).flatMap((d) => d.steps.filter((s) => s.kind === 'visit').map((s) => s.title));
  assert.ok(others.every((v) => !TOWN_SIGHTS.some((x) => x.tags.name === v)), 'town sights only on the trip day');
  const legs = trip.steps.filter((s) => s.leg);
  assert.strictEqual(legs[0].title, 'Day trip to Hilltown');
  assert.match(legs[0].leg.text, /Train or regional bus/);
  assert.match(legs.at(-1).title, /^Back to Whitefield/);

  const loaded = await loadDay(plan, 1);
  assert.strictEqual(loaded.title, 'Day trip to Hilltown');
  assert.ok(log.at(-1).includes('around:2200,13.30000,77.59000'), 'stops around the town');
});

test('a day trip needs a full day and a town that is not part of the city', async (t) => {
  t.mock.method(globalThis, 'fetch', stubFetch([]));
  const short = await planTrip({ ...TRIP, departureAt: '2027-03-04T20:00', prefs: [], dayTrip: 'Hilltown' });
  assert.ok(short.warnings.some((w) => /No full day left for the day trip/.test(w)), short.warnings.join(' | '));
  await assert.rejects(planTrip({ ...TRIP, prefs: [], dayTrip: 'Close', dayTripPoint: { lat: 12.99, lon: 77.6 } }), /only 2 km from Testcity/);
});
