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
  scheduleOf,
  tidyHeadsign,
  TransitousError,
} from '../src/api/transitous.js';
import { stopByCode } from '../src/api/stops.js';
import { DAM, TIMETABLE_PATH, timetable } from './helpers/fixtures.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';

const NOW = Date.UTC(2026, 9, 11, 16, 0, 0);
const AT = { now: NOW, mono: 0 };
const at = (ms) => ({ now: NOW + ms, mono: ms });
/** Enough departures for a timetable that does not run out. */
const ROWS = Array.from({ length: 10 }, (_, i) => ({ trip: `t${i}`, minutes: 40 * (i + 1) }));

beforeEach(() => clearTransitousCache());
afterEach(() => restoreFetch());

test('Transitous ids give back the GTFS ids', () => {
  assert.equal(gtfsId('nl-OpenOV_3979920'), '3979920');
  assert.equal(gtfsId('20261224_04:31_nl-OpenOV_408141754'), '408141754');
  assert.equal(gtfsId(undefined), '');
});

test('a quay is asked alone, by its stop_id, with a User-Agent', async () => {
  const calls = stubFetch({ [TIMETABLE_PATH]: timetable(NOW, ROWS) });
  await scheduleOf(DAM, AT);
  const url = new URL(calls[0].url);
  assert.equal(url.origin, 'https://api.transitous.org');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    stopId: 'nl-OpenOV_3979806',
    n: String(SCHEDULE_COUNT),
    radius: '5',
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

test('a stop_id numbered anew: the next one, then the place of the quay', async () => {
  const stop = stopByCode('30005138');
  const near = { lat: stop.lat + 0.00001, lon: stop.lon };
  const gone = { status: 404, body: '{"error":"stop not found"}' };
  let calls = stubFetch({
    'stopId=nl-OpenOV_4154667': gone,
    'stopId=nl-OpenOV_4228747': timetable(NOW, [{ trip: 'a', minutes: 3, stopId: '4228747' }]),
  });
  assert.equal((await scheduleOf(stop.code, AT)).length, 1);
  assert.equal(calls.length, 2);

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
    (await scheduleOf(stop.code, AT)).map((next) => [next.tripId, next.stopId]),
    [['here', '9999999']],
  );
  assert.match(calls.at(-1).url, new RegExp(`center=${stop.lat},${stop.lon}&n=`));
  // Nobody there: unknown, never "no departure".
  clearTransitousCache();
  stubFetch({ 'stopId=': gone, 'center=': timetable(NOW, []) });
  await assert.rejects(scheduleOf(stop.code, AT), /not in the timetable/);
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
  let served = timetable(NOW, [{ minutes: 3 }, { minutes: 8 }]);
  const calls = stubFetch({ [TIMETABLE_PATH]: () => served });
  await scheduleOf(DAM, AT);
  await scheduleOf(DAM, at(SCHEDULE_RETRY_MS - 1000));
  assert.equal(calls.length, 1);
  await scheduleOf(DAM, at(SCHEDULE_RETRY_MS));
  assert.equal(calls.length, 2);
  served = { status: 503, body: '' };
  await assert.rejects(scheduleOf(DAM, at(2 * SCHEDULE_RETRY_MS)), TransitousError);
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
