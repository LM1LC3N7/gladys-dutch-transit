// -----------------------------------------------------------------------------
// The departures of a stop: its timetable corrected by the national feed, the
// shared read of that feed, its refusals.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeConfig } from '../src/config.js';
import {
  boardOf,
  DEAD_FEED_SECONDS,
  feedMaxAgeMs,
  fetchBoard,
  getTripUpdates,
  MAX_FEED_BYTES,
  RealtimeApiError,
  realtimeErrorFor,
  resetRealtime,
  clearRealtimeCache,
  runStart,
  STALE_FEED_MAX_MS,
  UNREADABLE_FEED_MESSAGE,
} from '../src/api/realtime.js';
import {
  clearPollSchedule,
  dueForRead,
  readFailed,
  readFloorMs,
} from '../src/devices/pollSchedule.js';
import { decodeTripUpdates, GtfsRealtimeDecodeError } from '../src/api/gtfsRealtime.js';
import { clearTransitousCache, TransitousError, UNCERTAIN_MESSAGE } from '../src/api/transitous.js';
import { clearPauses, pausedFor, PAUSE_MIN_MS, request } from '../src/api/http.js';
import { NETWORK } from '../src/network.js';
import { encodeFeed } from './helpers/gtfsRealtimeEncoder.js';
import {
  DAM,
  DAM_ID,
  dayOf,
  FEED_PATH,
  nationalFeed,
  TIMETABLE_PATH,
  timetable,
} from './helpers/fixtures.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';

// Saturday 10 October 2026, 14:00 in Amsterdam.
const NOW_MS = Date.UTC(2026, 9, 10, 12, 0, 0);
const NOW = NOW_MS / 1000;
const AT = { now: NOW_MS, mono: 0 };
const config = normalizeConfig({ stops: `${DAM}, ${DAM}@4` });
const [dam, damOnly4] = config.watched.stops;

const ROWS = [
  { trip: 'soon', minutes: 2, route: '4', headsign: 'Station RAI' },
  { trip: 'late', minutes: 4 },
  { trip: 'dropped', minutes: 5 },
  { trip: 'skips', minutes: 6 },
  { trip: 'quiet', minutes: 12 },
];
const RUNS = [
  { trip: 'soon', updates: [{ minutes: 2, delay: 5 }] },
  { trip: 'late', updates: [{ minutes: 4, delay: 400 }] },
  { trip: 'dropped', cancelled: true },
  { trip: 'skips', updates: [{ skipped: true }] },
];

const fetchDepartures = async (...args) => (await fetchBoard(...args)).departures;
const feedCalls = (calls) => calls.filter((call) => call.url.includes(FEED_PATH));
/** Both sources, the feed overridden at will. */
function sources(feed = nationalFeed(NOW_MS, RUNS), rows = ROWS) {
  return stubFetch({ [FEED_PATH]: feed, [TIMETABLE_PATH]: timetable(NOW_MS, rows) });
}

/** The board of made-up rows and runs, without any request. */
function board(rows, runs, { stop = dam, now = NOW } = {}) {
  const schedule = rows.map(
    ({ trip, minutes, stopId = DAM_ID, cancelled = false, day = dayOf(NOW_MS) }) => ({
      tripId: trip,
      serviceDay: day,
      stopId,
      route: '24',
      headsign: 'VUmc',
      scheduled: NOW + minutes * 60,
      cancelled,
    }),
  );
  const ids = new Set(schedule.map((entry) => entry.tripId));
  return boardOf(decodeTripUpdates(nationalFeed(NOW_MS, runs), ids), schedule, stop, now).map(
    ({ tripId, time, delaySeconds, realtime }) => [
      tripId,
      (time - NOW) / 60,
      delaySeconds,
      realtime,
    ],
  );
}

beforeEach(() => {
  resetRealtime();
  clearTransitousCache();
});
afterEach(() => restoreFetch());

// --- The timetable corrected by the feed ----------------------------------------

