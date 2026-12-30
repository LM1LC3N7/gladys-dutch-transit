// -----------------------------------------------------------------------------
// src/api/http.js: the pauses of a failing source (429, 5xx, no answer), their
// copy in /data, and the bounded body reads.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  clearPauses,
  loadPauses,
  MAX_BODY_BYTES,
  PAUSE_MAX_MS,
  PAUSE_MIN_MS,
  pausedFor,
  pauseFor,
  readBody,
  readBodyChunks,
  readBodyText,
  request,
  resetPauseStore,
  ResponseTooLargeError,
  retryAfterMs,
  setDataDir,
  setHttpClock,
  SourcePausedError,
  stopPauses,
} from '../src/api/http.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';
import { getTripUpdates, RealtimeApiError, resetRealtime } from '../src/api/realtime.js';
import { normalizeConfig } from '../src/config.js';
import { NETWORK } from '../src/network.js';
import { TRANSITOUS_API_URL } from '../src/api/transitous.js';

const TRIPS = NETWORK.realtime.tripUpdatesUrl;
/** Every stop asks Transitous under this one address. */
const TIMETABLES = `${TRANSITOUS_API_URL}/v5/stoptimes`;
/** Another path of the same server. */
const OTHER = NETWORK.gtfs.url;

/** A clock that only moves when told: monotonic and wall apart. */
function manualClock({ mono = 1_000, wall = Date.UTC(2026, 11, 8, 12) } = {}) {
  const clock = {
    mono,
    wall,
    monotonic: () => clock.mono,
    now: () => clock.wall,
    advance(ms) {
      clock.mono += ms;
      clock.wall += ms;
    },
  };
  return clock;
}

let clock;
beforeEach(async () => {
  await resetPauseStore();
  clock = manualClock();
  setHttpClock(clock);
  resetRealtime();
});
afterEach(async () => {
  restoreFetch();
  setHttpClock();
  setDataDir('/data');
  await resetPauseStore();
});

test('a 503 pauses its source for a minute, doubling, at most 6 hours', async () => {
  const calls = stubFetch({ '/nl/tripUpdates.pb': { status: 503, body: 'down' } });
  const response = await request(TRIPS);
  assert.equal(response.status, 503);
  assert.equal(pausedFor(TRIPS), PAUSE_MIN_MS);
  // Paused: nothing is sent.
  await assert.rejects(request(TRIPS), SourcePausedError);
  assert.equal(calls.length, 1);
  clock.advance(PAUSE_MIN_MS);
  await request(TRIPS);
  assert.equal(calls.length, 2);
  assert.equal(pausedFor(TRIPS), 2 * PAUSE_MIN_MS);
  assert.equal(pauseFor(1, null), PAUSE_MIN_MS);
  assert.equal(pauseFor(3, null), 4 * PAUSE_MIN_MS);
  assert.equal(pauseFor(30, null), PAUSE_MAX_MS);
  assert.equal(pauseFor(1, 10 * PAUSE_MAX_MS), PAUSE_MAX_MS);
});

test('a pause stops only its own source: another path still answers', async () => {
  const calls = stubFetch({
    '/nl/tripUpdates.pb': { status: 429, body: '' },
    '/nl/gtfs-nl.zip': new Uint8Array([8, 1]),
  });
  await request(TRIPS);
  await assert.rejects(request(TRIPS), SourcePausedError);
  const other = await request(OTHER);
  assert.equal(other.status, 200);
  assert.equal(pausedFor(OTHER), 0);
  assert.equal(calls.length, 2);
});

test('Retry-After is kept: seconds, or a date read against the server Date', async () => {
  stubFetch({
    '/nl/tripUpdates.pb': { status: 429, body: '', headers: { 'Retry-After': '900' } },
  });
  await request(TRIPS);
  assert.equal(pausedFor(TRIPS), 900_000);

  assert.equal(retryAfterMs('120', null, 0), 120_000);
  // Our clock is 10 minutes late on the server's: its Date decides.
  const serverNow = Date.UTC(2026, 11, 8, 12, 10);
  assert.equal(
    retryAfterMs(
      new Date(serverNow + 300_000).toUTCString(),
      new Date(serverNow).toUTCString(),
      Date.UTC(2026, 11, 8, 12),
    ),
    300_000,
  );
  // Without a readable Date, against ours.
  assert.equal(
    retryAfterMs(
      new Date(Date.UTC(2026, 11, 8, 12, 5)).toUTCString(),
      'nope',
      Date.UTC(2026, 11, 8, 12),
    ),
    300_000,
  );
  assert.equal(retryAfterMs('soon', null, 0), null);
  assert.equal(retryAfterMs('', null, 0), null);
  assert.equal(retryAfterMs('-5', null, 0), null);
});

