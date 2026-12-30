// -----------------------------------------------------------------------------
// The stop table (gtfs/stops.json), its searches, and what the script that
// generates it makes of the rows of stops.txt.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  fold,
  distanceMeters,
  normalizeRoute,
  placeOfStopId,
  searchStops,
  stopByCode,
  stopIdOwner,
  stopsNear,
  stopTableDate,
} from '../src/api/stops.js';
import { buildStops, stopsJson } from '../scripts/update-stops.mjs';
import { NETWORK, quayOf, stopNameOf } from '../src/network.js';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('no quay has more than 8 stop_ids: each may cost a request', () => {
  const { stops } = JSON.parse(read('gtfs/stops.json'));
  assert.ok(Math.max(...stops.map(([, , , , ids]) => ids.length)) <= 8);
});

test('a quay number gives its name, its position and its stop_ids', () => {
  const stop = stopByCode('30005050');
  assert.equal(stop.name, 'Amsterdam, Dam');
  assert.deepEqual(stop.ids, ['3979806']);
  assert.equal(stopByCode(' 30005050 '), stop);
  // The form of OpenStreetMap and of the national register.
  assert.equal(stopByCode('NL:Q:30005050'), stop);
  // Two stop_ids for one quay.
  assert.deepEqual(stopByCode('30005138').ids, ['4154667', '4228747']);
  // A stop_id is not a quay number.
  assert.equal(stopByCode('3979806'), null);
  assert.equal(stopByCode('99999999'), null);
  assert.equal(stopByCode(null), null);
  assert.equal(stopIdOwner('3979806'), '30005050');
  assert.equal(stopIdOwner(4228747), '30005138');
  assert.equal(stopIdOwner('0'), null);
});

test('the table covers the country, one row a quay, with its terms', () => {
  const table = JSON.parse(read('gtfs/stops.json'));
  assert.ok(table.stops.length > 30_000, `${table.stops.length} stops`);
  assert.ok(table.stops.every((stop) => /^\d{8}$/.test(stop[0]) && stop[1] && stop[4].length > 0));
  assert.equal(new Set(table.stops.map((stop) => stop[0])).size, table.stops.length);
  assert.equal(table.terms, NETWORK.gtfs.termsUrl);
  assert.match(stopTableDate(), /^20\d\d-\d\d-\d\d$/);
});

test('a stop_id standing elsewhere than its quay keeps its own position', () => {
  const text = read('gtfs/stops.json');
  assert.ok(text.length < 4_000_000, `${text.length} characters`);
  const apart = JSON.parse(text).stops.filter((stop) => stop[5]);
  // Hundreds of quays: most of them have all their stop_ids at one place.
  assert.ok(apart.length > 500 && apart.length < 10_000, `${apart.length} quays`);
  for (const [code, , lat, lon, ids, places] of apart) {
    for (const [id, position] of Object.entries(places)) {
      assert.ok(ids.includes(id), `${code}: ${id}`);
      assert.notDeepEqual(position, [lat, lon], `${code}: ${id}`);
      assert.ok(distanceMeters({ lat, lon }, placeOfStopId(stopByCode(code), id)) < 5000, code);
    }
  }
  const [code, , lat, lon, ids, places] = apart[0];
  const [[far, position]] = Object.entries(places);
  const stop = stopByCode(code);
  assert.deepEqual(placeOfStopId(stop, far), { lat: position[0], lon: position[1] });
  const near = ids.find((id) => !places[id]);
  assert.deepEqual(placeOfStopId(stop, near), { lat, lon });
});

test('the stops near a point come closest first, within the radius', () => {
  const near = stopsNear({ lat: 52.37438, lon: 4.89125 }, 200);
  assert.ok(near.length > 1);
  assert.equal(near[0].code, '30005050');
  assert.ok(near.every((stop) => stop.distance <= 200));
  assert.deepEqual(
    near.map((stop) => stop.distance),
    near.map((stop) => stop.distance).sort((a, b) => a - b),
  );
  assert.deepEqual(stopsNear({ lat: 46.5, lon: 7.9 }, 600), []);
});

test('the search matches every word, or the number itself, the exact name first', () => {
  const found = searchStops('dam amsterdam', { limit: 30 }).map((stop) => stop.code);
  assert.ok(found.includes('30005050'), found.join());
  assert.match(searchStops('Amsterdam, Dam')[0].name, /^Amsterdam, Dam( \(|$)/);
  assert.equal(searchStops('30005050')[0].code, '30005050');
  assert.equal(searchStops('NL:Q:30005050')[0].code, '30005050');
  assert.equal(searchStops('amsterdam', { limit: 5 }).length, 5);
  assert.deepEqual(searchStops('   '), []);
  assert.equal(fold("Café 's-Hertogenbosch"), 'cafe s hertogenbosch');
});

test('a route is compared without its leading zeros, in upper case', () => {
  assert.equal(normalizeRoute(' 024 '), '24');
  assert.equal(normalizeRoute('0'), '0');
  assert.equal(normalizeRoute('n85'), 'N85');
});

test('a quay is a row with a national number; its platform follows its name', () => {
  assert.equal(quayOf({ stop_ifopt: 'NL:Q:30005050' }), '30005050');
  // A station, a train platform, a stop abroad, a number of another length.
  for (const value of ['NL:S:30005050', 'IFF:asd', '', undefined, 'NL:Q:3000505', 'NL:Q:300050501'])
    assert.equal(quayOf({ stop_ifopt: value }), null, String(value));
  assert.equal(
    stopNameOf({ stop_name: 'Utrecht,  CS', platform_code: ' C4 ' }),
    'Utrecht, CS (C4)',
  );
  assert.equal(stopNameOf({ stop_name: 'Dam', platform_code: '' }), 'Dam');
  assert.equal(stopNameOf({ stop_name: 'Dam', platform_code: 'see the map' }), 'Dam');
});

test('the rows of a quay become one stop, sorted; the file is one stop a line', () => {
  const stops = buildStops([
    { code: '30000002', id: '9', name: 'B', lat: 52, lon: 5 },
    { code: '30000001', id: '7', name: 'A', lat: 52.1, lon: 5.1 },
    { code: '30000002', id: '10', name: 'B again', lat: 53, lon: 6 },
    { code: '30000002', id: '11', name: 'B', lat: 52, lon: 5 },
  ]);
  assert.deepEqual(stops, [
    ['30000001', 'A', 52.1, 5.1, ['7']],
    ['30000002', 'B', 52, 5, ['10', '11', '9'], { 10: [53, 6] }],
  ]);
  const text = stopsJson('2026-12-24', stops);
  assert.deepEqual(JSON.parse(text), {
    generated: '2026-12-24',
    source: NETWORK.gtfs.url,
    terms: NETWORK.gtfs.termsUrl,
    stops,
  });
  assert.equal(text.trimEnd().split('\n').length, 4);
});

test('the licence and the credit travel with every text', () => {
  assert.equal(NETWORK.gtfs.termsUrl, 'https://gtfs.openov.nl/LICENSE.TXT');
  for (const path of ['README.md', 'docs/en.md', 'docs/fr.md', 'THIRD_PARTY_NOTICES.md']) {
    const text = read(path);
    assert.ok(text.includes(NETWORK.gtfs.termsUrl), `${path} lacks the licence URL`);
    assert.ok(text.includes('Stichting OpenGeo'), `${path} lacks the credit`);
    assert.ok(text.includes('Transitous'), `${path} lacks Transitous`);
  }
});
