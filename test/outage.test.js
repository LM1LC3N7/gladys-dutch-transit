// -----------------------------------------------------------------------------
// What the devices show when a source goes wrong: one that keeps failing leaves
// 999 and "no data" on screen, not the last values, and the status line says so.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeGladys } from './helpers/fakeGladys.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';
import { DAM, FEED_PATH, nationalFeed, timetable, TIMETABLE_PATH } from './helpers/fixtures.js';
import { resetAll, resetSources } from './helpers/reset.js';
import { normalizeConfig } from '../src/config.js';
import { pollDevice } from '../src/devices/index.js';
import { clearPollSchedule } from '../src/devices/pollSchedule.js';
import {
  OUTAGE_AFTER_FAILURES,
  OUTAGE_AFTER_MS,
  recordReadFailure,
  recordReadSuccess,
  setOutageListener,
} from '../src/devices/outage.js';
import { NO_DATA_SUMMARY, NO_DEPARTURE_MINUTES } from '../src/devices/stop.js';
import { describeStatus } from '../src/status.js';
import { NETWORK } from '../src/network.js';

const STOP_ID = `transit-stop:${DAM}`;
const OTHER = '30005051';
const OTHER_ID = `transit-stop:${OTHER}`;
const DOWN = { status: 503, body: 'down' };

const config = normalizeConfig({ stops: DAM, language: 'fr', max_departures: 2 });

function createdGladys(codes = [DAM]) {
  const gladys = createFakeGladys();
  gladys.devices = codes.map((code) => ({
    external_id: `transit-stop:${code}`,
    name: `Stop ${code}`,
    params: [
      { name: 'stop_code', value: code },
      { name: 'routes', value: '' },
    ],
  }));
  return gladys;
}

function working() {
  const now = Date.now();
  return {
    [TIMETABLE_PATH]: timetable(now, [{ trip: 'A', minutes: 2.5 }]),
    [FEED_PATH]: nationalFeed(now, [{ trip: 'A', updates: [{ minutes: 2.5 }] }]),
  };
}

const last = (gladys, feature) => {
  const entry = gladys.published.filter((item) => item.featureExternalId === feature).at(-1);
  return entry?.state ?? entry?.text;
};

/** Poll a device as if its interval had elapsed. */
async function poll(gladys, externalId) {
  clearPollSchedule();
  return pollDevice(gladys, { external_id: externalId }, config).then(
    () => 'ok',
    (err) => err,
  );
}

beforeEach(resetAll);
afterEach(() => {
  restoreFetch();
  setOutageListener(null);
});

test('an outage starts at the third failure in a row, or 5 minutes after the first', () => {
  assert.equal(OUTAGE_AFTER_FAILURES, 3);
  assert.deepEqual(recordReadFailure('a', null, 0), { entered: false, inOutage: false });
  assert.deepEqual(recordReadFailure('a', null, 1), { entered: false, inOutage: false });
  assert.deepEqual(recordReadFailure('a', null, 2), { entered: true, inOutage: true });
  assert.deepEqual(recordReadFailure('a', null, 3), { entered: false, inOutage: true });

  recordReadFailure('b', null, 0);
  assert.equal(recordReadFailure('b', null, OUTAGE_AFTER_MS - 1).entered, false);
  recordReadSuccess('b');
  recordReadFailure('b', null, OUTAGE_AFTER_MS);
  // A success in between starts the count again.
  assert.equal(recordReadFailure('b', null, OUTAGE_AFTER_MS + 1).inOutage, false);

  recordReadFailure('c', null, 0);
  assert.equal(recordReadFailure('c', null, OUTAGE_AFTER_MS).entered, true);
});