test('a short Retry-After never shortens the growing pause', async () => {
  stubFetch({
    '/nl/tripUpdates.pb': { status: 503, body: '', headers: { 'Retry-After': '1' } },
  });
  await request(TRIPS);
  assert.equal(pausedFor(TRIPS), PAUSE_MIN_MS);
});

test('no answer pauses too; an answer lifts the pause and its count', async () => {
  let fail = true;
  const real = globalThis.fetch;
  globalThis.fetch = async () => {
    if (fail) throw new TypeError('fetch failed');
    return new Response(new Uint8Array([1]), { status: 200 });
  };
  try {
    await assert.rejects(request(TRIPS), /fetch failed/);
    assert.equal(pausedFor(TRIPS), PAUSE_MIN_MS);
    clock.advance(PAUSE_MIN_MS);
    fail = false;
    await request(TRIPS);
    assert.equal(pausedFor(TRIPS), 0);
    // The count starts again from one minute.
    fail = true;
    await assert.rejects(request(TRIPS));
    assert.equal(pausedFor(TRIPS), PAUSE_MIN_MS);
  } finally {
    globalThis.fetch = real;
  }
});

test('a 404 does not pause: it is not the server struggling', async () => {
  stubFetch({ '/nl/tripUpdates.pb': { status: 404, body: '' } });
  await request(TRIPS);
  assert.equal(pausedFor(TRIPS), 0);
});

test('the wall clock jumping neither lifts nor stretches a pause', async () => {
  stubFetch({ '/nl/tripUpdates.pb': { status: 503, body: '' } });
  await request(TRIPS);
  clock.wall += 24 * 3600_000;
  assert.equal(pausedFor(TRIPS), PAUSE_MIN_MS);
  clock.wall -= 48 * 3600_000;
  assert.equal(pausedFor(TRIPS), PAUSE_MIN_MS);
});

test('a paused feed tells the user when the next try is, and sends nothing', async () => {
  const calls = stubFetch({ '/nl/tripUpdates.pb': { status: 503, body: '<html>busy</html>' } });
  const config = normalizeConfig({ stops: '30005050' });
  await assert.rejects(getTripUpdates(config, { mono: clock.mono }), RealtimeApiError);
  // The minute between two reads is over, the pause is not.
  await assert.rejects(getTripUpdates(config, { mono: clock.mono + 61_000 }), (err) => {
    assert.ok(err instanceof RealtimeApiError);
    assert.match(err.userMessage.en, /next try in 1 min/);
    assert.match(err.userMessage.fr, /prochain essai dans 1 min/);
    return true;
  });
  assert.equal(calls.length, 1);
});

test('a body bigger than the bound is refused, announced or streamed', async () => {
  const announced = new Response('x', {
    headers: { 'Content-Length': String(MAX_BODY_BYTES + 1) },
  });
  await assert.rejects(readBody(announced), ResponseTooLargeError);

  let pulled = 0;
  const stream = new ReadableStream({
    pull(controller) {
      pulled += 1;
      controller.enqueue(new Uint8Array(1024));
      if (pulled > 64) controller.close();
    },
  });
  await assert.rejects(readBody(new Response(stream), 4096), ResponseTooLargeError);
  // Cut early: far from the 64 chunks offered.
  assert.ok(pulled < 20, `read ${pulled} chunks`);

  assert.equal(await readBodyText(new Response('héllo')), 'héllo');
  assert.equal((await readBody(new Response(null))).length, 0);

  // The feed is kept in chunks, under the same rule.
  const chunks = await readBodyChunks(new Response(new Uint8Array(100)), 100);
  assert.equal(
    chunks.reduce((sum, chunk) => sum + chunk.length, 0),
    100,
  );
  await assert.rejects(
    readBodyChunks(new Response(new Uint8Array(101)), 100),
    ResponseTooLargeError,
  );
});

// --- /data ---------------------------------------------------------------------

async function dataDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dutch-pauses-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  setDataDir(dir);
  return dir;
}

test('a pause survives a restart, dated on the wall clock', async (t) => {
  const dir = await dataDir(t);
  await loadPauses();
  stubFetch({
    '/nl/tripUpdates.pb': { status: 429, body: '', headers: { 'Retry-After': '600' } },
  });
  await request(TRIPS);
  await stopPauses();
  const saved = JSON.parse(await readFile(join(dir, 'pauses.json'), 'utf8'));
  const entry = Object.values(saved.pauses)[0];
  assert.equal(entry.until, clock.wall + 600_000);
  assert.equal(entry.failures, 1);

  // A restart 4 minutes later, on another monotonic origin.
  await resetPauseStore();
  clock.wall += 240_000;
  clock.mono = 5;
  await loadPauses();
  assert.equal(pausedFor(TRIPS), 360_000);
  // Not a secret, not a URL with a query: only the source path.
  assert.doesNotMatch(JSON.stringify(saved), /\?/);
});

