import test from 'node:test';
import assert from 'node:assert';
import { rank, toPlace, rankNearby, toSpot } from '../lib/placeSearch.js';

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

const spot = (name, key, value, lon, lat, extra = {}) => ({ properties: { name, osm_key: key, osm_value: value, city: 'Lisbon', ...extra }, geometry: { coordinates: [lon, lat] } });

test('hotel search keeps hotels and areas, drops shops, merges a hotel mapped twice', () => {
  const photon = [
    spot('Tivoli', 'amenity', 'theatre', -9.146, 38.72),
    spot('Hotel Tivoli', 'tourism', 'hotel', -9.1465, 38.7221, { street: 'Avenida da Liberdade', housenumber: '185', district: 'Santo António' }),
    spot('Hotel Tivoli', 'tourism', 'hotel', -9.1466, 38.7223, { street: 'Avenida da Liberdade', housenumber: '179', district: 'Santo António' }),
    spot('Quiosque Tivoli', 'shop', 'lottery', -9.14, 38.71),
    spot('Hotel Tivoli Oriente', 'tourism', 'hotel', -9.096, 38.765, { street: 'Avenida Dom João II' }),
    spot('Tivolibairro', 'place', 'locality', -9.15, 38.73),
    spot('Baixa', 'place', 'suburb', -9.137, 38.711),
    spot('Baixa', 'place', 'quarter', -9.139, 38.714), // the same area mapped twice, ~400 m apart
  ].map(toSpot);
  const out = rankNearby(photon).map((s) => `${s.kind}:${s.name}`);
  assert.deepStrictEqual(out, ['stay:Hotel Tivoli', 'stay:Hotel Tivoli Oriente', 'area:Baixa', 'area:Tivolibairro']);
  assert.strictEqual(rankNearby(photon)[0].detail, 'Avenida da Liberdade 185, Santo António, Lisbon');
});
