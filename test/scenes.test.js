// -----------------------------------------------------------------------------
// Scene triggers (computed between two polls) and scene actions.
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
import { departureCrossings, followDepartures, SCENE_TRIGGERS } from '../src/scenes/triggers.js';
import { SCENE_ACTIONS } from '../src/scenes/actions.js';

const STOP_ID = `transit-stop:${DAM}`;
const config = normalizeConfig({ stops: DAM, language: 'fr' });

beforeEach(resetAll);
afterEach(restoreFetch);

const bus = (passage, minutes, route = '24') => ({ passage, route, minutes });
/** The thresholds crossed at each of the reads after the first. */
function crossed(...reads) {
  let before = followDepartures(new Map(), reads[0]);
  return reads.slice(1).map((read) => {
    const thresholds = departureCrossings(before, read).map((crossing) => crossing.threshold);
    before = followDepartures(before, read);
    return thresholds;
  });
}

test('a bus is followed by its trip: every threshold it crosses fires once', () => {
  assert.deepEqual(crossed([bus('A', 11)], [bus('A', 4)]), [[5, 10]]);
  // The next bus taking the place of the one that left is not a crossing.
  assert.deepEqual(crossed([bus('A', 1)], [bus('B', 9)]), [[]]);
  // A bus appearing on the board did not approach.
  assert.deepEqual(crossed([], [bus('A', 2)]), [[]]);
  // Its delay grows, then shrinks: it was already announced at 5.
  assert.deepEqual(crossed([bus('A', 6)], [bus('A', 5)], [bus('A', 8)], [bus('A', 5)]), [
    [5],
    [],
    [],
  ]);
});

/** 10 October 2026, 14:00 in Amsterdam. */
const START = Date.UTC(2026, 9, 10, 12);
/** Poll the stop `minute` minutes after START: only the clock moves. */
async function pollAt(t, gladys, minute, rows, runs = []) {
  resetSources();
  clearPollSchedule();
  if (minute === 0) t.mock.timers.enable({ apis: ['Date'], now: START });
  else t.mock.timers.setTime(START + minute * 60_000);
  stubFetch({
    [TIMETABLE_PATH]: timetable(START, rows),
    [FEED_PATH]: nationalFeed(START, runs, START / 1000 + minute * 60),
  });
  await pollDevice(gladys, { external_id: STOP_ID }, config);
}

test('the same trip today and tomorrow, or on a loop: one event per threshold and passage', async (t) => {
  const thresholds = async (rows) => {
    resetAll();
    t.mock.timers.reset();
    const gladys = createFakeGladys();
    for (let minute = 0; minute <= 17; minute += 1) await pollAt(t, gladys, minute, rows);
    return gladys.sceneEvents.map(({ data }) => data.threshold);
  };
  const once = ['15', '10', '5', '3', '2', '1'];
  const today = { trip: 'A', minutes: 17.5 };
  assert.deepEqual(await thresholds([today, { ...today, minutes: 1457.5, day: '20261011' }]), once);
  assert.deepEqual(await thresholds([today, { ...today, minutes: 47.5 }]), once);
});

test('the departure trigger carries the stop device and the threshold as a string', async (t) => {
  const gladys = createFakeGladys();
  // The delay is part of the wait: 2.5 min on the timetable, 4.5 in reality.
  const rows = [{ trip: 'A', minutes: 5.5 }];
  const runs = [{ trip: 'A', updates: [{ minutes: 5.5, delay: 120 }] }];
  await pollAt(t, gladys, 0, rows, runs);
  assert.deepEqual(gladys.sceneEvents, []);
  await pollAt(t, gladys, 3, rows, runs);
  assert.deepEqual(gladys.sceneEvents, [
    {
      key: SCENE_TRIGGERS.DEPARTURE_APPROACHING,
      data: {
        stop: STOP_ID,
        stop_name: 'NL – Amsterdam, Dam',
        route: '24',
        threshold: '5',
        minutes: 4,
      },
    },
  ]);
});

test('scene action get_next_departures reads now and filters by route', async () => {
  const now = Date.now();
  stubFetch({
    [TIMETABLE_PATH]: timetable(now, [
      { trip: 'A', minutes: 1.5, route: '4' },
      { trip: 'B', minutes: 6.5, route: '24' },
    ]),
    [FEED_PATH]: nationalFeed(now, [{ trip: 'B', updates: [{ minutes: 6.5 }] }]),
  });
  const run = (fields) => SCENE_ACTIONS.get_next_departures(createFakeGladys(), { fields, config });
  // "024" reads as the 24.
  assert.deepEqual(await run({ stop: STOP_ID, route: '024' }), {
    route: '24',
    minutes: 6,
    following_minutes: null,
    summary: '24 6 min',
    count: 1,
  });
  assert.deepEqual(await run({ stop: STOP_ID }), {
    route: '4',
    minutes: 1,
    following_minutes: 6,
    summary: '4 ~1 min · 24 6 min',
    count: 2,
  });
  await assert.rejects(run({}), /Choose a stop/);
});