test('a stop refused each time before the others are served does not make the pause grow', async () => {
  for (const refusal of [refused(500), refused(429)]) {
    clearPauses();
    const waiting = heldFetch();
    for (const minutes of [1, 2, 2, 2]) {
      const sent = waiting.length;
      const reads = [1, 2, 3].map(() => request(TIMETABLES).then(readBody));
      waiting[sent](refusal());
      await reads[0];
      waiting[sent + 1](new Response('ok'));
      waiting[sent + 2](new Response('ok'));
      await Promise.all(reads);
      // The pause itself is kept.
      assert.equal(pausedFor(TIMETABLES), minutes * PAUSE_MIN_MS);
      clock.advance(minutes * PAUSE_MIN_MS);
    }
  }
});

test('after a restart, a failure still doubles the pause, a good answer lifts it and its count', async (t) => {
  await dataDir(t);
  let down = true;
  stubFetch({ '/v5/stoptimes': () => (down ? { status: 503, body: '' } : 'ok') });
  for (const [again, minutes] of [
    [true, 2],
    [false, 1],
  ]) {
    await loadPauses();
    down = true;
    await request(TIMETABLES);
    await stopPauses();
    await resetPauseStore();
    await loadPauses();
    assert.equal(pausedFor(TIMETABLES), PAUSE_MIN_MS);
    clock.advance(PAUSE_MIN_MS);
    down = again;
    await request(TIMETABLES);
    if (!again) {
      assert.equal(pausedFor(TIMETABLES), 0);
      down = true;
      await request(TIMETABLES);
    }
    assert.equal(pausedFor(TIMETABLES), minutes * PAUSE_MIN_MS);
    await stopPauses();
    await resetPauseStore();
    clock.advance(minutes * PAUSE_MIN_MS);
  }
});

test('a saved pause past its longest end, or malformed, is dropped', async (t) => {
  const dir = await dataDir(t);
  const key = new URL(TRIPS).origin + new URL(TRIPS).pathname;
  await writeFile(
    join(dir, 'pauses.json'),
    JSON.stringify({
      version: 1,
      pauses: {
        [key]: { until: clock.wall + PAUSE_MAX_MS + 60_000, failures: 2 },
        [`${key}x`]: { until: 'soon', failures: 1 },
        [`${key}y`]: { until: clock.wall + 60_000, failures: 0.5 },
        [`${key}z`]: { until: clock.wall - 1, failures: 1 },
      },
    }),
  );
  await loadPauses();
  assert.equal(pausedFor(TRIPS), 0);
  assert.equal(pausedFor(`${TRIPS}x`), 0);
});

test('/data unreadable, truncated, a folder or too big: no pause, no crash, read again later', async (t) => {
  const dir = await dataDir(t);
  // A truncated file is not ENOENT: a retry is scheduled, never a throw.
  await writeFile(join(dir, 'pauses.json'), '{"version":1,"pau');
  await loadPauses();
  assert.equal(pausedFor(TRIPS), 0);
  await stopPauses(10);
  await resetPauseStore();

  // A folder in its place (EISDIR).
  const other = await mkdtemp(join(tmpdir(), 'dutch-pauses-dir-'));
  t.after(() => rm(other, { recursive: true, force: true }));
  await mkdir(join(other, 'pauses.json'));
  setDataDir(other);
  await loadPauses();
  assert.equal(pausedFor(TRIPS), 0);
  await stopPauses(10);
  await resetPauseStore();

  // More than 64 KB.
  await writeFile(join(dir, 'pauses.json'), `{"pauses":{},"pad":"${'x'.repeat(70_000)}"}`);
  setDataDir(dir);
  await loadPauses();
  assert.equal(pausedFor(TRIPS), 0);
  await stopPauses(10);
});

test('a save that cannot be written is only logged; stop never waits without end', async (t) => {
  const dir = await dataDir(t);
  // The file is a folder: the rename fails.
  await mkdir(join(dir, 'pauses.json'));
  await loadPauses();
  stubFetch({ '/nl/tripUpdates.pb': { status: 503, body: '' } });
  await request(TRIPS);
  const started = performance.now();
  await stopPauses(200);
  assert.ok(performance.now() - started < 2_000);
  // The pause still holds in memory.
  assert.equal(pausedFor(TRIPS), PAUSE_MIN_MS);
});

test('the pauses are cleared between stubs (tests only)', () => {
  clearPauses();
  assert.equal(pausedFor(TRIPS), 0);
});

