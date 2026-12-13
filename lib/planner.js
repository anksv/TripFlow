// Builds the day-by-day itinerary. Pure: takes ranked POIs and a Transport, does no I/O.
//
// 1. Work out each day's sightseeing window (arrival day starts after the hotel transfer and
//    check-in; departure day ends early enough to collect bags and reach the airport/station).
// 2. Cluster the best POIs geographically, one cluster per day, so each day stays in one area.
// 3. Per day, solve a small orienteering / TSP-with-time-windows problem over the complete graph of
//    travel times: cheapest-insertion (value per minute spent) to choose and order stops, then
//    2-opt to shorten the route, re-checking opening hours and the lunch break on every move.
// 4. Leftover top POIs are offered to any day with spare time.

import { distanceKm, fmtTime, weekdayOf, datesBetween } from './geo.js';
import { t } from './i18n.js';
import { earliestStart } from './openingHours.js';

const PACES = {
  relaxed: { start: 10 * 60, end: 18 * 60, maxStops: 5 },
  normal: { start: 9 * 60, end: 19 * 60, maxStops: 7 },
  packed: { start: 8 * 60 + 30, end: 21 * 60, maxStops: 10 },
};
const LUNCH = { earliest: 12 * 60, preferred: 12 * 60 + 30, latest: 14 * 60, duration: 60 };
const MAX_WAIT = 45;         // minutes we'd accept waiting for a place to open
const CHECK_IN = 30;         // drop bags / check in after arriving at the hotel
const COLLECT_BAGS = 15;     // pick up luggage on the last day
const HUB_BUFFER = { airport: 120, train: 20, bus: 15 }; // be at the hub this long before departure
const MIN_WINDOW = 90;       // shorter than this: no sightseeing that day
const REPEAT_FACTOR = 0.55;  // each extra stop of a category already on the day is worth this much less

/** Sightseeing windows for every date of the trip. */
function planDays(input, transport) {
  const { hotel, arrival, departure } = input;
  const pace = PACES[input.pace] || PACES.normal;
  const dates = datesBetween(arrival.date, departure.date);
  const toHotel = transport.leg(arrival.place, hotel);
  const toHub = transport.leg(hotel, departure.place);
  const leaveHotelBy = departure.time - (HUB_BUFFER[departure.kind] ?? 60) - toHub.minutes;

  return dates.map((date, i) => {
    const first = i === 0;
    const last = i === dates.length - 1;
    let start = pace.start;
    let end = pace.end;
    if (first) start = Math.max(start, arrival.time + toHotel.minutes + CHECK_IN);
    if (last) end = Math.min(end, leaveHotelBy - COLLECT_BAGS);
    return {
      index: i, date, weekday: weekdayOf(date), first, last, start, end,
      sightseeing: end - start >= MIN_WINDOW,
      lunch: start <= LUNCH.latest - 30 && end >= LUNCH.preferred + LUNCH.duration,
      toHotel, toHub, leaveHotelBy,
    };
  });
}

/**
 * Simulates a day visiting `order` from and back to the hotel. Returns null if any stop misses its
 * opening hours (or would mean waiting too long) or the day runs past its end.
 */
function simulate(order, day, hotel, transport) {
  let t = day.start;
  let departAt = day.start;
  let cur = hotel;
  let lunchDone = !day.lunch;
  let travel = 0;
  let wait = 0;
  const steps = [];
  const lunch = () => {
    steps.push({ type: 'lunch', start: t, end: t + LUNCH.duration, at: { lat: cur.lat, lon: cur.lon, name: cur.name } });
    t += LUNCH.duration;
    lunchDone = true;
  };

  for (const p of order) {
    const leg = transport.leg(cur, p);
    if (!lunchDone && (t >= LUNCH.preferred || (t >= LUNCH.earliest && t + leg.minutes + p.duration > LUNCH.latest))) lunch();
    let arrive = t + leg.minutes;
    const start = earliestStart(p.hours, day.weekday, arrive, p.duration);
    if (start == null) return null;
    if (cur === hotel && !steps.length && start > arrive) {
      // First stop not open yet: leave the hotel later instead of waiting outside.
      t = start - leg.minutes;
      departAt = t;
      arrive = start;
    }
    if (start - arrive > MAX_WAIT) return null;
    steps.push({ type: 'travel', start: t, end: arrive, from: cur, to: p, leg });
    steps.push({ type: 'visit', start, end: start + p.duration, poi: p, wait: start - arrive });
    travel += leg.minutes;
    wait += start - arrive;
    t = start + p.duration;
    cur = p;
  }
  const back = transport.leg(cur, hotel);
  if (!lunchDone && t + back.minutes > LUNCH.preferred) lunch();
  steps.push({ type: 'travel', start: t, end: t + back.minutes, from: cur, to: hotel, leg: back, home: true });
  t += back.minutes;
  travel += back.minutes;
  if (t > day.end) return null;
  return { steps, travel, wait, departAt, endTime: t, cost: travel + wait };
}