test('the timetable, with the delays, the cancelled trips and the skipped stops', async () => {
  sources();
  const all = await fetchDepartures(config, dam, AT);
  assert.deepEqual(
    all.map((next) => [next.tripId, next.route, next.minutes, next.delaySeconds, next.realtime]),
    [
      ['soon', '4', 2, 5, true],
      ['late', '24', 10, 400, true],
      // The feed says nothing of it: its scheduled time, told as such.
      ['quiet', '24', 12, undefined, false],
    ],
  );
  assert.equal(all[0].headsign, 'Station RAI');
  const filtered = await fetchDepartures(config, damOnly4, AT);
  assert.deepEqual(
    filtered.map((next) => next.tripId),
    ['soon'],
  );
});

test('a stop the feed does not name keeps the delay of the last one named before it', () => {
  const rows = [{ trip: 'T', minutes: 20 }];
  const before = (minutes, delay) => ({ stopId: '1', minutes, delay });
  assert.deepEqual(board(rows, [{ trip: 'T', updates: [before(1, 60), before(5, 180)] }]), [
    ['T', 23, 180, true],
  ]);
  // Whatever the order on the wire; a skipped stop says nothing of the delay.
  assert.deepEqual(
    board(rows, [
      {
        trip: 'T',
        updates: [before(5, 180), before(1, 60), { stopId: '2', skipped: true }],
      },
    ]),
    [['T', 23, 180, true]],
  );
  // Named only after the stop: nothing known of this one.
  assert.deepEqual(board(rows, [{ trip: 'T', updates: [before(30, 180)] }]), [
    ['T', 20, undefined, false],
  ]);
  assert.deepEqual(board(rows, [{ trip: 'T' }]), [['T', 20, undefined, false]]);
  // "No data" here: the schedule, not the delay of the previous stop.
  assert.deepEqual(board(rows, [{ trip: 'T', updates: [before(5, 180), { noData: true }] }]), [
    ['T', 20, undefined, false],
  ]);
});

test('a late vehicle whose time has passed is still to come; one that left is gone', () => {
  const rows = [{ trip: 'T', minutes: -3 }];
  assert.deepEqual(board(rows, [{ trip: 'T', updates: [{ minutes: -3, delay: 300 }] }]), [
    ['T', 2, 300, true],
  ]);
  assert.deepEqual(board(rows, []), []);
  // Half a minute of grace: a vehicle standing at the stop.
  assert.equal(board([{ trip: 'T', minutes: 0 }], [], { now: NOW + 30 }).length, 1);
  assert.equal(board([{ trip: 'T', minutes: 0 }], [], { now: NOW + 31 }).length, 0);
});

test('a vehicle listed a few seconds after its time is marked as gone', async () => {
  for (const [late, gone] of [
    [0, false],
    [1, true],
  ]) {
    clearRealtimeCache();
    clearTransitousCache();
    sources(nationalFeed(NOW_MS, []), [{ trip: 'A', minutes: 0 }]);
    const at = { now: NOW_MS + late * 1000, mono: 0 };
    const [first] = await fetchDepartures(config, dam, at);
    assert.deepEqual([first.minutes, first.gone], [0, gone]);
  }
});

test('a loop: each passage of one trip takes its own times', () => {
  const rows = [
    { trip: 'T', minutes: 5 },
    { trip: 'T', minutes: 25 },
  ];
  const updates = [
    { minutes: 25, delay: 120 },
    { minutes: 5, delay: 60 },
  ];
  assert.deepEqual(board(rows, [{ trip: 'T', updates }]), [
    ['T', 6, 60, true],
    ['T', 27, 120, true],
  ]);
  // Only the second passage named: the first one is not mistaken for it.
  assert.deepEqual(board(rows, [{ trip: 'T', updates: updates.slice(0, 1) }]), [
    ['T', 5, undefined, false],
    ['T', 27, 120, true],
  ]);
});

test('a trip cancelled another day still runs today', () => {
  const rows = [{ trip: 'T', minutes: 10 }];
  const today = { trip: 'T', date: '20261010', start: '14:00:00' };
  const old = { trip: 'T', date: '20261009', start: '14:00:00', cancelled: true };
  assert.deepEqual(board(rows, [old]), [['T', 10, undefined, false]]);
  assert.deepEqual(board(rows, [old, { ...today, updates: [{ minutes: 10, delay: 60 }] }]), [
    ['T', 11, 60, true],
  ]);
  assert.deepEqual(board(rows, [{ ...today, cancelled: true }]), []);
  // Cancelled then put back the same day: the live run wins.
  assert.equal(board(rows, [{ ...today, cancelled: true }, today]).length, 1);
});

