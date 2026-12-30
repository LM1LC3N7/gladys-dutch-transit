// -----------------------------------------------------------------------------
// Transitous client: the timetable of a quay, its cache, descriptions.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  clearTransitousCache,
  describeStop,
  formatRoutes,
  gtfsId,
  SCHEDULE_COUNT,
  SCHEDULE_MAX_MS,
  SCHEDULE_REFRESH_MS,
  SCHEDULE_RETRY_MS,
  scheduledTripIds,
  scheduleOf as readSchedule,
  SCHEDULE_IDLE_MS,
  serviceDayOf,
  tidyHeadsign,
  TransitousError,
} from '../src/api/transitous.js';
import { readFileSync } from 'node:fs';
import { distanceMeters, placeOfStopId, stopByCode } from '../src/api/stops.js';
import { DAM, TIMETABLE_PATH, timetable } from './helpers/fixtures.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';

const NOW = Date.UTC(2026, 9, 11, 16, 0, 0);
const AT = { now: NOW, mono: 0 };
const at = (ms) => ({ now: NOW + ms, mono: ms });
/** Enough departures for a timetable that does not run out. */
const ROWS = Array.from({ length: 10 }, (_, i) => ({ trip: `t${i}`, minutes: 40 * (i + 1) }));

const scheduleOf = async (...args) => (await readSchedule(...args)).departures;
/** A quay of two stop_ids. */
const TWO = '30005138';
const [FIRST, SECOND] = ['4154667', '4228747'];
const asks = (id) => `stopId=nl-OpenOV_${id}`;
/** `count` departures from `start`, one every `step` minutes. */
const every = (step, count, row = {}, start = step) =>
  Array.from({ length: count }, (_, i) => ({ trip: `e${i}`, minutes: start + step * i, ...row }));

beforeEach(() => clearTransitousCache());
afterEach(() => restoreFetch());

test('Transitous ids give back the GTFS ids', () => {
  assert.equal(gtfsId('nl-OpenOV_3979920'), '3979920');
  assert.equal(gtfsId('20261224_04:31_nl-OpenOV_408141754'), '408141754');
  assert.equal(gtfsId(undefined), '');
  assert.equal(serviceDayOf('20261230_24:21_nl-OpenOV_410120129'), '20261230');
  assert.equal(serviceDayOf('nl-OpenOV_3979920'), null);
  assert.equal(serviceDayOf(undefined), null);
});

test('a quay is asked alone, by its stop_id, with a User-Agent', async () => {
  const calls = stubFetch({ [TIMETABLE_PATH]: timetable(NOW, ROWS) });
  await scheduleOf(DAM, AT);
  const url = new URL(calls[0].url);
  assert.equal(url.origin, 'https://api.transitous.org');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    stopId: 'nl-OpenOV_3979806',
    n: String(SCHEDULE_COUNT),
    radius: '1',
    exactRadius: 'true',
  });
  assert.match(calls[0].headers['User-Agent'], /^gladys-dutch-transit\/.*github\.com/);
  await assert.rejects(scheduleOf('00000000', AT), TransitousError);
  assert.equal(calls.length, 1);
});

test('the departures: sorted, other quays and termini dropped, cancelled ones marked', async () => {
  stubFetch({
    [TIMETABLE_PATH]: timetable(NOW, [
      { trip: 'b', minutes: 7, route: '4', headsign: '4 Station RAI' },
      { trip: 'a', minutes: 3 },
      { trip: 'across', minutes: 8, stopId: '3979709' },
      { trip: 'ends', minutes: 10, pickupType: 'NOT_ALLOWED' },
      { trip: 'c', minutes: 9, cancelled: true },
      { trip: 'd', minutes: 11, tripCancelled: true },
    ]),
  });
  const departures = await scheduleOf(DAM, AT);
  assert.deepEqual(
    departures.map((next) => [next.tripId, next.route, next.headsign, next.cancelled]),
    [
      ['a', '24', 'VUmc', false],
      ['b', '4', 'Station RAI', false],
      ['c', '24', 'VUmc', true],
      ['d', '24', 'VUmc', true],
    ],
  );
  assert.equal(departures[0].scheduled, NOW / 1000 + 180);
  assert.equal(departures[0].stopId, '3979806');
  assert.deepEqual([...scheduledTripIds()].sort(), ['a', 'b', 'c', 'd']);
});

