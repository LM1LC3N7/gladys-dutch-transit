// -----------------------------------------------------------------------------
// Devices: discovery payloads, polling, publication, manifest actions.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeGladys } from './helpers/fakeGladys.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';
import { DAM, FEED_PATH, nationalFeed, timetable, TIMETABLE_PATH } from './helpers/fixtures.js';
import { resetAll, resetSources } from './helpers/reset.js';
import { assertCoreDevice } from './helpers/coreFeature.js';
import { GLADYS_POLL_FREQUENCIES_MS, normalizeConfig } from '../src/config.js';
import {
  ACTIONS,
  buildBlueprints,
  buildDiscoveredDevices,
  createdEntries,
  deviceName,
  findSelectedBlueprint,
  DeviceSelectionError,
  pollDevice,
  refreshDeviceNow,
} from '../src/devices/index.js';
import { NO_DEPARTURE_MINUTES } from '../src/devices/stop.js';
import { SCENE_ACTIONS } from '../src/scenes/actions.js';
import { WIDGETS } from '../src/widgets/index.js';
import { clearPollSchedule } from '../src/devices/pollSchedule.js';

const STOP_ID = `transit-stop:${DAM}`;
const FILTERED_ID = `transit-stop:${DAM}@4`;

const config = normalizeConfig({
  stops: `${DAM}, ${DAM}@4:Tram to work`,
  max_departures: 2,
  language: 'fr',
});

/** Two trams at Dam: the 24 tracked, 3 min from now; the 4 on its timetable. */
function routes(extra = {}) {
  const now = Date.now();
  return {
    [TIMETABLE_PATH]: timetable(now, [
      { trip: 'A', minutes: 2, route: '24' },
      { trip: 'B', minutes: 9.5, route: '4', headsign: 'Station RAI' },
    ]),
    [FEED_PATH]: nationalFeed(now, [{ trip: 'A', updates: [{ minutes: 2, delay: 90 }] }]),
    ...extra,
  };
}

const valuesOf = (gladys) =>
  Object.fromEntries(
    gladys.published.map((state) => [state.featureExternalId, state.state ?? state.text]),
  );

beforeEach(resetAll);
afterEach(restoreFetch);

test('one device per watched stop, named by the table or by the user', () => {
  const devices = buildDiscoveredDevices(createFakeGladys(), config);
  assert.deepEqual(
    devices.map((device) => [device.external_id, device.name]),
    [
      [STOP_ID, 'NL – Amsterdam, Dam'],
      [FILTERED_ID, 'Tram to work'],
    ],
  );
  const [filtered] = buildDiscoveredDevices(
    createFakeGladys(),
    normalizeConfig({ stops: `${DAM}@4|24` }),
  );
  assert.equal(filtered.name, 'NL – Amsterdam, Dam (4, 24)');
});

test('every discovery payload is one the core accepts', () => {
  for (const device of buildDiscoveredDevices(createFakeGladys(), config)) {
    assert.ok(GLADYS_POLL_FREQUENCIES_MS.includes(device.poll_frequency), device.name);
    assert.equal(device.poll_frequency, 60_000);
    assert.equal(device.should_poll, true, `${device.name} must be scheduled by the core`);
    assert.ok(device.features.every((feature) => feature.read_only === true));
    // 2 departures x (minutes + route) + summary.
    assert.equal(device.features.length, 5);
  }
});

test('every feature has a numeric min and max and the other core fields', () => {
  const gladys = createFakeGladys();
  let features = 0;
  for (const language of ['en', 'fr']) {
    for (let max = 1; max <= 5; max += 1) {
      const cfg = normalizeConfig({ ...config, max_departures: max, language });
      for (const device of buildDiscoveredDevices(gladys, cfg)) {
        features += assertCoreDevice(device, `${device.name} ${max} ${language}`);
      }
    }
  }
  // Two languages, two stops, 2 x max + 1 features for max = 1..5.
  assert.equal(features, 2 * 2 * (3 + 5 + 7 + 9 + 11));
});

test('feature names follow the configured language', () => {
  const gladys = createFakeGladys();
  const [stop] = buildDiscoveredDevices(gladys, normalizeConfig({ ...config, language: 'en' }));
  assert.equal(stop.features[0].name, 'Next departure');
  const [arret] = buildDiscoveredDevices(gladys, config);
  assert.equal(arret.features[0].name, 'Prochain passage');
});

test('polling a stop publishes the board, the scheduled departures marked "~"', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  await pollDevice(gladys, { external_id: STOP_ID }, config);
  assert.deepEqual(valuesOf(gladys), {
    [`${STOP_ID}:departure_1`]: 3,
    [`${STOP_ID}:departure_1_route`]: '24',
    [`${STOP_ID}:departure_2`]: 9,
    [`${STOP_ID}:departure_2_route`]: '4',
    [`${STOP_ID}:departures`]: '24 3 min · 4 ~9 min',
  });
});

test('a missing departure is the sentinel, the route filter applied', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  await pollDevice(gladys, { external_id: FILTERED_ID }, config);
  assert.deepEqual(valuesOf(gladys), {
    [`${FILTERED_ID}:departure_1`]: 9,
    [`${FILTERED_ID}:departure_1_route`]: '4',
    [`${FILTERED_ID}:departure_2`]: NO_DEPARTURE_MINUTES,
    [`${FILTERED_ID}:departure_2_route`]: '',
    [`${FILTERED_ID}:departures`]: '4 ~9 min',
  });
});