test('a cancelled run without a start time: dropped at any hour, that day only', () => {
  const minutes = (day, hour, minute) =>
    (Date.UTC(2026, 9, day, hour - 2, minute) / 1000 - NOW) / 60;
  const gone = (date) => [{ trip: 'T', date, cancelled: true }];
  // 19:50, 20:10, 23:30, then 00:30 and 02:15 of the same service day.
  for (const at of [
    minutes(10, 19, 50),
    minutes(10, 20, 10),
    minutes(10, 23, 30),
    minutes(11, 0, 30),
    minutes(11, 2, 15),
  ]) {
    const rows = [
      { trip: 'T', minutes: at },
      { trip: 'T', minutes: at + 1440, day: '20261011' },
    ];
    assert.deepEqual(
      board(rows, gone('20261010')).map(([, left]) => left),
      [at + 1440],
      `${at}: the run of the day after stays`,
    );
    assert.deepEqual(
      board(rows, gone('20261011')).map(([, left]) => left),
      [at],
      `${at}: the run of the night before stays`,
    );
  }
});

test('a service day not named: the run is told by its time, a doubt drops nothing', () => {
  const at = 10;
  const rows = [
    { trip: 'T', minutes: at, day: null },
    { trip: 'T', minutes: at + 1440, day: null },
  ];
  const left = (run) => board(rows, [{ trip: 'T', cancelled: true, ...run }]).map((row) => row[1]);
  // By its start time, 24:00:00 being the midnight after.
  assert.deepEqual(left({ date: '20261010', start: '14:00:00' }), [at + 1440]);
  assert.deepEqual(left({ date: '20261010', start: '38:00:00' }), [at]);
  // By the planned time of its first stop.
  assert.deepEqual(left({ date: '20261010', updates: [{ minutes: 5, delay: 60 }] }), [at + 1440]);
  assert.deepEqual(left({ date: null, updates: [{ minutes: 1445 }] }), [at]);
  // Nothing to date it.
  assert.deepEqual(left({ date: '20261010' }), [at, at + 1440]);
  assert.deepEqual(left({ date: null }), [at, at + 1440]);
});

test('a departure cancelled in the timetable is dropped, unless the feed runs it', () => {
  const rows = [{ trip: 'T', minutes: 10, cancelled: true }];
  assert.deepEqual(board(rows, []), []);
  assert.deepEqual(board(rows, [{ trip: 'T', updates: [{ minutes: 10 }] }]), [['T', 10, 0, true]]);
});

test('the other stop_id of a quay, and one numbered anew, are the same stop', () => {
  const two = { id: '30005138', routes: [] };
  const rows = [{ trip: 'T', minutes: 5, stopId: '4154667' }];
  const updates = (stopId) => [{ trip: 'T', updates: [{ stopId, minutes: 5, delay: 60 }] }];
  assert.deepEqual(board(rows, updates('4228747'), { stop: two }), [['T', 6, 60, true]]);
  const renumbered = [{ trip: 'T', minutes: 5, stopId: '9999999' }];
  assert.deepEqual(
    board(renumbered, [{ trip: 'T', updates: [{ stopId: '9999999', skipped: true }] }]),
    [],
  );
});

test('a trip only the feed knows is left out', () => {
  assert.deepEqual(board([], [{ trip: 'extra', updates: [{ minutes: 3 }] }]), []);
});

test('the start of a run: noon minus twelve hours, past 24 h, clock changes', () => {
  const start = (startDate, startTime) => runStart({ startDate, startTime });
  assert.equal(start('20261010', '14:00:00'), NOW);
  assert.equal(start('20261009', '38:00:00'), NOW);
  assert.equal(start('20261010', '7:05:09'), NOW - 7 * 3600 + 309);
  assert.equal(start('20261010'), null);
  // Winter time comes back on 25 October 2026 at 3:00.
  assert.equal(start('20261025', '14:00:00'), Date.UTC(2026, 9, 25, 13) / 1000);
  assert.equal(start('', '14:00:00'), null);
  assert.equal(start(undefined), null);
});

