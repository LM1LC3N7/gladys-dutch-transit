// -----------------------------------------------------------------------------
// What the devices show when a source goes wrong: one that keeps failing leaves
// 999 and "no data" on screen, not the last values, and the status line says so.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeGladys } from './helpers/fakeGladys.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';
import { DAM, FEED_PATH, nationalFeed, timetable, TIMETABLE_PATH } from './helpers/fixtures.js';
import { resetAll, resetSources } from './helpers/reset.js';
import { normalizeConfig } from '../src/config.js';
import { pollDevice } from '../src/devices/index.js';
import { clearPollSchedule } from '../src/devices/pollSchedule.js';
import {
  clearOutages,
  LONG_FAILURE_MS,
  OUTAGE_AFTER_MS,
  outageOf,
  recordReadFailure,
  recordReadSuccess,
  setOutageListener,
} from '../src/devices/outage.js';
import { PublishError } from '../src/devices/publish.js';
import { NO_DATA_SUMMARY, NO_DEPARTURE_MINUTES } from '../src/devices/stop.js';
import { clearSceneMemory } from '../src/scenes/triggers.js';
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

const MINUTE = 60_000;
/** The failures, a minute apart, that make an outage: the last one is 3 minutes after the first. */
const OUTAGE_POLLS = 4;
/** The monotonic clock, which moves by a minute at each poll. */
let polls = 0;
const realNow = performance.now.bind(performance);

/** Poll a device a minute later, its interval elapsed. */
async function poll(gladys, externalId) {
  polls += 1;
  clearPollSchedule();
  return pollDevice(gladys, { external_id: externalId }, config).then(
    () => 'ok',
    (err) => err,
  );
}

beforeEach(() => {
  resetAll();
  mock.method(performance, 'now', () => realNow() + polls * MINUTE);
});
afterEach(() => {
  mock.restoreAll();
  restoreFetch();
  setOutageListener(null);
});

test('an outage takes three failures in a row, and three minutes since the first', () => {
  const failure = (key, now) => recordReadFailure(key, null, now);
  const no = { entered: false, inOutage: false, long: false };
  // Every 30 seconds: a hole of a minute and a half is not one.
  for (let now = 0; now < 180_000; now += 30_000) assert.deepEqual(failure('a', now), no);
  assert.deepEqual(failure('a', 180_000), { entered: true, inOutage: true, long: false });
  const later = { entered: false, inOutage: true };
  assert.deepEqual(failure('a', LONG_FAILURE_MS - 1), { ...later, long: false });
  assert.deepEqual(failure('a', LONG_FAILURE_MS), { ...later, long: true });

  // Two failures are not one, however far apart: the third is.
  failure('b', 0);
  assert.deepEqual(failure('b', LONG_FAILURE_MS), no);
  assert.equal(failure('b', LONG_FAILURE_MS + 1).entered, true);

  // A tick may be a little early, and a good read starts the count again.
  for (const now of [0, 1]) failure('c', now);
  assert.equal(failure('c', OUTAGE_AFTER_MS - 1).inOutage, false);
  assert.equal(recordReadSuccess('c'), false);
  for (const now of [0, 1]) failure('c', OUTAGE_AFTER_MS + now);
  assert.equal(failure('c', 2 * OUTAGE_AFTER_MS - 1).inOutage, false);
  assert.equal(failure('c', 2 * OUTAGE_AFTER_MS).entered, true);
  assert.equal(recordReadSuccess('c'), true);
});

