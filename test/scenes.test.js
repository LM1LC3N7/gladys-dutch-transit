// -----------------------------------------------------------------------------
// Scene triggers (computed between two polls) and scene actions.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { GladysApiError } from '@gladysassistant/integration-sdk';
import { createFakeGladys } from './helpers/fakeGladys.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';
import { DAM, FEED_PATH, nationalFeed, timetable, TIMETABLE_PATH } from './helpers/fixtures.js';
import { resetAll, resetSources } from './helpers/reset.js';
import { normalizeConfig } from '../src/config.js';
import { pollDevice } from '../src/devices/index.js';
import { clearPollSchedule } from '../src/devices/pollSchedule.js';
import {
  departureCrossings,
  FORGET_RUN_MS,
  forgetSceneReading,
  publishSceneEvents,
  SCENE_TRIGGERS,
} from '../src/scenes/triggers.js';
import { createStopBlueprint } from '../src/devices/stop.js';
import { SCENE_ACTIONS } from '../src/scenes/actions.js';

const STOP_ID = `transit-stop:${DAM}`;
const config = normalizeConfig({ stops: DAM, language: 'fr' });

beforeEach(resetAll);
afterEach(restoreFetch);

const bus = (passage, minutes, realtime = true, route = '24') => ({
  passage,
  route,
  minutes,
  realtime,
});

/** Follow the reads of a stop: the crossings of each, as "live:5". */
function follower() {
  const known = new Map();
  return (departures, now = 0) =>
    departureCrossings(known, departures, now).map(
      ({ tracking, threshold }) => `${tracking}:${threshold}`,
    );
}
const live = (crossings) => crossings.filter((crossing) => crossing.startsWith('live:'));

test('a bus is followed by its passage: every mark it crosses fires, once per scope', () => {
  let read = follower();
  assert.deepEqual(read([bus('A', 11)]), []);
  assert.deepEqual(read([bus('A', 4)]), ['live:5', 'all:5', 'live:10', 'all:10']);
  // The next bus taking the place of the one that left is not a crossing.
  assert.deepEqual(read([bus('B', 9)]), []);
  // A bus appearing on the board did not approach.
  read = follower();
  assert.deepEqual(read([]), []);
  assert.deepEqual(read([bus('A', 2)]), []);
});

test('a delay that varies fires each mark once per run', () => {
  const read = follower();
  const fired = [16, 15, 16, 14, 25, 15, 6, 5, 8, 5].flatMap((minutes) =>
    live(read([bus('A', minutes)])),
  );
  assert.deepEqual(fired, ['live:15', 'live:10', 'live:5']);
  // Still true after a gap on the board, not for another run.
  assert.deepEqual(read([bus('B', 16)]), []);
  assert.deepEqual(read([bus('A', 16), bus('B', 15)]), ['live:15', 'all:15']);
  assert.deepEqual(read([bus('A', 15), bus('B', 15)]), []);
});

test('a run not listed for three hours is forgotten', () => {
  const known = new Map();
  departureCrossings(known, [bus('A', 16), bus('listed', 400)], 0);
  departureCrossings(known, [bus('B', 16), bus('listed', 220)], FORGET_RUN_MS);
  assert.deepEqual([...known.keys()], ['A', 'listed', 'B']);
  departureCrossings(known, [], FORGET_RUN_MS + 1);
  assert.deepEqual([...known.keys()], ['listed', 'B']);
});

test('a scheduled time under a mark takes nothing from the bus tracked later', () => {
  // Line 19 at Hapert on 2026-12-30: "~14 min", then tracked 19 minutes away.
  let read = follower();
  assert.deepEqual(read([bus('A', 16, false)]), []);
  assert.deepEqual(read([bus('A', 14, false)]), ['all:15']);
  assert.deepEqual(read([bus('A', 19)]), []);
  // The scenes that count both had their event; the others get the real one.
  assert.deepEqual(read([bus('A', 14)]), ['live:15']);
  // Tracked only when it is near.
  read = follower();
  assert.deepEqual(read([bus('A', 6, false)]), []);
  assert.deepEqual(read([bus('A', 4)]), ['live:5', 'all:5']);
  read = follower();
  read([bus('A', 6, false)]);
  assert.deepEqual(read([bus('A', 4, false)]), ['all:5']);
  assert.deepEqual(read([bus('A', 3)]), ['live:3', 'all:3', 'live:5']);
});

