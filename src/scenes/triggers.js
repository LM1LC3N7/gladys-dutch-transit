// -----------------------------------------------------------------------------
// Scene triggers (manifest `scene_triggers`, Gladys >= 5.1.0).
//
// A device feature is a state, and Gladys already knows how to start a scene
// on a state. A scene trigger is the other thing: an event, something that
// HAPPENED between two reads — the bus crossed the "5 minutes away" mark. The core
// matches the event against the filters the scene author configured, and it
// only does equality and membership: every threshold is decided here, and
// travels as a plain value the scene can compare for equality.
//
// Events are computed from the consecutive reads of the same device, in the
// poll path (see `pollDevice` in src/devices/index.js):
//   - nothing fires on the first read after a start: there is no transition
//     without a previous value, and a container restart must not announce
//     a bus that was already close;
//   - a value the feed did not send is not a transition either.
//
// A departure the feed does not name yet ("~") is only the timetable: on
// 2026-12-30 a bus was announced 5 minutes away that way, then tracked more
// than 10 minutes late. So a scene waits, by default, for a vehicle tracked
// live; the timetable only counts for the scenes that ask for it (`tracking`
// field).
//
// A failed publication never fails the poll, which has already published its
// states. A departure Gladys refused is tried once more, at the next read; one
// whose answer was lost is not, for the scene may have run.
// -----------------------------------------------------------------------------

import { createLogger, GladysApiError } from '@gladysassistant/integration-sdk';
import { DEVICE_TYPE as STOP_TYPE } from '../devices/stop.js';

const logger = createLogger({ name: 'scenes' });

/** Keys of the `scene_triggers` declared in the manifest. Never rename one. */
export const SCENE_TRIGGERS = {
  DEPARTURE_APPROACHING: 'departure_approaching',
};

/**
 * The "minutes before the departure" marks a scene can wait for. They are the
 * options of the `threshold` select of the manifest: test/manifest.test.js
 * keeps both lists identical.
 */
export const DEPARTURE_THRESHOLDS = [1, 2, 3, 5, 10, 15];

/**
 * Which departures a scene counts: the options of the `tracking` select of the
 * manifest. A trigger field cannot be a checkbox (the core refuses it), and the
 * core only compares for equality: a crossing is sent once per value it
 * answers to, and the field is required so that no scene matches both.
 */
export const TRACKING = { LIVE: 'live', ALL: 'all' };

/** How a time is known, for the messages a scene writes. */
export const TIMING_LABELS = {
  live: { en: 'tracked live', fr: 'suivi en direct' },
  scheduled: { en: 'scheduled, not tracked', fr: 'prévu, non suivi' },
};

/**
 * Whether a departure is tracked, for the scene variables: a yes/no a
 * condition compares, and the words a message shows.
 * @param {{ realtime: boolean } | undefined} departure
 * @param {string} language
 */
export function timingOf(departure, language) {
  if (!departure) return { realtime: null, timing: '' };
  const label = departure.realtime ? TIMING_LABELS.live : TIMING_LABELS.scheduled;
  return { realtime: departure.realtime, timing: label[language] };
}

/**
 * @typedef {{ above: Set<number>, tracked: boolean, fired: Set<string>, refused: Set<string>,
 *   seenAt: number, missed?: boolean }} FollowedRun
 *   `above`: the marks the run was seen above; `tracked`: the feed named it once;
 *   `fired`: the events already sent; `refused`: those of the last read that
 *   Gladys did not take; `seenAt` on the monotonic clock; `missed`: whether the last
 *   read failed
 */
/** @type {Map<string, Map<string, FollowedRun>>} per blueprint key, then passage. */
const followedRuns = new Map();

/** A run not listed for this long is over: longer than the longest delay shown. */
export const FORGET_RUN_MS = 3 * 60 * 60_000;

/**
 * Forget where the runs of one device stood: the next reading starts afresh (a
 * stop in a long outage, src/devices/outage.js). What was already sent is
 * remembered: the same bus is not announced twice.
 * @param {string} key the blueprint key
 */
export function forgetSceneReading(key) {
  for (const run of followedRuns.get(key)?.values() ?? []) {
    run.above.clear();
    run.refused.clear();
  }
}

/**
 * A read of one device failed: a bus it would have shown then gone is not announced
 * at the next good read, when it is on the board for a few seconds more.
 * @param {string} key the blueprint key
 */
export function missSceneReading(key) {
  for (const run of followedRuns.get(key)?.values() ?? []) run.missed = true;
}

/** Forget every departure followed (configuration change, tests). */
export function clearSceneMemory() {
  followedRuns.clear();
}

/**
 * The marks the departures of a stop just crossed.
 *
 * A bus is followed by its passage (`passage`, src/api/realtime.js: the trip,
 * its service day, its scheduled time), never by its trip id alone: the same
 * trip_id runs again the next day, and a quiet stop shows both. So the next bus
 * of the same route taking the place of the one that just left is never
 * mistaken for a crossing. Every mark crossed fires, not only the closest one:
 * a stop read every five minutes can go from 11 to 4 in one step, and a scene
 * waiting for "10" is as entitled to run as one waiting for "5". A run never
 * seen above a mark does not fire it — it appeared, it did not approach.
 *
 * A mark fires once per run: a delay that grows then shrinks is one bus. A
 * scheduled time that goes under a mark takes nothing from the vehicle tracked
 * later: "~14 min", then 19 tracked, still crosses 15. Once a run was tracked,
 * its scheduled time says nothing any more: a bus 40 minutes away that the feed
 * stops naming must not read as 4 minutes away.
 *
 * An event Gladys did not take is tried once more, by the next read, when it is
 * still the lowest mark of a vehicle that has not left.
 *
 * @param {Map<string, FollowedRun>} runs what is known of the runs, updated
 * @param {{ passage: string, route: string, minutes: number, realtime: boolean, gone?: boolean }[]} departures
 * @param {number} [now] monotonic clock
 * @returns {{ departure: object, threshold: number, tracking: string, refused?: () => void }[]}
 *   `refused`: to call when Gladys did not take the event (no second time)
 */