/** Adds POIs from `pool` by best value per extra minute until nothing more fits. */
function insertGreedy(order, pool, day, hotel, transport, maxStops) {
  let current = simulate(order, day, hotel, transport);
  if (!current) return order;
  const used = new Set(order.map((p) => p.id));
  while (order.length < maxStops) {
    let best = null;
    for (const c of pool) {
      if (used.has(c.id)) continue;
      for (let i = 0; i <= order.length; i++) {
        const trial = [...order.slice(0, i), c, ...order.slice(i)];
        const sim = simulate(trial, day, hotel, transport);
        if (!sim) continue;
        const extra = sim.cost - current.cost + c.duration;
        const same = order.filter((p) => p.category === c.category).length;
        const value = (c.score * REPEAT_FACTOR ** same) / Math.max(extra, 1);
        if (!best || value > best.value) best = { value, trial, sim, c };
      }
    }
    if (!best) break;
    order = best.trial;
    current = best.sim;
    used.add(best.c.id);
  }
  return order;
}

/** 2-opt: reverse segments while that shortens the day and keeps every stop open on arrival. */
function twoOpt(order, day, hotel, transport) {
  let best = simulate(order, day, hotel, transport);
  if (!best) return order;
  let improved = true;
  while (improved) {
    improved = false;
    for (let i = 0; i < order.length - 1; i++) {
      for (let j = i + 1; j < order.length; j++) {
        const trial = [...order.slice(0, i), ...order.slice(i, j + 1).reverse(), ...order.slice(j + 1)];
        const sim = simulate(trial, day, hotel, transport);
        if (sim && sim.cost < best.cost - 0.5) {
          order = trial;
          best = sim;
          improved = true;
        }
      }
    }
  }
  return order;
}

/** k-means on lat/lon with deterministic farthest-point seeding from the best POI. */
function cluster(points, k) {
  if (k <= 1 || points.length <= k) return points.length <= k ? points.map((p) => [p]) : [points];
  const centers = [points[0]];
  while (centers.length < k) {
    let far = null;
    let farD = -1;
    for (const p of points) {
      const d = Math.min(...centers.map((c) => distanceKm(c, p))) * Math.sqrt(p.score);
      if (d > farD) { farD = d; far = p; }
    }
    centers.push({ lat: far.lat, lon: far.lon });
  }
  let groups = [];
  for (let iter = 0; iter < 25; iter++) {
    groups = centers.map(() => []);
    for (const p of points) {
      let bi = 0;
      for (let i = 1; i < centers.length; i++) if (distanceKm(centers[i], p) < distanceKm(centers[bi], p)) bi = i;
      groups[bi].push(p);
    }
    let moved = false;
    groups.forEach((g, i) => {
      if (!g.length) return;
      const lat = g.reduce((s, p) => s + p.lat, 0) / g.length;
      const lon = g.reduce((s, p) => s + p.lon, 0) / g.length;
      if (Math.abs(lat - centers[i].lat) + Math.abs(lon - centers[i].lon) > 1e-6) moved = true;
      centers[i] = { lat, lon };
    });
    if (!moved) break;
  }
  return groups.filter((g) => g.length);
}

/**
 * A day trip to `town`: the sightseeing window there is the day's window less the ride out and
 * back, and the day's route starts and ends in the town's centre instead of at the hotel.
 */
function tripWindow(day, hotel, town, transport) {
  const base = { lat: town.lat, lon: town.lon, name: town.name };
  const go = transport.leg(hotel, base);
  const back = transport.leg(base, hotel);
  const start = day.start + go.minutes;
  const end = day.end - back.minutes;
  return { base, go, back, window: { ...day, start, end, sightseeing: end - start >= MIN_WINDOW } };
}

function routeDay(pool, day, hotel, transport, maxStops) {
  let order = insertGreedy([], pool, day, hotel, transport, maxStops);
  order = twoOpt(order, day, hotel, transport);
  order = insertGreedy(order, pool, day, hotel, transport, maxStops); // 2-opt may have freed time
  return twoOpt(order, day, hotel, transport);
}