test('a quay read in part says so in its summary, its card and its scenes', async () => {
  const now = Date.now();
  const quay = normalizeConfig({ stops: '30005138', language: 'fr' });
  const id = 'transit-stop:30005138';
  stubFetch({
    'stopId=nl-OpenOV_4154667': { status: 400, body: '' },
    'stopId=nl-OpenOV_4228747': timetable(now, [{ minutes: 9.5, stopId: '4228747' }]),
    [FEED_PATH]: nationalFeed(now),
  });
  const gladys = createFakeGladys();
  await pollDevice(gladys, { external_id: id }, quay);
  assert.equal(valuesOf(gladys)[`${id}:departures`], '24 ~9 min (liste incomplète)');
  const card = await WIDGETS.departures(gladys, { settings: { stop: id }, config: quay });
  assert.match(JSON.stringify(card), /Liste incomplète/);
  const read = await SCENE_ACTIONS.get_next_departures(gladys, {
    fields: { stop: id },
    config: { ...quay, language: 'en' },
  });
  assert.equal(read.summary, '24 ~9 min (list incomplete)');
});

test('two devices of the same quay cost one timetable and one feed', async () => {
  const calls = stubFetch(routes());
  const gladys = createFakeGladys();
  await pollDevice(gladys, { external_id: STOP_ID }, config);
  await pollDevice(gladys, { external_id: FILTERED_ID }, config);
  assert.equal(calls.length, 2);
});

test('the ticks inside the interval read nothing; a device just created is read whole', async () => {
  const calls = stubFetch(routes());
  const gladys = createFakeGladys();
  await pollDevice(gladys, { external_id: STOP_ID }, config);
  resetSources();
  await pollDevice(gladys, { external_id: STOP_ID }, config);
  assert.equal(calls.length, 2);

  const before = gladys.published.length;
  await refreshDeviceNow(gladys, { external_id: STOP_ID }, config);
  assert.equal(calls.length, 4);
  assert.equal(gladys.published.length - before, 5);
});

test('unchanged values are not published twice', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  await pollDevice(gladys, { external_id: STOP_ID }, config);
  clearPollSchedule();
  const before = gladys.published.length;
  await pollDevice(gladys, { external_id: STOP_ID }, config);
  assert.equal(gladys.published.length, before);
});

test('a device removed from the configuration is ignored', async () => {
  const calls = stubFetch({});
  await pollDevice(createFakeGladys(), { external_id: 'transit-stop:99999999' }, config);
  assert.equal(calls.length, 0);
});

test('a stop code missing from the stop table says so, and asks nothing', async () => {
  const calls = stubFetch({});
  const unknown = normalizeConfig({ stops: '99999999' });
  const [blueprint] = buildBlueprints(createFakeGladys(), unknown);
  await assert.rejects(blueprint.read(unknown), (err) => {
    assert.match(err.userMessage.fr, /99999999 n’est pas dans la liste nationale des arrêts/);
    assert.match(err.userMessage.en, /99999999 is not in the national stop list/);
    return true;
  });
  assert.equal(calls.length, 0);
});

test('a widget pointing at nothing, or at a removed device, gets an explanation', () => {
  const gladys = createFakeGladys();
  assert.throws(
    () => findSelectedBlueprint(gladys, '', config, 'transit-stop'),
    (err) => err instanceof DeviceSelectionError && /Choose a stop/.test(err.userMessage.en),
  );
  assert.throws(
    () => findSelectedBlueprint(gladys, 'transit-stop:1', config, 'transit-stop'),
    (err) => /no longer in the integration/.test(err.userMessage.en),
  );
  assert.equal(findSelectedBlueprint(gladys, STOP_ID, config, 'transit-stop').type, 'transit-stop');
});

test('a created device keeps refreshing once it is neither typed nor suggested', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  const empty = normalizeConfig({});
  gladys.devices = [
    {
      external_id: FILTERED_ID,
      name: 'Renamed by the user',
      params: [
        { name: 'stop_code', value: DAM },
        { name: 'routes', value: '4' },
      ],
    },
    { external_id: 'other', name: 'No params' },
  ];
  assert.equal(createdEntries(gladys).stops.length, 1);
  const devices = buildDiscoveredDevices(gladys, empty);
  assert.deepEqual(
    devices.map((device) => device.external_id),
    [FILTERED_ID],
  );
  const [blueprint] = buildBlueprints(gladys, empty);
  assert.equal(deviceName(gladys, blueprint, empty), 'Renamed by the user');
  await pollDevice(gladys, { external_id: FILTERED_ID }, empty);
  assert.equal(valuesOf(gladys)[`${FILTERED_ID}:departure_1`], 9);
});

test('the params published read back as the same device', () => {
  const gladys = createFakeGladys();
  const many = normalizeConfig({ stops: `${DAM}@4|24` });
  gladys.devices = buildDiscoveredDevices(gladys, many);
  assert.deepEqual(
    buildDiscoveredDevices(gladys, normalizeConfig({})).map((device) => device.external_id),
    [gladys.devices[0].external_id],
  );
});

test('search_stops lists the codes with the directions of their routes', async () => {
  stubFetch(routes());
  const message = await ACTIONS.search_stops(createFakeGladys(), {
    fields: { query: 'amsterdam dam' },
    config,
  });
  assert.match(message.fr, /^Collez un code dans « Arrêts »/);
  assert.match(
    message.fr,
    /^30005050 — Amsterdam, Dam.* \(4 → Station RAI, 24 → VUmc\)$/m,
    message.fr,
  );
});

test('search_stops still lists the stops when Transitous does not answer', async () => {
  stubFetch({ [TIMETABLE_PATH]: { status: 503, body: '' } });
  const search = (query) => ACTIONS.search_stops(createFakeGladys(), { fields: { query }, config });
  assert.match((await search(DAM)).en, /^30005050 — Amsterdam, Dam$/m);
  assert.match((await search('zzzz qqqq')).en, /No Dutch stop matches/);
  assert.match((await search('a')).en, /at least 2 characters/);
});