test('a quay of two stop_ids: both are asked, their departures merged', async () => {
  // Meters apart: neither answer names the other. The first serves nothing.
  let calls = stubFetch({
    [asks(FIRST)]: timetable(NOW, []),
    [asks(SECOND)]: timetable(NOW, [{ trip: 'b', minutes: 3, stopId: SECOND }]),
  });
  assert.deepEqual(
    (await scheduleOf(TWO, AT)).map((next) => next.tripId),
    ['b'],
  );
  assert.equal(calls.length, 2);

  clearTransitousCache();
  calls = stubFetch({
    [asks(FIRST)]: timetable(NOW, [
      { trip: 'both', minutes: 5, stopId: FIRST },
      { trip: 'a', minutes: 9, stopId: FIRST },
    ]),
    [asks(SECOND)]: timetable(NOW, [
      { trip: 'b', minutes: 3, stopId: SECOND },
      { trip: 'both', minutes: 5, stopId: SECOND },
      // A loop: the same run calls again.
      { trip: 'both', minutes: 45, stopId: SECOND },
      // The same trip id, another day: another run.
      { trip: 'both', minutes: 1445, stopId: SECOND, day: '20261012' },
    ]),
  });
  const { departures, incomplete } = await readSchedule(TWO, AT);
  assert.deepEqual(
    departures.map((next) => [next.tripId, next.serviceDay]),
    [
      ['b', '20261011'],
      ['both', '20261011'],
      ['a', '20261011'],
      ['both', '20261011'],
      ['both', '20261012'],
    ],
  );
  assert.equal(incomplete, false);
  assert.equal(calls.length, 2);
});

test('a stop_id listed by the answer of another is not asked', async () => {
  const both = timetable(NOW, [
    { trip: 'a', minutes: 3, stopId: FIRST },
    { trip: 'b', minutes: 4, stopId: SECOND },
  ]);
  const calls = stubFetch({ [asks(FIRST)]: both, [asks(SECOND)]: both });
  assert.equal((await scheduleOf(TWO, AT)).length, 2);
  await scheduleOf(TWO, at(SCHEDULE_REFRESH_MS));
  assert.deepEqual(
    calls.map(({ url }) => new URL(url).searchParams.get('stopId')),
    [`nl-OpenOV_${FIRST}`, `nl-OpenOV_${FIRST}`],
  );
});

test('a stop_id that serves nothing is asked every three hours, once sure', async () => {
  const calls = stubFetch({
    [asks(FIRST)]: timetable(NOW, []),
    [asks(SECOND)]: timetable(NOW, every(30, 40, { stopId: SECOND })),
  });
  const asked = (id) => calls.filter(({ url }) => url.includes(asks(id))).length;
  const half = SCHEDULE_REFRESH_MS;
  await scheduleOf(TWO, AT);
  await scheduleOf(TWO, at(half));
  assert.equal(asked(FIRST), 2);
  for (let i = 2; i * half < half + SCHEDULE_IDLE_MS; i += 1) await scheduleOf(TWO, at(i * half));
  assert.equal(asked(FIRST), 2);
  assert.equal(asked(SECOND), 7);
  await scheduleOf(TWO, at(half + SCHEDULE_IDLE_MS));
  assert.equal(asked(FIRST), 3);
});

test('a part that fails: the list is incomplete; its last read stands in', async () => {
  let first = { status: 400, body: '' };
  const calls = stubFetch({
    [asks(FIRST)]: () => first,
    [asks(SECOND)]: timetable(NOW, [{ trip: 'b', minutes: 90, stopId: SECOND }]),
  });
  let read = await readSchedule(TWO, AT);
  assert.deepEqual([read.departures.length, read.incomplete], [1, true]);
  // Only the part that failed is asked again, after five minutes.
  first = timetable(NOW, [{ trip: 'a', minutes: 60, stopId: FIRST }]);
  read = await readSchedule(TWO, at(SCHEDULE_RETRY_MS));
  assert.deepEqual([read.departures.length, read.incomplete], [2, false]);
  assert.equal(calls.length, 3);
  first = { status: 400, body: '' };
  read = await readSchedule(TWO, at(SCHEDULE_RETRY_MS + SCHEDULE_REFRESH_MS));
  assert.deepEqual([read.departures.length, read.incomplete], [2, false]);
});