/**
 * @param input {{ hotel, arrival:{date,time,place,kind}, departure:{date,time,place,kind}, pace }}
 * @param pois ranked POIs (best first), each with hours/duration/score
 */
function buildItinerary(input, pois, transport, dayTrip = null) {
  const pace = PACES[input.pace] || PACES.normal;
  const hotel = { ...input.hotel, name: input.hotel.name || t('hotel') };
  const days = planDays(input, transport);
  // dayTrip { index, town, pois }: that day goes to another town, with its own sights.
  const tripDay = dayTrip ? days[dayTrip.index] : null;
  const active = days.filter((d) => d.sightseeing && d !== tripDay);
  const warnings = [];

  // Only consider as many POIs as the trip could plausibly use (x3 for choice), near the hotel first.
  const capacity = active.reduce((s, d) => s + Math.min(pace.maxStops, Math.ceil((d.end - d.start) / 75)), 0);
  const candidates = pois.slice(0, Math.max(12, capacity * 3));

  // One cluster per sightseeing day; the richest cluster goes to the longest day.
  const groups = cluster(candidates, active.length)
    .sort((a, b) => b.reduce((s, p) => s + p.score, 0) - a.reduce((s, p) => s + p.score, 0));
  const byLength = [...active].sort((a, b) => (b.end - b.start) - (a.end - a.start));
  const poolOf = new Map();
  byLength.forEach((d, i) => poolOf.set(d.index, groups[i] || []));

  const orders = new Map();
  const used = new Set();
  for (const d of byLength) {
    const pool = poolOf.get(d.index).filter((p) => !used.has(p.id));
    const order = routeDay(pool, d, hotel, transport, pace.maxStops);
    order.forEach((p) => used.add(p.id));
    orders.set(d.index, order);
  }
  // Second pass: any day with spare time may take good POIs left over from other clusters.
  for (const d of byLength) {
    const rest = candidates.filter((p) => !used.has(p.id));
    let order = insertGreedy(orders.get(d.index), rest, d, hotel, transport, pace.maxStops);
    order = twoOpt(order, d, hotel, transport);
    order.forEach((p) => used.add(p.id));
    orders.set(d.index, order);
  }

  if (tripDay) {
    const { base, window } = tripWindow(tripDay, hotel, dayTrip.town, transport);
    orders.set(tripDay.index, window.sightseeing ? routeDay(dayTrip.pois, window, base, transport, pace.maxStops) : []);
  }
  const result = days.map((d) => renderDay(d, orders.get(d.index) || [], input, hotel, transport, d === tripDay ? dayTrip.town : null));
  if (!active.length) warnings.push(t('warn.noTime'));
  days.filter((d) => d.last && d.leaveHotelBy < d.start).forEach(() => warnings.push(t('warn.departEarly')));
  const unplanned = candidates.filter((p) => !used.has(p.id)).slice(0, 8);
  return { days: result, orders: days.map((d) => orders.get(d.index) || []), unplanned, warnings };
}