// --- One read for everyone ------------------------------------------------------

test('one read of the feed serves every stop, once per interval', async () => {
  const calls = sources();
  for (const stop of config.watched.stops) await fetchDepartures(config, stop, AT);
  await fetchDepartures(config, dam, { now: NOW_MS + 100_000, mono: 100_000 });
  assert.equal(feedCalls(calls).length, 1);
  const [call] = feedCalls(calls);
  assert.equal(call.url, NETWORK.realtime.tripUpdatesUrl);
  assert.match(call.headers['User-Agent'], /^gladys-dutch-transit\/.*github\.com/);
  assert.match(call.headers.Accept, /^application\/x-protobuf,.*\*\/\*/);
  assert.equal(call.headers['Accept-Encoding'], 'gzip');
  assert.equal(call.headers['If-None-Match'], undefined);

  await fetchDepartures(config, dam, { now: NOW_MS + 115_000, mono: 115_000 });
  assert.equal(feedCalls(calls).length, 2);
});

test('the source is never read twice in a minute', async () => {
  assert.equal(NETWORK.realtime.minIntervalMs, 60_000);
  assert.equal(feedMaxAgeMs({ departures_poll_frequency: 60 }), 60_000);
  assert.equal(feedMaxAgeMs({ departures_poll_frequency: 120 }), 115_000);
  const fast = normalizeConfig({ stops: DAM, departures_poll_frequency: 5 });
  const calls = sources();
  await getTripUpdates(fast, { mono: 0 });
  await getTripUpdates(fast, { mono: 59_999 });
  // Nor after a change of configuration.
  clearRealtimeCache();
  await getTripUpdates(fast, { mono: 59_999 });
  assert.equal(calls.length, 1);
  await getTripUpdates(fast, { mono: 60_000 });
  assert.equal(calls.length, 2);
});

test('a failed read is not repeated within the minute either: the same error answers', async () => {
  const calls = stubFetch({ [FEED_PATH]: { status: 403, body: 'no' } });
  await assert.rejects(getTripUpdates(config, { mono: 0 }), /HTTP 403/);
  await assert.rejects(getTripUpdates(config, { mono: 59_000 }), /HTTP 403/);
  assert.equal(calls.length, 1);
  await assert.rejects(getTripUpdates(config, { mono: 60_000 }), /HTTP 403/);
  assert.equal(calls.length, 2);
});

test('stops asked at once, or added later, cost one read of the feed', async () => {
  const other = { id: '30005051', routes: [] };
  const answers = (url) =>
    url.includes(DAM_ID)
      ? timetable(NOW_MS, ROWS)
      : timetable(NOW_MS, [{ trip: 'else', minutes: 7, stopId: '4172824' }]);
  const feed = nationalFeed(NOW_MS, [
    ...RUNS,
    { trip: 'else', updates: [{ stopId: '4172824', minutes: 7, delay: 60 }] },
  ]);
  const calls = stubFetch({ [FEED_PATH]: feed, [TIMETABLE_PATH]: answers });
  const boards = await Promise.all([
    fetchDepartures(config, dam, AT),
    fetchDepartures(config, dam, AT),
  ]);
  assert.deepEqual(boards[0], boards[1]);
  // Added 300 ms later: decoded from the same bytes.
  const added = await fetchDepartures(config, other, { now: NOW_MS, mono: 300 });
  assert.deepEqual(
    added.map((next) => [next.minutes, next.realtime]),
    [[8, true]],
  );
  assert.equal(feedCalls(calls).length, 1);
});

test('an unchanged feed answers 304: the last read goes on', async () => {
  const asked = [];
  let answer = {
    status: 200,
    body: nationalFeed(NOW_MS, RUNS),
    headers: { ETag: '"v1"', 'Last-Modified': 'Sat, 10 Oct 2026 12:00:00 GMT' },
  };
  const calls = stubFetch({
    [FEED_PATH]: () => answer,
    [TIMETABLE_PATH]: timetable(NOW_MS, ROWS),
  });
  await fetchDepartures(config, dam, AT);
  answer = { status: 304, body: '' };
  const again = await fetchDepartures(config, dam, { now: NOW_MS, mono: 120_000 });
  assert.equal(again.length, 3);
  asked.push(...feedCalls(calls));
  assert.equal(asked[1].headers['If-None-Match'], '"v1"');
  assert.equal(asked[1].headers['If-Modified-Since'], 'Sat, 10 Oct 2026 12:00:00 GMT');
  // It counts as a read: not asked again at once.
  await fetchDepartures(config, dam, { now: NOW_MS, mono: 200_000 });
  assert.equal(feedCalls(calls).length, 2);
});

