// -----------------------------------------------------------------------------
// The timetable and the feed no longer naming the same trips: seen, and said in
// the status line.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeGladys } from './helpers/fakeGladys.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';
import { DAM, FEED_PATH, nationalFeed, timetable, TIMETABLE_PATH } from './helpers/fixtures.js';
import { resetAll } from './helpers/reset.js';
import { normalizeConfig } from '../src/config.js';
import { fetchBoard } from '../src/api/realtime.js';
import {
  clearTracking,
  recordTracking,
  setTrackingListener,
  TRACKING_MIN,
  TRACKING_WINDOW,
  trackingLost,
} from '../src/devices/tracking.js';
import { describeStatus } from '../src/status.js';

const NOW = Date.UTC(2026, 9, 10, 12);
const config = normalizeConfig({ stops: DAM });
const [stop] = config.watched.stops;

beforeEach(resetAll);
afterEach(restoreFetch);

const seen = (count, tracked, name = 'p') =>
  Array.from({ length: count }, (_, i) => ({ passage: `${name}${i}`, tracked }));

test('hardly any of the last departures in the feed: lost, until they come back', () => {
  let changes = 0;
  setTrackingListener(() => (changes += 1));
  recordTracking(seen(TRACKING_MIN - 1, false));
  // The same ones again prove nothing more.
  recordTracking(seen(TRACKING_MIN - 1, false));
  assert.equal(trackingLost(), false);
  recordTracking(seen(TRACKING_MIN, false));
  assert.equal(trackingLost(), true);
  // One known out of eleven is no better; two are.
  recordTracking(seen(1, true, 'x'));
  assert.equal(trackingLost(), true);
  recordTracking(seen(1, true, 'y'));
  assert.equal(trackingLost(), false);
  assert.equal(changes, 2);
  clearTracking();
  // Known once is known, although it left the feed since.
  recordTracking(seen(TRACKING_MIN, true));
  recordTracking(seen(TRACKING_MIN, false));
  assert.equal(trackingLost(), false);
  // Only the last ones count.
  recordTracking(seen(TRACKING_WINDOW, false, 'later'));
  assert.equal(trackingLost(), true);
});

/** The stop read at `minute`, a tram a minute since NOW. */
async function boardAt(minute, { trips, cancelled = false, watched = stop }) {
  const rows = Array.from({ length: 60 }, (_, i) => ({ trip: `t${i}`, minutes: i, cancelled }));
  const runs = rows.map(({ trip, minutes }) => ({
    trip: trips(trip),
    updates: [{ minutes }],
  }));
  stubFetch({
    [TIMETABLE_PATH]: timetable(NOW, rows),
    [FEED_PATH]: nationalFeed(NOW, runs, NOW / 1000 + minute * 60),
  });
  const at = { now: NOW + minute * 60_000, mono: minute * 60_000 };
  return (await fetchBoard(config, watched, at)).departures;
}

test('trip ids that no longer agree show in the status line; others do not', async () => {
  const gladys = createFakeGladys();
  const says = () => describeStatus(gladys, config).message;
  // Read at 9: the departures of 0 to 8 have passed; at 10, a tenth one.
  const renamed = { trips: (trip) => `new-${trip}` };
  assert.ok((await boardAt(9, renamed)).every((departure) => !departure.realtime));
  assert.equal(trackingLost(), false);
  await boardAt(11, renamed);
  // The stop is not added yet: what is left to do comes first.
  assert.match(says().fr, /^Prêt : 1 arrêt à ajouter\..* Mais le flux .* ne nomme presque aucun/);
  assert.match(says().en, /^Ready: 1 stop to add\..* However, the real-time feed .* hardly any/);
  gladys.devices = [{ external_id: `transit-stop:${DAM}` }];
  assert.match(
    says().fr,
    /^Connecté, mais le flux .* ne nomme presque aucun des derniers passages/,
  );
  assert.match(
    says().en,
    /^Connected, but the real-time feed .* hardly any of the last departures/,
  );
  assert.equal(describeStatus(gladys, config).connected, true);

  resetAll();
  await boardAt(9, { trips: (trip) => trip });
  await boardAt(11, { trips: (trip) => trip });
  assert.equal(trackingLost(), false);
  // Nor when every departure is cancelled in the timetable.
  resetAll();
  for (const minute of [9, 11]) await boardAt(minute, { ...renamed, cancelled: true });
  assert.equal(trackingLost(), false);
});

test('the routes left out by the filter of a stop are not counted', async () => {
  const renamed = { trips: (trip) => `new-${trip}` };
  // Every departure of the timetable is a 24.
  const watching = (route) => normalizeConfig({ stops: `${DAM}@${route}` }).watched.stops[0];
  for (const minute of [9, 11]) await boardAt(minute, { ...renamed, watched: watching('4') });
  assert.equal(trackingLost(), false);
  await boardAt(11, { ...renamed, watched: watching('24') });
  assert.equal(trackingLost(), true);
});