test('a run the feed stops naming fires nothing on its scheduled time', () => {
  const read = follower();
  read([bus('A', 40)]);
  assert.deepEqual(read([bus('A', 4, false)]), []);
  assert.deepEqual(read([bus('A', 38)]), []);
  assert.deepEqual(read([bus('A', 14)]), ['live:15', 'all:15']);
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
    // Named by the feed in the last eleven minutes only: scheduled, then tracked.
    const runs = rows.map(({ trip, minutes, day }) => ({
      trip,
      ...(day ? { date: day } : {}),
      updates: [{ minutes }],
    }));
    for (let minute = 0; minute <= 17; minute += 1)
      await pollAt(t, gladys, minute, rows, minute < 7 ? [] : runs);
    const of = (tracking) =>
      gladys.sceneEvents
        .filter(({ data }) => data.tracking === tracking)
        .map(({ data }) => data.threshold);
    return { live: of('live'), all: of('all') };
  };
  const once = {
    // Tracked from 10 minutes on: the 15 it was under already comes with it.
    live: ['10', '15', '5', '3', '2', '1'],
    all: ['15', '10', '5', '3', '2', '1'],
  };
  const today = { trip: 'A', minutes: 17.5 };
  assert.deepEqual(await thresholds([today, { ...today, minutes: 1457.5, day: '20261011' }]), once);
  assert.deepEqual(await thresholds([today, { ...today, minutes: 47.5 }]), once);
});

test('the trigger carries the stop, the mark as a string, and how the time is known', async (t) => {
  const gladys = createFakeGladys();
  // The delay is part of the wait: 2.5 min on the timetable, 4.5 in reality.
  const rows = [{ trip: 'A', minutes: 5.5 }];
  const runs = [{ trip: 'A', updates: [{ minutes: 5.5, delay: 120 }] }];
  await pollAt(t, gladys, 0, rows, runs);
  assert.deepEqual(gladys.sceneEvents, []);
  await pollAt(t, gladys, 3, rows, runs);
  const data = {
    stop: STOP_ID,
    stop_name: 'NL – Amsterdam, Dam',
    route: '24',
    threshold: '5',
    minutes: 4,
    realtime: true,
    timing: 'suivi en direct',
  };
  assert.deepEqual(
    gladys.sceneEvents,
    ['live', 'all'].map((tracking) => ({
      key: SCENE_TRIGGERS.DEPARTURE_APPROACHING,
      data: { ...data, tracking },
    })),
  );
});

const blueprint = createStopBlueprint({ id: DAM, routes: [], name: null });
const publish = (gladys, departure, language = 'fr') =>
  publishSceneEvents(gladys, blueprint, 'Dam', { departures: [departure] }, language);
const sent = (gladys) => gladys.sceneEvents.map(({ data }) => `${data.tracking}:${data.threshold}`);

test('a scheduled departure only answers the scenes that ask for it, and says so', async () => {
  const gladys = createFakeGladys();
  await publish(gladys, bus('A', 6, false));
  await publish(gladys, bus('A', 5, false));
  await publish(gladys, bus('A', 3, false), 'en');
  assert.deepEqual(
    gladys.sceneEvents.map(({ data }) => [
      data.tracking,
      data.threshold,
      data.realtime,
      data.timing,
    ]),
    [
      ['all', '5', false, 'prévu, non suivi'],
      ['all', '3', false, 'scheduled, not tracked'],
    ],
  );
});

test('an event Gladys refused is sent at the next read; an outage repeats nothing', async () => {
  const gladys = createFakeGladys();
  const accept = gladys.publishSceneEvent;
  await publish(gladys, bus('A', 6));
  gladys.publishSceneEvent = async () => {
    throw new GladysApiError(503, 'UNAVAILABLE', 'Not now');
  };
  await publish(gladys, bus('A', 5));
  gladys.publishSceneEvent = accept;
  await publish(gladys, bus('A', 4));
  assert.deepEqual(sent(gladys), ['live:5', 'all:5']);

  // An outage: nothing is compared across the hole, nothing sent twice.
  forgetSceneReading(blueprint.key);
  await publish(gladys, bus('A', 3));
  assert.deepEqual(sent(gladys), ['live:5', 'all:5']);
  await publish(gladys, bus('A', 6));
  await publish(gladys, bus('A', 3));
  assert.deepEqual(sent(gladys), ['live:5', 'all:5', 'live:3', 'all:3']);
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
    realtime: true,
    timing: 'suivi en direct',
    following_minutes: null,
    following_realtime: null,
    summary: '24 6 min',
    count: 1,
  });
  assert.deepEqual(await run({ stop: STOP_ID }), {
    route: '4',
    minutes: 1,
    realtime: false,
    timing: 'prévu, non suivi',
    following_minutes: 6,
    following_realtime: true,
    summary: '4 ~1 min · 24 6 min',
    count: 2,
  });
  const nothing = await run({ stop: STOP_ID, route: '17' });
  assert.deepEqual(
    [nothing.realtime, nothing.timing, nothing.following_realtime],
    [null, '', null],
  );
  await assert.rejects(run({}), /Choose a stop/);
});