/** Day -> list of display steps with clock times. `town`: the day is a day trip there. */
function renderDay(d, order, input, hotel, transport, town = null) {
  const steps = [];
  const trip = town ? tripWindow(d, hotel, town, transport) : null;
  const base = trip ? trip.base : hotel;
  const w = trip ? trip.window : d;
  const sim = w.sightseeing && order.length ? simulate(order, w, base, transport) : null;
  const tripMinutes = trip ? trip.go.minutes + trip.back.minutes : 0;
  const endTime = sim ? sim.endTime + (trip ? trip.back.minutes : 0) : null;

  if (d.first) {
    steps.push({ kind: 'arrive', time: fmtTime(input.arrival.time), title: t('step.arrive', { place: input.arrival.place.name }), point: input.arrival.place });
    steps.push({ kind: 'travel', time: fmtTime(input.arrival.time), endTime: fmtTime(input.arrival.time + d.toHotel.minutes), title: t('step.to', { place: hotel.name }), leg: d.toHotel });
    steps.push({ kind: 'hotel', time: fmtTime(input.arrival.time + d.toHotel.minutes), title: t('step.checkIn'), point: hotel });
  }

  if (sim) {
    const leave = sim.departAt - (trip ? trip.go.minutes : 0);
    steps.push({ kind: 'depart', time: fmtTime(leave), title: t('step.leave', { place: hotel.name }), point: hotel });
    if (trip) {
      steps.push({ kind: 'travel', time: fmtTime(leave), endTime: fmtTime(sim.departAt), title: t('step.tripTo', { place: base.name }), leg: trip.go });
    }
    let n = 0;
    for (const s of sim.steps) {
      if (s.type === 'travel' && s.leg.km < 0.05) continue; // already there (a sight in the town centre)
      if (s.type === 'travel') {
        const home = trip ? t('step.backToTown', { place: base.name }) : t('step.backTo', { place: hotel.name });
        steps.push({ kind: 'travel', time: fmtTime(s.start), endTime: fmtTime(s.end), title: s.home ? home : t('step.to', { place: s.to.name }), leg: s.leg });
      } else if (s.type === 'visit') {
        n += 1;
        const p = s.poi;
        steps.push({
          kind: 'visit', n, time: fmtTime(s.start), endTime: fmtTime(s.end),
          title: p.name, subtitle: p.categoryLabel, point: { lat: p.lat, lon: p.lon },
          wait: s.wait > 0 ? t('step.wait', { time: fmtTime(s.start), min: s.wait }) : null,
          hours: p.hoursText, hoursUnverified: !p.hoursText, website: p.website, wikipedia: p.wikipedia, famous: p.famous,
        });
      } else if (s.type === 'lunch') {
        steps.push({ kind: 'lunch', time: fmtTime(s.start), endTime: fmtTime(s.end), title: t('step.lunch', { place: s.at.name || t('step.here') }), point: { lat: s.at.lat, lon: s.at.lon }, mealMinute: s.start, restaurants: [] });
      }
    }
    if (trip) {
      steps.push({ kind: 'travel', time: fmtTime(sim.endTime), endTime: fmtTime(endTime), title: t('step.backTo', { place: hotel.name }), leg: trip.back });
    }
    if (!d.last) steps.push({ kind: 'hotel', time: fmtTime(endTime), title: t('step.backAt', { place: hotel.name }), point: hotel });
  } else if (trip && !d.last) {
    steps.push({ kind: 'note', time: fmtTime(d.start), title: t('step.tripNoTime', { place: base.name }) });
  } else if (d.sightseeing && !d.last) {
    steps.push({ kind: 'note', time: fmtTime(d.start), title: t('step.free') });
  }

  const dinnerAt = Math.max(19 * 60 + 30, (endTime ?? d.start) + 30);
  if (!d.last && dinnerAt < 22 * 60) {
    steps.push({ kind: 'dinner', time: fmtTime(dinnerAt), title: t('step.dinner'), point: hotel, mealMinute: dinnerAt, restaurants: [] });
  }
  if (input.prefs?.includes('nightlife') && !d.last) {
    steps.push({ kind: 'nightlife', time: fmtTime(Math.max(dinnerAt + 90, 21 * 60 + 30)), title: t('step.evening'), point: hotel, venues: [] });
  }

  if (d.last) {
    steps.push({ kind: 'hotel', time: fmtTime(d.leaveHotelBy - COLLECT_BAGS), title: t('step.checkOut'), point: hotel });
    steps.push({ kind: 'travel', time: fmtTime(d.leaveHotelBy), endTime: fmtTime(d.leaveHotelBy + d.toHub.minutes), title: t('step.to', { place: input.departure.place.name }), leg: d.toHub });
    steps.push({ kind: 'leave', time: fmtTime(input.departure.time), title: t('step.depart', { place: input.departure.place.name }), point: input.departure.place, note: t('step.beThere', { time: fmtTime(d.leaveHotelBy + d.toHub.minutes), min: HUB_BUFFER[input.departure.kind] ?? 60 }) });
  }

  const visits = steps.filter((s) => s.kind === 'visit');
  return {
    date: d.date,
    weekday: t('weekdays')[d.weekday],
    title: trip ? t('day.trip', { place: base.name })
      : t(d.first && d.last ? 'day.both' : d.first ? 'day.arrival' : d.last ? 'day.departure' : 'day.sights', { n: visits.length }),
    window: w.sightseeing ? `${fmtTime(w.start)}–${fmtTime(w.end)}` : null,
    travelMinutes: sim ? sim.travel + tripMinutes : 0,
    ...(trip ? { dayTrip: { name: base.name, lat: base.lat, lon: base.lon } } : {}),
    steps,
  };
}

export { PACES, LUNCH, HUB_BUFFER, MIN_WINDOW, planDays, simulate, twoOpt, insertGreedy, cluster, routeDay, renderDay, tripWindow, buildItinerary };
