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
import { departureCrossings, SCENE_TRIGGERS } from '../src/scenes/triggers.js';
import { SCENE_ACTIONS } from '../src/scenes/actions.js';

const STOP_ID = `transit-stop:${DAM}`;
const config = normalizeConfig({ stops: DAM, language: 'fr' });

beforeEach(resetAll);
afterEach(restoreFetch);

const bus = (tripId, minutes, route = '24') => ({ tripId, route, minutes });

test('a bus is followed by its trip: every threshold it crosses fires once', () => {
  assert.deepEqual(
    departureCrossings([bus('A', 11)], [bus('A', 4)]).map((crossing) => crossing.threshold),
    [5, 10],
  );
  // The next bus taking the place of the one that left is not a crossing.
  assert.deepEqual(departureCrossings([bus('A', 1)], [bus('B', 9)]), []);
  // A bus appearing on the board did not approach.
  assert.deepEqual(departureCrossings([], [bus('A', 2)]), []);
});

test('the departure trigger carries the stop device and the threshold as a string', async () => {
  const gladys = createFakeGladys();
  const pollAt = async (minutes, delay) => {
    resetSources();
    clearPollSchedule();
    const now = Date.now();
    stubFetch({
      [TIMETABLE_PATH]: timetable(now, [{ trip: 'A', minutes }]),
      [FEED_PATH]: nationalFeed(now, [{ trip: 'A', updates: [{ minutes, delay }] }]),
    });
    await pollDevice(gladys, { external_id: STOP_ID }, config);
  };
  await pollAt(5.5, 120);
  assert.deepEqual(gladys.sceneEvents, []);
  // The delay is part of the wait: 2.5 min on the timetable, 4.5 in reality.
  await pollAt(2.5, 120);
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