test('a wall clock set back an hour neither keeps the feed fresh nor reads it early', async () => {
  const calls = sources();
  await fetchDepartures(config, dam, { now: NOW_MS, mono: 1_000 });
  await fetchDepartures(config, dam, { now: NOW_MS - 3_600_000, mono: 121_000 });
  assert.equal(feedCalls(calls).length, 2);
  await fetchDepartures(config, dam, { now: NOW_MS + 300_000, mono: 131_000 });
  assert.equal(feedCalls(calls).length, 2);
});

// --- Never a false "no departure" -------------------------------------------------

test('a timetable that does not answer is an error, and the feed is not read for it', async () => {
  const calls = stubFetch({
    [FEED_PATH]: nationalFeed(NOW_MS),
    [TIMETABLE_PATH]: { status: 503, body: '' },
  });
  await assert.rejects(fetchDepartures(config, dam, AT), (err) => {
    assert.ok(err instanceof TransitousError);
    assert.match(err.userMessage.fr, /horaires/);
    return true;
  });
  assert.equal(feedCalls(calls).length, 0);
});

test('the feed failing is an error, never a board of scheduled times', async () => {
  sources({ status: 403, body: 'Forbidden' });
  await assert.rejects(fetchDepartures(config, dam, AT), (err) => {
    assert.ok(err instanceof RealtimeApiError);
    assert.equal(err.status, 403);
    assert.equal(err.userMessage, undefined);
    return true;
  });
  assert.match(realtimeErrorFor(429).userMessage.en, /rate limiting/);
  assert.equal(realtimeErrorFor(503).userMessage, undefined);
});

test('a network error is reported', async () => {
  globalThis.fetch = async (url) => {
    if (String(url).includes(FEED_PATH)) throw new Error('connect ECONNREFUSED');
    return new Response(JSON.stringify(timetable(NOW_MS, ROWS)));
  };
  clearPauses();
  await assert.rejects(
    fetchDepartures(config, dam, AT),
    (err) => err instanceof RealtimeApiError && /unreachable.*ECONNREFUSED/.test(err.message),
  );
});

test('a web page or an empty body says so, in the status line', async () => {
  for (const body of ['<html><body>Onderhoud</body></html>', new Uint8Array(0)]) {
    resetRealtime();
    sources({ status: 200, body });
    await assert.rejects(fetchDepartures(config, dam, AT), (err) => {
      assert.ok(err instanceof GtfsRealtimeDecodeError);
      if (body.length === 0) assert.match(err.message, /empty feed/);
      assert.deepEqual(err.userMessage, UNREADABLE_FEED_MESSAGE);
      return true;
    });
  }
  assert.match(UNREADABLE_FEED_MESSAGE.fr, /autre chose qu’un flux temps réel/);
});

test('a fresh header without any trip is no state of the traffic', async () => {
  const bare = encodeFeed({ timestamp: NOW, entities: [] });
  sources(bare);
  await assert.rejects(fetchDepartures(config, dam, AT), (err) => {
    assert.deepEqual(err.userMessage, UNREADABLE_FEED_MESSAGE);
    return true;
  });
  // After a good read, that one stands in for a few minutes.
  resetRealtime();
  let served = nationalFeed(NOW_MS, RUNS);
  stubFetch({ [FEED_PATH]: () => served, [TIMETABLE_PATH]: timetable(NOW_MS, ROWS) });
  await fetchDepartures(config, dam, AT);
  served = bare;
  const next = await fetchDepartures(config, dam, { now: NOW_MS, mono: 120_000 });
  assert.equal(next.filter((departure) => departure.realtime).length, 2);
});