test('an answer full of other quays says nothing of this one', async () => {
  stubFetch({ [TIMETABLE_PATH]: timetable(NOW, every(1, SCHEDULE_COUNT, { stopId: '3979709' })) });
  await assert.rejects(scheduleOf(DAM, AT), /only other quays/);
  // One that is not full holds all there is: nothing for this quay.
  clearTransitousCache();
  stubFetch({ [TIMETABLE_PATH]: timetable(NOW, every(1, 20, { stopId: '3979709' })) });
  assert.deepEqual(await scheduleOf(DAM, AT), []);
});

test('the end of a full answer is where the timetable stops being known', async () => {
  stubFetch({ [TIMETABLE_PATH]: timetable(NOW, every(1, SCHEDULE_COUNT)) });
  assert.equal((await readSchedule(DAM, AT)).until, NOW / 1000 + SCHEDULE_COUNT * 60);
  clearTransitousCache();
  stubFetch({ [TIMETABLE_PATH]: timetable(NOW, ROWS) });
  assert.equal((await readSchedule(DAM, AT)).until, Infinity);
});

test('a stop_id numbered anew: the others, then the place of the quay', async () => {
  const stop = stopByCode(TWO);
  const near = { lat: stop.lat + 0.00001, lon: stop.lon };
  const gone = { status: 404, body: '{"error":"stop not found"}' };
  let calls = stubFetch({
    [asks(FIRST)]: gone,
    [asks(SECOND)]: timetable(NOW, [{ trip: 'a', minutes: 3, stopId: SECOND }]),
    'center=': timetable(NOW, [
      { trip: 'a', minutes: 3, stopId: SECOND, ...near },
      { trip: 'new', minutes: 5, stopId: '9999999', ...near },
    ]),
  });
  assert.deepEqual(
    (await scheduleOf(TWO, AT)).map((next) => next.tripId),
    ['a', 'new'],
  );
  assert.equal(calls.length, 3);

  clearTransitousCache();
  calls = stubFetch({
    'stopId=': gone,
    'center=': timetable(NOW, [
      { trip: 'here', minutes: 3, stopId: '9999999', ...near },
      // Known elsewhere, or a few meters off: another quay.
      { trip: 'known', minutes: 4, stopId: '3979806', ...near },
      { trip: 'off', minutes: 5, stopId: '9999998', lat: stop.lat + 0.0001, lon: stop.lon },
      { trip: 'nowhere', minutes: 6, stopId: '9999997' },
    ]),
  });
  assert.deepEqual(
    (await scheduleOf(TWO, AT)).map((next) => [next.tripId, next.stopId]),
    [['here', '9999999']],
  );
  assert.match(calls.at(-1).url, new RegExp(`center=${stop.lat},${stop.lon}&n=.*&radius=3&`));
  // Two lost at one position: one lookup.
  assert.equal(calls.length, 3);
  // Nobody there: unknown, never "no departure", even beside a stop_id that
  // still exists and serves nothing.
  clearTransitousCache();
  stubFetch({ 'stopId=': gone, 'center=': timetable(NOW, []) });
  await assert.rejects(scheduleOf(TWO, AT), /not in the timetable/);
  clearTransitousCache();
  stubFetch({
    [asks(FIRST)]: timetable(NOW, []),
    [asks(SECOND)]: gone,
    'center=': timetable(NOW, []),
  });
  await assert.rejects(scheduleOf(TWO, AT), /not in the timetable/);
  // The place not read: the list may lack something.
  clearTransitousCache();
  stubFetch({
    [asks(FIRST)]: timetable(NOW, [{ trip: 'a', minutes: 3, stopId: FIRST }]),
    [asks(SECOND)]: gone,
    'center=': { status: 400, body: '' },
  });
  assert.equal((await readSchedule(TWO, AT)).incomplete, true);
});

// --- A quay whose two stop_ids stand meters apart, whatever the day of the table
const APART = JSON.parse(readFileSync(new URL('../gtfs/stops.json', import.meta.url), 'utf8'))
  .stops.map(([code]) => stopByCode(code))
  .find(
    (stop) =>
      stop.ids.length === 2 &&
      Object.values(stop.apart).some(([lat, lon]) => distanceMeters(stop, { lat, lon }) > 5),
  );
