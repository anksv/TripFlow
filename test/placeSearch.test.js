import test from 'node:test';
import assert from 'node:assert';
import { rank, toPlace } from '../lib/placeSearch.js';

const f = (name, type, osm, country, cc, state) => ({ properties: { name, type, osm_value: osm, country, countrycode: cc, state } });

test('typing "ber" lists Berlin, Germany first, villages last, no duplicates', () => {
  // Photon's real answer for "ber" (importance order), with a village moved up and a duplicate.
  const photon = [
    f('Bertincourt', 'city', 'village', 'France', 'FR', 'Hauts-de-France'),
    f('Berlin', 'city', 'city', 'Germany', 'DE'),
    f('Bern', 'city', 'city', 'Switzerland', 'CH', 'Bern'),
    f('Bermuda', 'country', 'country', 'Bermuda', 'BM'),
    f('Bergamo', 'city', 'city', 'Italy', 'IT', 'Lombardy'),
    f('Berlin', 'city', 'city', 'Germany', 'DE'),
  ].map(toPlace);
  const names = rank(photon, 'ber').map((p) => (p.isCountry ? p.name : [p.name, p.region, p.country].filter(Boolean).join(', ')));
  assert.deepStrictEqual(names, ['Berlin, Germany', 'Bern, Switzerland', 'Bermuda', 'Bergamo, Lombardy, Italy', 'Bertincourt, Hauts-de-France, France']);
  assert.ok(photon[3].isCountry);
});

test('"lisb" shows the city of Lisbon before the village of Lisberg', () => {
  const photon = [f('Lisberg', 'city', 'village', 'Germany', 'DE', 'Bavaria'), f('Lisbon', 'city', 'city', 'Portugal', 'PT')].map(toPlace);
  assert.deepStrictEqual(rank(photon, 'lisb').map((p) => p.name), ['Lisbon', 'Lisberg']);
});

test('with a country chosen, only its cities are listed', () => {
  const photon = [f('Bern', 'city', 'city', 'Switzerland', 'CH'), f('Berlin', 'city', 'city', 'Germany', 'DE'), f('Germany', 'country', 'country', 'Germany', 'DE')].map(toPlace);
  assert.deepStrictEqual(rank(photon, 'ber', 'de').map((p) => p.name), ['Berlin']);
});