export function departureCrossings(runs, departures, now = performance.now()) {
  // What Gladys refused after the previous read is tried again by this one only.
  const refused = new Map();
  for (const [id, run] of runs) {
    refused.set(run, run.refused);
    run.refused = new Set();
    if (now - run.seenAt > FORGET_RUN_MS) runs.delete(id);
  }
  const crossings = [];
  for (const departure of departures) {
    const run = runs.get(departure.passage) ?? {
      above: new Set(),
      tracked: false,
      fired: new Set(),
      refused: new Set(),
    };
    runs.set(departure.passage, run);
    run.seenAt = now;
    run.tracked ||= departure.realtime;
    if (run.tracked && !departure.realtime) continue;
    // It left while the reads were failing: too late for any mark.
    const { missed } = run;
    run.missed = false;
    if (missed && departure.gone) continue;
    const answersTo = departure.realtime ? [TRACKING.LIVE, TRACKING.ALL] : [TRACKING.ALL];
    for (const threshold of DEPARTURE_THRESHOLDS) {
      if (departure.minutes > threshold) {
        run.above.add(threshold);
        continue;
      }
      if (!run.above.has(threshold)) continue;
      for (const tracking of answersTo) {
        const mark = `${tracking}:${threshold}`;
        if (run.fired.has(mark)) continue;
        run.fired.add(mark);
        crossings.push({ departure, threshold, tracking, refused: () => run.refused.add(mark) });
      }
    }
    if (departure.gone) continue;
    // "10 minutes" is not worth saying any more once "3 minutes" is true.
    const lowest = DEPARTURE_THRESHOLDS.find((threshold) => departure.minutes <= threshold);
    for (const tracking of answersTo) {
      if (refused.get(run)?.delete(`${tracking}:${lowest}`)) {
        crossings.push({ departure, threshold: lowest, tracking });
      }
    }
  }
  return crossings;
}

/** The connection was never made: the event did not leave. */
const NOT_CONNECTED = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/**
 * Whether Gladys certainly did not take an event: it answered with a refusal
 * (`GladysApiError`, any answer that is no success), or was never reached (the
 * SDK lets the "fetch failed" of Node through, its cause tells). An answer that
 * does not come (the `TimeoutError` of the SDK after 15 s, a connection cut)
 * says nothing: the scene may have run, and must not run twice.
 * @param {Error & { cause?: Error & { code?: string, syscall?: string, errors?: Error[] } }} err
 */
function wasNotTaken(err) {
  if (err instanceof GladysApiError) return true;
  // One error per address tried, when the name of Gladys has several.
  return [err?.cause, ...(err?.cause?.errors ?? [])].some(
    (cause) => NOT_CONNECTED.has(cause?.code) || cause?.syscall === 'connect',
  );
}

/**
 * The scene events a read produced, as `{ key, data, refused }`: `key` and
 * `data` ready for `publishSceneEvent`.
 *
 * The `stop` field is a `source: "devices"` select: the core compares the
 * external_id sent here with the device the author picked.
 *
 * @param {object} blueprint the blueprint that was read
 * @param {string} deviceExternalId
 * @param {string} name the name of the device, for the scene variables
 * @param {object[]} departures the ones that were just read
 * @param {string} language of the words given to the scene
 * @returns {{ key: string, data: Record<string, string | number | boolean | null>,
 *   refused?: () => void }[]}
 */
function sceneEventsOf(blueprint, deviceExternalId, name, departures, language) {
  if (blueprint.type !== STOP_TYPE) return [];
  if (!followedRuns.has(blueprint.key)) followedRuns.set(blueprint.key, new Map());
  return departureCrossings(followedRuns.get(blueprint.key), departures).map(
    ({ departure, threshold, tracking, refused }) => ({
      key: SCENE_TRIGGERS.DEPARTURE_APPROACHING,
      data: {
        stop: deviceExternalId,
        stop_name: name,
        route: departure.route,
        threshold: String(threshold),
        tracking,
        minutes: departure.minutes,
        ...timingOf(departure, language),
      },
      refused,
    }),
  );
}

/**
 * Remember a fresh reading of a device and fire the scene events it produced.
 *
 * @param {object} gladys
 * @param {object} blueprint
 * @param {string} name the name of the device, for the scene variables
 * @param {{ departures: object[] } | null | undefined} reading what `blueprint.onPoll` returned
 * @param {string} language of the words given to the scene
 */
export async function publishSceneEvents(gladys, blueprint, name, reading, language) {
  if (reading === undefined || reading === null) {
    return;
  }
  const events = sceneEventsOf(
    blueprint,
    blueprint.deviceExternalId(gladys),
    name,
    reading.departures,
    language,
  );
  for (const { key, data, refused } of events) {
    try {
      await gladys.publishSceneEvent(key, data);
      logger.info(`Scene event ${key} fired for ${name}`);
    } catch (err) {
      if (wasNotTaken(err)) refused?.();
      logger.warn(`Scene event ${key} for ${name} could not be published: ${err.message}`);
    }
  }
}