const FAR = Object.keys(APART.apart)[0];
const NEAR = APART.ids.find((id) => id !== FAR);
const centerOf = (id) => {
  const { lat, lon } = placeOfStopId(APART, id);
  return `center=${lat},${lon}&`;
};
const GONE = { status: 404, body: '' };
const nearRow = { trip: 'a', minutes: 3, stopId: NEAR };
const newRow = { trip: 'new', minutes: 5, stopId: '9999999', ...placeOfStopId(APART, FAR) };

test('a stop_id numbered anew is looked up where it stood, not where its quay is', async () => {
  let calls = stubFetch({
    [asks(NEAR)]: timetable(NOW, [nearRow]),
    [asks(FAR)]: GONE,
    [centerOf(FAR)]: timetable(NOW, [newRow]),
    [centerOf(NEAR)]: timetable(NOW, []),
  });
  let read = await readSchedule(APART.code, AT);
  assert.deepEqual(
    [read.departures.map(({ tripId }) => tripId), read.incomplete],
    [['a', 'new'], false],
  );
  assert.equal(calls.length, 3);

  // Both of them: each at its own position.
  clearTransitousCache();
  calls = stubFetch({
    'stopId=': GONE,
    [centerOf(FAR)]: timetable(NOW, [newRow]),
    [centerOf(NEAR)]: timetable(NOW, [
      { ...nearRow, stopId: '9999998', ...placeOfStopId(APART, NEAR) },
    ]),
  });
  read = await readSchedule(APART.code, AT);
  assert.deepEqual(
    [read.departures.map(({ tripId }) => tripId), read.incomplete],
    [['a', 'new'], false],
  );
  assert.equal(calls.length, 4);

  // Beside one that still exists, in its own answer.
  clearTransitousCache();
  stubFetch({
    [asks(NEAR)]: timetable(NOW, []),
    [asks(FAR)]: timetable(NOW, [{ ...newRow, trip: 'x', stopId: FAR }, newRow]),
  });
  read = await readSchedule(APART.code, AT);
  assert.deepEqual(
    read.departures.map(({ tripId }) => tripId),
    ['x', 'new'],
  );
});

test('a lost stop_id that is not found again: the list is incomplete, until it is', async () => {
  let far = GONE;
  let place = timetable(NOW, []);
  const calls = stubFetch({
    [asks(NEAR)]: timetable(NOW, every(30, 60, { stopId: NEAR })),
    [asks(FAR)]: () => far,
    [centerOf(FAR)]: () => place,
  });
  const incomplete = async (ms) => (await readSchedule(APART.code, at(ms))).incomplete;
  const half = SCHEDULE_REFRESH_MS;
  assert.equal(await incomplete(0), true);
  assert.equal(await incomplete(half), true);
  assert.equal(calls.length, 6);
  // Neither the lost one nor its place is asked every half hour for all that.
  for (let i = 2; i * half < half + SCHEDULE_IDLE_MS; i += 1)
    assert.equal(await incomplete(i * half), true);
  assert.equal(calls.filter(({ url }) => !url.includes(asks(NEAR))).length, 4);
  place = timetable(NOW, [{ ...newRow, minutes: 900 }]);
  assert.equal(await incomplete(half + SCHEDULE_IDLE_MS), false);
  // The stop_id is back: its place is not asked any more.
  far = timetable(NOW, [{ trip: 'back', minutes: 900, stopId: FAR }]);
  const later = half + 2 * SCHEDULE_IDLE_MS;
  assert.equal(await incomplete(later), false);
  const places = () => calls.filter(({ url }) => url.includes('center=')).length;
  const before = places();
  const { departures } = await readSchedule(APART.code, at(later + half));
  assert.equal(places(), before);
  const trips = departures.map(({ tripId }) => tripId);
  assert.deepEqual([trips.includes('back'), trips.includes('new')], [true, false]);
});