for (const [source, path] of [
  ['feed', FEED_PATH],
  ['timetable', TIMETABLE_PATH],
]) {
  test(`a stop whose ${source} keeps failing shows 999 and "no data", then recovers`, async () => {
    const gladys = createdGladys();
    let reports = 0;
    setOutageListener(() => {
      reports += 1;
    });
    stubFetch(working());
    assert.equal(await poll(gladys, STOP_ID), 'ok');
    assert.equal(last(gladys, `${STOP_ID}:departure_1`), 2);
    assert.equal(last(gladys, `${STOP_ID}:departure_1_route`), '24');

    resetSources();
    const calls = stubFetch({ ...working(), [path]: DOWN });
    // Two failures: the last values stand (one timeout must not blank a board).
    await poll(gladys, STOP_ID);
    await poll(gladys, STOP_ID);
    assert.equal(last(gladys, `${STOP_ID}:departure_1`), 2);
    assert.equal(reports, 0);
    // The third: unknown everywhere, and the status line told.
    assert.ok((await poll(gladys, STOP_ID)) instanceof Error);
    assert.equal(
      calls.filter((call) => call.url.includes(path)).length,
      1,
      'the paused source is not asked again',
    );
    assert.equal(last(gladys, `${STOP_ID}:departure_1`), NO_DEPARTURE_MINUTES);
    assert.equal(last(gladys, `${STOP_ID}:departure_2`), NO_DEPARTURE_MINUTES);
    assert.equal(last(gladys, `${STOP_ID}:departure_1_route`), '');
    assert.equal(last(gladys, `${STOP_ID}:departures`), NO_DATA_SUMMARY.fr);
    assert.equal(reports, 1);
    const published = gladys.published.length;
    await poll(gladys, STOP_ID);
    assert.equal(gladys.published.length, published, 'the unknown states are published once');

    const status = describeStatus(gladys, config);
    assert.equal(status.connected, false, 'every created device is down');
    assert.match(status.message.en, /Every device shows 999/);

    // Back: real values again, and the status line told.
    resetSources();
    stubFetch(working());
    assert.equal(await poll(gladys, STOP_ID), 'ok');
    assert.equal(last(gladys, `${STOP_ID}:departure_1`), 2);
    assert.equal(reports, 2);
    assert.equal(describeStatus(gladys, config).connected, true);
    assert.doesNotMatch(describeStatus(gladys, config).message.en, /999/);
  });
}

test('one stop in outage, another still publishing: connected, the credit stays', async () => {
  const gladys = createdGladys([DAM, OTHER]);
  const { [TIMETABLE_PATH]: board, ...feed } = working();
  // The timetable of one quay is gone; the pause is per answer, not needed here.
  stubFetch({ OpenOV_4172824: DOWN, [TIMETABLE_PATH]: board, ...feed });
  assert.equal(await poll(gladys, STOP_ID), 'ok');
  for (let i = 0; i < OUTAGE_AFTER_FAILURES; i += 1) await poll(gladys, OTHER_ID);
  assert.equal(last(gladys, `${OTHER_ID}:departure_1`), NO_DEPARTURE_MINUTES);
  // The quay read before the failure goes on from the timetable it holds.
  assert.equal(await poll(gladys, STOP_ID), 'ok');
  const status = describeStatus(gladys, config);
  assert.equal(status.connected, true);
  assert.match(status.message.en, /1 device\(s\) show 999/);
  assert.ok(status.message.en.endsWith(NETWORK.attribution.en), status.message.en);
  assert.ok(status.message.fr.endsWith(NETWORK.attribution.fr), status.message.fr);
});

test('an outage drops the scene memory: no event across the hole', async () => {
  const gladys = createdGladys();
  const at = (minutes) => {
    resetSources();
    const now = Date.now();
    stubFetch({
      ...working(),
      [TIMETABLE_PATH]: timetable(now, [{ trip: 'A', minutes }]),
      [FEED_PATH]: nationalFeed(now, [{ trip: 'A', updates: [{ minutes }] }]),
    });
  };
  at(12.5);
  await poll(gladys, STOP_ID);
  resetSources();
  stubFetch({ ...working(), [FEED_PATH]: DOWN });
  for (let i = 0; i < OUTAGE_AFTER_FAILURES; i += 1) await poll(gladys, STOP_ID);
  at(4.5);
  assert.equal(await poll(gladys, STOP_ID), 'ok');
  assert.deepEqual(gladys.sceneEvents, []);
});