test('a body that breaks off pauses its source, growing, although its headers came', async () => {
  const realFetch = globalThis.fetch;
  let sent = 0;
  globalThis.fetch = async () => {
    sent += 1;
    // The headers come, then the body is cut (a reset, or the timeout).
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2]));
        controller.error(new DOMException('The operation was aborted', 'TimeoutError'));
      },
    });
    return new Response(body, { status: 200 });
  };
  try {
    await assert.rejects(readBody(await request(TRIPS)), /aborted/);
    assert.equal(pausedFor(TRIPS), PAUSE_MIN_MS);
    await assert.rejects(request(TRIPS), SourcePausedError);
    assert.equal(sent, 1);
    clock.advance(PAUSE_MIN_MS);
    await assert.rejects(readBody(await request(TRIPS)), /aborted/);
    assert.equal(pausedFor(TRIPS), 2 * PAUSE_MIN_MS, 'a second body cut in a row doubles');
    assert.equal(pausedFor(OTHER), 0, 'the other path is not touched');
  } finally {
    globalThis.fetch = realFetch;
  }
  // A body read whole forgets the count.
  clock.advance(2 * PAUSE_MIN_MS);
  stubFetch({ '/nl/tripUpdates.pb': 'ok' });
  await readBody(await request(TRIPS));
  restoreFetch();
  globalThis.fetch = async () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new Error('reset'));
        },
      }),
    );
  try {
    await assert.rejects(readBody(await request(TRIPS)), /reset/);
    assert.equal(pausedFor(TRIPS), PAUSE_MIN_MS);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('an oversized body is not a failure of the source: no pause', async () => {
  stubFetch({ '/nl/tripUpdates.pb': new Uint8Array(32) });
  await assert.rejects(readBody(await request(TRIPS), 8), ResponseTooLargeError);
  assert.equal(pausedFor(TRIPS), 0);
});

// --- Requests in flight together ------------------------------------------------

/** A `fetch` that answers when told: `waiting[i](answer)`, an Error rejects. */
function heldFetch() {
  const waiting = [];
  globalThis.fetch = () =>
    new Promise((resolve, reject) => {
      waiting.push((answer) => (answer instanceof Error ? reject(answer) : resolve(answer)));
    });
  return waiting;
}

const refused = (status, retryAfter) => () =>
  new Response('', { status, headers: retryAfter ? { 'Retry-After': retryAfter } : {} });
const cutBody = () =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2]));
        controller.error(new Error('reset'));
      },
    }),
  );
/** Send `count` requests at once, answer them one after the other, read the bodies. */
async function salvo(url, count, answer) {
  const waiting = heldFetch();
  const reads = Promise.allSettled(
    Array.from({ length: count }, () => request(url).then(readBody)),
  );
  for (const settle of waiting) {
    settle(answer());
    // Each answer is dealt with before the next one comes.
    await new Promise((resolve) => setImmediate(resolve));
  }
  await reads;
  return waiting.length;
}

test('requests in flight together that fail together are one failure, and the pause still grows', async () => {
  const failures = {
    'a 503': refused(503),
    'a 429': refused(429),
    'no answer': () => new TypeError('fetch failed'),
    'a body cut': cutBody,
  };
  for (const [what, answer] of Object.entries(failures)) {
    clearPauses();
    for (const count of [1, 5, 10]) {
      clearPauses();
      // A source really down: every round of requests doubles the pause, once.
      for (const minutes of [1, 2, 4, 8]) {
        assert.equal(await salvo(TIMETABLES, count, answer), count);
        assert.equal(pausedFor(TIMETABLES), minutes * 60_000, `${what}, ${count} at once`);
        clock.advance(pausedFor(TIMETABLES));
      }
    }
  }
});

test('a pause asked for is neither lifted nor shortened by the requests already on their way', async () => {
  for (const late of [
    () => new Response('ok'),
    refused(503),
    refused(429, '10'),
    () => new TypeError('fetch failed'),
    cutBody,
  ]) {
    clearPauses();
    const waiting = heldFetch();
    const first = request(TIMETABLES);
    const second = Promise.allSettled([request(TIMETABLES).then(readBody)]);
    waiting[0](refused(429, '3600')());
    await first;
    clock.advance(1_000);
    waiting[1](late());
    await second;
    assert.equal(pausedFor(TIMETABLES), 3_599_000);
    // An answer to a request sent after the pause lifts it.
    clock.advance(3_599_000);
    const third = request(TIMETABLES).then(readBody);
    waiting[2](new Response('ok'));
    await third;
    assert.equal(pausedFor(TIMETABLES), 0);
    await assert.rejects(Promise.all([request(TIMETABLES), waiting[3](new Error('down'))]));
    assert.equal(pausedFor(TIMETABLES), PAUSE_MIN_MS, 'counted again from one');
  }
});