test('a filtered line at the end of a kept timetable is unknown, not absent', async () => {
  // 100 departures of the 24 in 240 minutes, none of the 4.
  const rows = Array.from({ length: 100 }, (_, i) => ({ trip: `t${i}`, minutes: 2.4 * (i + 1) }));
  let down = false;
  stubFetch({
    [FEED_PATH]: (url) => url && nationalFeed(NOW_MS, RUNS, NOW + 205 * 60),
    [TIMETABLE_PATH]: () => (down ? { status: 400, body: '' } : timetable(NOW_MS, rows)),
  });
  const at = (minutes) => ({ now: NOW_MS + minutes * 60_000, mono: minutes * 60_000 });
  assert.deepEqual(await fetchDepartures(config, damOnly4, at(195)), []);
  down = true;
  assert.deepEqual(await fetchDepartures(config, damOnly4, at(209)), []);
  await assert.rejects(fetchDepartures(config, damOnly4, at(211)), (err) => {
    assert.deepEqual(err.userMessage, UNCERTAIN_MESSAGE);
    return true;
  });
  // The other lines are known up to there.
  assert.ok((await fetchDepartures(config, dam, at(209))).length > 5);
});

test('a quay read in part: its list is incomplete, and never "no departure"', async () => {
  const quay = { id: '30005138', routes: [] };
  const only4 = { ...quay, routes: ['4'] };
  const second = [{ trip: 'soon', minutes: 2, stopId: '4228747' }];
  const serve = (first) =>
    stubFetch({
      [FEED_PATH]: nationalFeed(NOW_MS, RUNS),
      'stopId=nl-OpenOV_4154667': first,
      'stopId=nl-OpenOV_4228747': timetable(NOW_MS, second),
    });
  serve({ status: 400, body: '' });
  const board = await fetchBoard(config, quay, AT);
  assert.equal(board.departures.length, 1);
  assert.equal(board.incomplete, true);
  await assert.rejects(fetchBoard(config, only4, AT), /not all read/);

  clearTransitousCache();
  serve(timetable(NOW_MS, []));
  assert.equal((await fetchBoard(config, quay, AT)).incomplete, false);
  assert.deepEqual(await fetchBoard(config, only4, AT), { departures: [], incomplete: false });
});

test('a first departure past the end of a busy stop_id: another may come before', async () => {
  const quay = (route) => ({ id: '30005138', routes: [route] });
  const busy = Array.from({ length: 100 }, (_, i) => ({ minutes: i + 1, stopId: '4154667' }));
  stubFetch({
    [FEED_PATH]: nationalFeed(NOW_MS, RUNS),
    'stopId=nl-OpenOV_4154667': timetable(NOW_MS, busy),
    'stopId=nl-OpenOV_4228747': timetable(NOW_MS, [
      { trip: 'x', minutes: 300, route: '9', stopId: '4228747' },
    ]),
  });
  assert.equal((await fetchBoard(config, quay('9'), AT)).incomplete, true);
  assert.equal((await fetchBoard(config, quay('24'), AT)).incomplete, false);
});

test('a feed cut short: the last good read stands in for 5 minutes, not longer', async () => {
  const whole = nationalFeed(NOW_MS, RUNS);
  let served = whole;
  stubFetch({ [FEED_PATH]: () => served, [TIMETABLE_PATH]: timetable(NOW_MS, ROWS) });
  const at = (mono) => fetchDepartures(config, dam, { now: NOW_MS, mono });
  assert.equal((await at(0)).length, 3);
  served = whole.subarray(0, 40);
  assert.equal((await at(120_000)).length, 3);
  served = new Uint8Array(0);
  assert.equal((await at(STALE_FEED_MAX_MS - 1000)).length, 3);
  await assert.rejects(at(STALE_FEED_MAX_MS + 1000), GtfsRealtimeDecodeError);
  // Nor does it stand in for a refusal.
  resetRealtime();
  served = whole;
  await at(0);
  served = { status: 403, body: '' };
  await assert.rejects(at(120_000), /HTTP 403/);
});