test('a lost stop_id is not asked every five minutes when its last answer ends', async () => {
  // Full, and 40 minutes long; then lost, with nothing in its place.
  let far = timetable(NOW, every(0.4, SCHEDULE_COUNT, { stopId: FAR }));
  const calls = stubFetch({
    [asks(NEAR)]: timetable(NOW, every(30, 60, { stopId: NEAR })),
    [asks(FAR)]: () => far,
    'center=': timetable(NOW, []),
  });
  await scheduleOf(APART.code, AT);
  far = GONE;
  for (let ms = SCHEDULE_REFRESH_MS; ms < 2 * SCHEDULE_REFRESH_MS; ms += SCHEDULE_RETRY_MS)
    await scheduleOf(APART.code, at(ms));
  assert.equal(calls.filter(({ url }) => url.includes(asks(FAR))).length, 2);
});

test('a stop_id gone later: its last timetable stands until the place answers', async () => {
  const gone = { status: 404, body: '' };
  const stop = stopByCode(DAM);
  let own = timetable(NOW, ROWS);
  let place = { status: 400, body: '' };
  stubFetch({ 'stopId=': () => own, 'center=': () => place });
  await scheduleOf(DAM, AT);
  own = gone;
  let read = await readSchedule(DAM, at(SCHEDULE_REFRESH_MS));
  assert.deepEqual([read.departures.length, read.incomplete], [10, true]);
  const { lat, lon } = stop;
  place = timetable(NOW, [{ trip: 'new', minutes: 90, stopId: '9999999', lat, lon }]);
  read = await readSchedule(DAM, at(SCHEDULE_REFRESH_MS + SCHEDULE_RETRY_MS));
  assert.deepEqual(
    [read.departures.map(({ tripId }) => tripId), read.incomplete],
    [['new'], false],
  );
});

test('an error of the stop_id is not a missing stop: the place is not asked', async () => {
  const calls = stubFetch({ [TIMETABLE_PATH]: { status: 400, body: '' } });
  await assert.rejects(scheduleOf(DAM, AT), /HTTP 400/);
  assert.equal(calls.length, 1);
});

test('an answer of another shape is an error; an empty list is no departure', async () => {
  for (const body of ['<html>', '{"error":"x"}', 'null']) {
    clearTransitousCache();
    stubFetch({ [TIMETABLE_PATH]: { status: 200, body } });
    await assert.rejects(scheduleOf(DAM, AT), TransitousError);
  }
  clearTransitousCache();
  stubFetch({ [TIMETABLE_PATH]: { stopTimes: [] } });
  assert.deepEqual(await scheduleOf(DAM, AT), []);
});

test('a timetable is read again every half hour, not before', async () => {
  const calls = stubFetch({ [TIMETABLE_PATH]: timetable(NOW, ROWS) });
  await Promise.all([scheduleOf(DAM, AT), scheduleOf(DAM, AT)]);
  await scheduleOf(DAM, at(SCHEDULE_REFRESH_MS - 1000));
  assert.equal(calls.length, 1);
  // The wall clock ages nothing.
  await scheduleOf(DAM, { now: NOW + 3_600_000, mono: 1000 });
  assert.equal(calls.length, 1);
  await scheduleOf(DAM, at(SCHEDULE_REFRESH_MS));
  assert.equal(calls.length, 2);
});

test('a timetable running out is read again sooner; run out, it is unknown', async () => {
  const minute = 60_000;
  // Full, and 20 minutes long.
  let served = timetable(NOW, every(0.2, SCHEDULE_COUNT));
  const calls = stubFetch({ [TIMETABLE_PATH]: () => served });
  await scheduleOf(DAM, AT);
  await scheduleOf(DAM, at(SCHEDULE_RETRY_MS));
  assert.equal(calls.length, 1);
  await scheduleOf(DAM, at(SCHEDULE_RETRY_MS + 1000));
  assert.equal(calls.length, 2);
  served = { status: 400, body: '' };
  assert.ok((await scheduleOf(DAM, at(20 * minute))).length > 0);
  await assert.rejects(scheduleOf(DAM, at(20 * minute + 1000)), TransitousError);
});