test('an outage is explained by its last failure, not by an earlier one', () => {
  const paused = { en: 'Paused.', fr: 'En pause.' };
  const refused = { en: 'Refused.', fr: 'Refusé.' };
  recordReadFailure('a', { userMessage: paused }, 0);
  recordReadFailure('a', { userMessage: paused }, 1);
  recordReadFailure('a', { userMessage: refused }, OUTAGE_AFTER_MS);
  assert.deepEqual(outageOf(['a']), { keys: ['a'], userMessage: refused });
  recordReadFailure('a', new Error('HTTP 500'), OUTAGE_AFTER_MS + 1);
  assert.equal(outageOf(['a']).userMessage, undefined);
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
    // Two minutes: the last values stand (one timeout must not blank a board).
    for (let i = 1; i < OUTAGE_POLLS; i += 1) await poll(gladys, STOP_ID);
    assert.equal(last(gladys, `${STOP_ID}:departure_1`), 2);
    assert.equal(reports, 0);
    // Three: unknown everywhere, and the status line told.
    assert.ok((await poll(gladys, STOP_ID)) instanceof Error);
    assert.equal(
      calls.filter((call) => call.url.includes(path)).length,
      source === 'feed' ? 3 : 1,
      'the paused source is not asked each time',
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
  for (let i = 0; i < OUTAGE_POLLS; i += 1) await poll(gladys, OTHER_ID);
  assert.equal(last(gladys, `${OTHER_ID}:departure_1`), NO_DEPARTURE_MINUTES);
  // The quay read before the failure goes on from the timetable it holds.
  assert.equal(await poll(gladys, STOP_ID), 'ok');
  const status = describeStatus(gladys, config);
  assert.equal(status.connected, true);
  assert.match(status.message.en, /1 device\(s\) show 999/);
  assert.ok(status.message.en.endsWith(NETWORK.attribution.en), status.message.en);
  assert.ok(status.message.fr.endsWith(NETWORK.attribution.fr), status.message.fr);
});

// --- The scenes and the other devices, across a failure -------------------------

/** The source with one vehicle at the stop, this many minutes away. */
const START = Date.now();
const busIn = (minutes) => ({
  [TIMETABLE_PATH]: timetable(START, [
    { trip: 'A', minutes: 5 },
    { trip: 'B', minutes: 90 },
  ]),
  [FEED_PATH]: nationalFeed(START, [
    { trip: 'A', updates: [{ minutes: 5, delay: Math.round((minutes - 5) * 60) }] },
  ]),
});
const FAILING = { [TIMETABLE_PATH]: DOWN, [FEED_PATH]: DOWN };

/** Poll the stop a minute later, its source asked again. */
async function read(gladys, routes) {
  resetSources();
  stubFetch(routes);
  return poll(gladys, STOP_ID);
}

const thresholdsOf = (gladys) =>
  gladys.sceneEvents
    .filter(({ data }) => data.tracking !== 'all')
    .map(({ data }) => data.threshold);

test('a hole of 5 minutes loses no approach, a longer one announces none late', async () => {
  for (const [failures, expected] of [
    [3, ['5', '10', '3']],
    [5, ['5', '10', '3']],
    [6, ['3']],
  ]) {
    clearSceneMemory();
    clearOutages();
    const gladys = createdGladys();
    // Due in 12 minutes, then 4 after the hole: 10 and 5 are crossed in it.
    assert.equal(await read(gladys, busIn(12.5)), 'ok');
    for (let i = 0; i < failures; i += 1) await read(gladys, FAILING);
    assert.equal(await read(gladys, busIn(4.5)), 'ok');
    await read(gladys, busIn(3.5));
    await read(gladys, busIn(3.5));
    assert.deepEqual(thresholdsOf(gladys), expected, `${failures} failures`);
  }
});

test('a vehicle gone during a failure is not announced when the source is back', async () => {
  const gladys = createdGladys();
  for (const failures of [1, 3]) {
    clearSceneMemory();
    clearOutages();
    await read(gladys, busIn(3.5));
    for (let i = 0; i < failures; i += 1) await read(gladys, FAILING);
    assert.equal(await read(gladys, busIn(-0.2)), 'ok');
    assert.deepEqual(thresholdsOf(gladys), [], `${failures} failures`);
  }

  // Seen again since the failure: its marks were crossed between two good reads.
  clearSceneMemory();
  await read(gladys, busIn(3.5));
  await read(gladys, FAILING);
  await read(gladys, busIn(3.5));
  await read(gladys, busIn(-0.2));
  assert.deepEqual(thresholdsOf(gladys), ['1', '2']);
});

test('Gladys refusing the states is no outage of the source', async () => {
  const gladys = createdGladys();
  const accept = gladys.publishStates;
  const refuse = async () => {
    throw new Error('Gladys is restarting');
  };
  gladys.publishStates = refuse;
  for (let i = 0; i < OUTAGE_POLLS + 1; i += 1) {
    const err = await read(gladys, busIn(12.5));
    assert.ok(err instanceof PublishError);
    assert.equal(err.message, 'Gladys is restarting');
  }
  const key = STOP_ID;
  assert.deepEqual(outageOf([key]).keys, []);
  // The source fails: its outage, whatever Gladys does, and over at the first good read.
  for (let i = 0; i < OUTAGE_POLLS; i += 1) {
    assert.ok(!((await read(gladys, FAILING)) instanceof PublishError));
  }
  assert.deepEqual(outageOf([key]).keys, [key]);
  assert.ok((await read(gladys, busIn(12.5))) instanceof PublishError);
  assert.deepEqual(outageOf([key]).keys, []);
  gladys.publishStates = accept;
  assert.equal(await read(gladys, busIn(12.5)), 'ok');
});

test('one stop in error: the other one reads, and starts its scenes', async () => {
  const other = 'NOWHERE1';
  const gladys = createdGladys();
  gladys.devices.push({
    external_id: `transit-stop:${other}`,
    name: 'Unknown stop',
    params: [
      { name: 'stop_code', value: other },
      { name: 'routes', value: '' },
    ],
  });
  for (const minutes of [12.5, 11.5, 10.5, 9.5, 8.5, 7.5]) {
    assert.equal(await read(gladys, busIn(minutes)), 'ok');
    assert.ok((await poll(gladys, `transit-stop:${other}`)) instanceof Error);
  }
  assert.deepEqual(thresholdsOf(gladys), ['10']);
  assert.deepEqual(outageOf([STOP_ID, `transit-stop:${other}`]).keys, [`transit-stop:${other}`]);
  assert.equal(describeStatus(gladys, config).connected, true);
});