test('a feed too big is refused, whatever it announces', async () => {
  assert.equal(MAX_FEED_BYTES, 32 * 1024 * 1024);
  const megabyte = new Uint8Array(1024 * 1024);
  let sent = 0;
  clearPauses();
  globalThis.fetch = async () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          sent += 1;
          controller.enqueue(megabyte);
        },
      }),
    );
  await assert.rejects(getTripUpdates(config, { mono: 0 }), /too large|larger|limit/i);
  assert.ok(sent <= 36, `${sent} MB read`);
});

test('a feed stopped for over 10 min, or without a date, fails with a message', async () => {
  sources(nationalFeed(NOW_MS, RUNS, NOW - DEAD_FEED_SECONDS - 60));
  await assert.rejects(fetchDepartures(config, dam, AT), (err) => {
    assert.ok(err instanceof RealtimeApiError);
    assert.match(err.userMessage.en, /not been updated for 11 min/);
    assert.match(err.userMessage.fr, /11 min/);
    return true;
  });
  resetRealtime();
  sources(nationalFeed(NOW_MS, RUNS, NOW - DEAD_FEED_SECONDS));
  assert.equal((await fetchDepartures(config, dam, AT)).length, 3);
  resetRealtime();
  sources(encodeFeed({ entities: [{ tripUpdate: { trip: { tripId: 'x' } } }] }));
  await assert.rejects(
    fetchDepartures(config, dam, AT),
    (err) => err instanceof RealtimeApiError && /aucun passage/.test(err.userMessage.fr),
  );
});

test('a feed taken off the server says so, and is asked again ever later', async (t) => {
  t.after(() => clearPauses());
  const url = NETWORK.realtime.tripUpdatesUrl;
  for (const status of [404, 410]) {
    resetRealtime();
    const calls = stubFetch({ [FEED_PATH]: { status, body: '<html></html>' } });
    await assert.rejects(getTripUpdates(config, { mono: 0 }), (err) => {
      assert.ok(err instanceof RealtimeApiError);
      assert.ok(err.userMessage.en.includes(`not published any more (HTTP ${status})`));
      assert.ok(err.userMessage.fr.includes(`n’est plus publié (HTTP ${status})`));
      return true;
    });
    assert.ok(pausedFor(url) > PAUSE_MIN_MS * 0.9);
    resetRealtime();
    await assert.rejects(getTripUpdates(config, { mono: 0 }), (err) => {
      assert.match(err.userMessage.en, /not published any more .* Next try in \d+ min\./);
      return true;
    });
    assert.equal(calls.length, 1);
  }
  // A 404 of a page that does not ask for it never pauses.
  stubFetch({ '/elsewhere': { status: 404, body: '' } });
  const other = new URL('/elsewhere', url).href;
  assert.equal((await request(other)).status, 404);
  assert.equal(pausedFor(other), 0);
});

// --- Cadence ------------------------------------------------------------------------

test('a 2-minute source ticked twice a minute is read every 120 s', async () => {
  assert.equal(readFloorMs(60_000), 55_000);
  assert.equal(readFloorMs(120_000), 115_000);
  assert.equal(readFloorMs(200), 180);
  clearPollSchedule();
  const loop = Array.from({ length: 11 }, (_, k) => k * 59_970);
  const ticks = [...loop, ...loop.map((at) => at + 30_000)].sort((a, b) => a - b);
  const calls = sources();
  const reads = [];
  for (const at of ticks) {
    if (!dueForRead('transit-stop:x', 60_000, at)) continue;
    const before = feedCalls(calls).length;
    await fetchDepartures(config, dam, { now: NOW_MS, mono: at });
    if (feedCalls(calls).length > before) reads.push(at);
  }
  clearPollSchedule();
  assert.deepEqual(
    reads,
    [0, 2, 4, 6, 8, 10].map((k) => k * 59_970),
  );
});

test('a failed read is tried again after a minute, never at the full interval', () => {
  for (const intervalMs of [60_000, 300_000]) {
    clearPollSchedule();
    assert.equal(dueForRead('k', intervalMs, 0), true);
    readFailed('k', intervalMs, 0);
    assert.equal(dueForRead('k', intervalMs, 54_999), false, `${intervalMs}: too soon`);
    assert.equal(dueForRead('k', intervalMs, 55_000), true, `${intervalMs}: a minute later`);
  }
  clearPollSchedule();
});