test('a failed read keeps the last timetable, and is not repeated at once', async () => {
  let served = timetable(NOW, ROWS);
  const calls = stubFetch({ [TIMETABLE_PATH]: () => served });
  await scheduleOf(DAM, AT);
  served = { status: 404, body: '' };
  const later = SCHEDULE_REFRESH_MS;
  assert.equal((await scheduleOf(DAM, at(later))).length, 10);
  const sent = calls.length;
  assert.equal((await scheduleOf(DAM, at(later + SCHEDULE_RETRY_MS - 1))).length, 10);
  assert.equal(calls.length, sent);
  assert.equal((await scheduleOf(DAM, at(SCHEDULE_MAX_MS - 1))).length, 10);
  // Six hours old: not shown any more, although it still names departures.
  await assert.rejects(scheduleOf(DAM, at(SCHEDULE_MAX_MS)), /HTTP 404/);
});

test('a first read failing is tried again after 5 minutes', async () => {
  const calls = stubFetch({ [TIMETABLE_PATH]: { status: 400, body: '' } });
  await assert.rejects(scheduleOf(DAM, AT), /HTTP 400/);
  await assert.rejects(scheduleOf(DAM, at(SCHEDULE_RETRY_MS - 1)), /HTTP 400/);
  assert.equal(calls.length, 1);
  await assert.rejects(scheduleOf(DAM, at(SCHEDULE_RETRY_MS)), /HTTP 400/);
  assert.equal(calls.length, 2);
});

test('a new timetable keeps the departures of the past hour: a late vehicle is to come', async () => {
  let served = timetable(NOW, [
    { trip: 'old', minutes: -40 },
    { trip: 'due', minutes: 25 },
    ...ROWS,
  ]);
  stubFetch({ [TIMETABLE_PATH]: () => served });
  await scheduleOf(DAM, AT);
  served = timetable(NOW, ROWS);
  const next = await scheduleOf(DAM, at(SCHEDULE_REFRESH_MS));
  assert.deepEqual(
    next.slice(0, 2).map((entry) => entry.tripId),
    ['due', 't0'],
  );
  assert.equal(next.length, 11, 'none twice');
});

test('the stops nobody asks about any more are forgotten', async () => {
  stubFetch({
    'stopId=nl-OpenOV_3979806': timetable(NOW, ROWS),
    'stopId=nl-OpenOV_4172824': timetable(NOW, [{ trip: 'w', minutes: 500, stopId: '4172824' }]),
  });
  await scheduleOf(DAM, AT);
  await scheduleOf('30005051', at(SCHEDULE_MAX_MS));
  assert.deepEqual([...scheduledTripIds()], ['w']);
});

test('headsigns lose the route they repeat', () => {
  assert.equal(tidyHeadsign('24 Frederiksplein', '24'), 'Frederiksplein');
  assert.equal(tidyHeadsign('240 Zuid', '24'), '240 Zuid');
  assert.equal(tidyHeadsign('24', '24'), '24');
  assert.equal(tidyHeadsign('n85 Gein', 'N85'), 'Gein');
  assert.equal(tidyHeadsign('Hospitaal ~ Station', '45'), 'Hospitaal / Station');
  assert.equal(tidyHeadsign(undefined, '10'), '');
});

test('a hostile headsign is cut and read in linear time', () => {
  const started = performance.now();
  assert.ok(tidyHeadsign(`a${' '.repeat(80_000)}b`, '10').length <= 200);
  assert.ok(performance.now() - started < 300, 'quadratic regex');
});

test('the description of a stop: its lines with every direction, from the same read', async () => {
  const calls = stubFetch({
    [TIMETABLE_PATH]: timetable(NOW, [
      { minutes: 1, route: '24', headsign: 'VUmc' },
      { minutes: 2, route: '4', headsign: 'Station RAI' },
      { minutes: 3, route: '24', headsign: 'Frederiksplein' },
      { minutes: 4, route: '24', headsign: 'VUmc' },
      { minutes: 5, route: '', headsign: 'Elsewhere' },
      { minutes: 6, route: '17', headsign: '' },
    ]),
  });
  const description = await describeStop(DAM, AT);
  assert.equal(formatRoutes(description), '4 → Station RAI, 17, 24 → VUmc/Frederiksplein');
  assert.equal(description.name, 'Amsterdam, Dam');
  await scheduleOf(DAM, AT);
  assert.equal(calls.length, 1);
  assert.equal(await describeStop('00000000', AT), null);
  clearTransitousCache();
  stubFetch({ [TIMETABLE_PATH]: { status: 503, body: 'down' } });
  assert.equal(await describeStop(DAM, AT), null);
  assert.equal(formatRoutes(null), '');
});
