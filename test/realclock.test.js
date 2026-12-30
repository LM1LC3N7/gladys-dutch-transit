// -----------------------------------------------------------------------------
// Real clock: the poll schedule lets a read through once per interval, never
// faster, whatever the number of ticks the core sends (measured on the real
// monotonic clock, intervals scaled down, wide margins); and the feed itself
// is read at that period (review r1, M6).
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clearPollSchedule, dueForRead } from '../src/devices/pollSchedule.js';
import { changedStates, clearStateCache } from '../src/devices/stateCache.js';
import { fetchDepartures } from '../src/api/realtime.js';
import { normalizeConfig } from '../src/config.js';
import { FEED_PATH, nationalFeed, timetable, TIMETABLE_PATH } from './helpers/fixtures.js';
import { resetSources } from './helpers/reset.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';

test('ticks every 10 ms, an interval of 200 ms: reads 200 ms apart, never closer', async (t) => {
  clearPollSchedule();
  t.after(() => clearPollSchedule());
  const reads = [];
  const deadline = performance.now() + 5_000;
  // Bounded: stops at 6 reads or 5 s, whichever comes first.
  while (reads.length < 6 && performance.now() < deadline) {
    if (dueForRead('stop:30005050', 200)) reads.push(performance.now());
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(reads.length, 6, `only ${reads.length} reads in 5 s`);
  const gaps = reads.slice(1).map((at, i) => at - reads[i]);
  for (const gap of gaps) {
    // 0.9 of the interval is the tolerance of the schedule; late under load is
    // fine (a slow runner: 1 run in 40 passed 600 ms, review r1), early never.
    assert.ok(gap >= 180, `gap ${Math.round(gap)} ms`);
    assert.ok(gap <= 1_000, `gap ${Math.round(gap)} ms`);
  }
});

test('M6: the feed is read once a minute on a running clock, never faster, two triggers ticking', async (t) => {
  // The real monotonic clock, run 60 times faster: a minute of the integration
  // lasts 1 s. The internal loop ticks every 30 s, the core every 30 s too,
  // 15 s later; every tick asks the poll schedule, then the feed (its cache).
  const SCALE = 60;
  const config = normalizeConfig({ stops: '30005050', departures_poll_frequency: 60 });
  const stop = config.watched.stops[0];
  const now = Date.now();
  const calls = stubFetch({
    [TIMETABLE_PATH]: timetable(now, []),
    [FEED_PATH]: nationalFeed(now),
  });
  const feedReads = () => calls.filter((call) => call.url.includes(FEED_PATH)).length;
  clearPollSchedule();
  resetSources();
  t.after(() => {
    restoreFetch();
    clearPollSchedule();
    resetSources();
  });
  const start = performance.now();
  const clock = () => (performance.now() - start) * SCALE + 1_000_000;
  const reads = [];
  const tick = async () => {
    const mono = clock();
    if (!dueForRead('stop:30005050', 60_000, mono)) return;
    const before = feedReads();
    await fetchDepartures(config, stop, { now, mono });
    if (feedReads() > before) reads.push(mono);
  };
  const timers = [setInterval(tick, 30_000 / SCALE)];
  const core = setTimeout(() => timers.push(setInterval(tick, 30_000 / SCALE)), 15_000 / SCALE);
  const stopTimers = () => {
    clearTimeout(core);
    timers.forEach(clearInterval);
  };
  t.after(stopTimers);
  await tick();
  // Bounded: 5 reads or 15 s of real time, whichever comes first.
  const deadline = performance.now() + 15_000;
  while (reads.length < 5 && performance.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  stopTimers();
  assert.equal(reads.length, 5, `only ${reads.length} reads`);
  for (const gap of reads.slice(1).map((at, i) => at - reads[i])) {
    // Never under the minute of the source. A tick a hair early lets one round
    // go (120 s): fine, twice in a row never.
    assert.ok(gap >= 60_000, `gap ${Math.round(gap)} ms`);
    assert.ok(gap < 170_000, `gap ${Math.round(gap)} ms`);
  }
});

test('M6: an unchanged value is republished after 15 min of the monotonic clock, not the wall one', () => {
  clearStateCache();
  const state = [{ device_feature_external_id: 'x:feature', text: 'Normal' }];
  assert.equal(changedStates(state, performance.now()).length, 1);
  // The default clock is the monotonic one: just after, nothing to send
  // (on the wall clock the value would look decades old).
  assert.equal(changedStates(state).length, 0);
  assert.equal(changedStates(state, performance.now() + 15 * 60_000 + 1).length, 1);
  clearStateCache();
});
