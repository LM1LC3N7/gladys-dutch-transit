// -----------------------------------------------------------------------------
// "Near my home": the stops suggested from the house location,
// and the connection status that tells the user what to do next.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeGladys } from './helpers/fakeGladys.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';
import { timetable, TIMETABLE_PATH } from './helpers/fixtures.js';
import { resetAll } from './helpers/reset.js';
import { normalizeConfig } from '../src/config.js';
import {
  getSuggestions,
  refreshSuggestions,
  suggestedStopLabel,
} from '../src/devices/suggestions.js';
import { buildDiscoveredDevices } from '../src/devices/index.js';
import { describeStatus, inventory } from '../src/status.js';
import { NETWORK } from '../src/network.js';

const routes = () => ({
  [TIMETABLE_PATH]: timetable(Date.now(), [{ minutes: 3 }, { minutes: 9 }]),
});

beforeEach(resetAll);
afterEach(restoreFetch);

test('the closest stops are suggested, named the way people know them', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  const config = normalizeConfig({ nearby_stops: 3 });

  const found = await refreshSuggestions(gladys, config);

  assert.equal(found.status, 'ok');
  assert.equal(found.stops.length, 3);
  // The house is on Dam square: its closest quay comes first.
  assert.equal(found.stops[0].id, '30005031');

  // Without typing anything, the Discovery screen offers them, each with
  // another name: the quays of a square share theirs.
  const names = buildDiscoveredDevices(gladys, config).map((device) => device.name);
  assert.ok(
    names.every((name) => /^NL – Amsterdam, /.test(name)),
    names.join(),
  );
  assert.ok(names.every((name) => name.startsWith('NL – ')));
  assert.equal(new Set(names).size, 3);
});

test('a suggested stop tells where its routes go', async () => {
  // A house at the very place of the quay the timetable is of.
  stubFetch(routes());
  const gladys = createFakeGladys();
  gladys.houses = [{ id: 'h', name: 'Home', latitude: 52.37438, longitude: 4.89125 }];
  const found = await refreshSuggestions(gladys, normalizeConfig({ nearby_stops: 1 }));
  assert.equal(found.stops[0].id, '30005050');
  assert.equal(found.stops[0].label, 'Amsterdam, Dam (24 → VUmc)');
});

test('the suggestions work without Transitous: the names alone', async () => {
  stubFetch({ [TIMETABLE_PATH]: { status: 503, body: '' } });
  const found = await refreshSuggestions(createFakeGladys(), normalizeConfig({ nearby_stops: 1 }));
  assert.equal(found.stops.length, 1);
});

test('no located house, no permission, nothing wanted: each has its own status', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  const config = normalizeConfig({});

  gladys.houses = [{ id: 'h', name: 'Home', latitude: null, longitude: null }];
  assert.equal((await refreshSuggestions(gladys, config)).status, 'no_location');

  gladys.houses = new Error('HTTP 403');
  assert.equal((await refreshSuggestions(gladys, config)).status, 'no_house');

  const off = normalizeConfig({ nearby_stops: 0 });
  assert.equal((await refreshSuggestions(gladys, off)).status, 'disabled');
});

test('a house far from the network gets nothing to suggest, without failing', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  gladys.houses = [{ id: 'h', name: 'Cottage', latitude: 46.5, longitude: 7.9 }];
  const found = await refreshSuggestions(gladys, normalizeConfig({}));
  assert.equal(found.status, 'ok');
  assert.deepEqual(getSuggestions().stops, []);
});

test('a name the user typed is never prefixed', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  const config = normalizeConfig({ stops: '30005050:My tram, 30005051', nearby_stops: 0 });
  await refreshSuggestions(gladys, config);
  assert.deepEqual(
    buildDiscoveredDevices(gladys, config).map((device) => device.name),
    ['My tram', 'NL – Amsterdam, Waterlooplein'],
  );
});

test('a suggested label: the name, then the first routes and their direction', () => {
  assert.equal(suggestedStopLabel({ code: '1', name: 'Main St' }, null), 'Main St');
  assert.equal(suggestedStopLabel({ code: '1', name: '' }, null), '1');
  const busy = {
    name: 'Hub',
    routes: Array.from({ length: 12 }, (_, index) => ({
      route: String(index + 1),
      headsigns: ['Somewhere far away'],
    })),
  };
  const label = suggestedStopLabel({ code: '1', name: 'Hub' }, busy);
  assert.match(label, /^Hub \(1 → Somewhere far away, 2 → Somewhere far away, …\)$/);
});

test('status: nothing found asks to locate the house', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  gladys.houses = [];
  const nothing = normalizeConfig({});
  await refreshSuggestions(gladys, nothing);
  const status = describeStatus(gladys, nothing);
  assert.equal(status.connected, false);
  assert.match(status.message.fr, /Paramètres → Maisons/);
});

test('status: devices waiting point to the Discovery tab', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  const config = normalizeConfig({ nearby_stops: 2 });
  await refreshSuggestions(gladys, config);

  const status = describeStatus(gladys, config);
  assert.equal(status.connected, true);
  assert.equal(
    status.message.fr,
    'Prêt : 2 arrêts à ajouter. Ouvrez l’onglet « Découverte » de cette ' +
      'intégration et cliquez sur « Ajouter ».',
  );
});

test('status: once everything is added, what is watched', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  const config = normalizeConfig({ nearby_stops: 1 });
  await refreshSuggestions(gladys, config);
  gladys.devices = buildDiscoveredDevices(gladys, config);

  const status = describeStatus(gladys, config);
  assert.equal(status.message.en, `Connected. Watching 1 stop. ${NETWORK.attribution.en}`);
  assert.ok(status.message.fr.endsWith(NETWORK.attribution.fr));
});

test('inventory', () => {
  assert.deepEqual(inventory(3), { en: '3 stops', fr: '3 arrêts' });
  assert.deepEqual(inventory(1), { en: '1 stop', fr: '1 arrêt' });
});
