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
// A failed publication only costs the event: the poll has already published
// its states.
// -----------------------------------------------------------------------------

import { createLogger } from '@gladysassistant/integration-sdk';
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
 * The fewest minutes each followed departure was seen at, per blueprint key.
 * @type {Map<string, Map<string, number>>}
 */
const followed = new Map();

/**
 * Forget the departures followed at one device: the next one starts afresh
 * (a device in outage, src/devices/outage.js).
 * @param {string} key the blueprint key
 */
export function forgetSceneReading(key) {
  followed.delete(key);
}

/** Forget every departure followed (configuration change, tests). */
export function clearSceneMemory() {
  followed.clear();
}

/**
 * The departures of a read to compare the next one with: each passage and the
 * fewest minutes it was ever seen at. A bus whose delay grows then shrinks
 * comes back to "5 minutes away": it already did, and is announced once.
 *
 * A passage is one run at one time (`passage`, src/api/realtime.js), never a
 * trip id alone: the same trip_id runs again the next day, and a quiet stop
 * shows both. Today's bus read against tomorrow's (1,444 minutes) would cross
 * every mark at every read.
 *
 * @param {Map<string, number>} before
 * @param {{ passage: string, minutes: number }[]} current
 * @returns {Map<string, number>}
 */
export function followDepartures(before, current) {
  return new Map(
    current.map(({ passage, minutes }) => [
      passage,
      Math.min(minutes, before.get(passage) ?? Infinity),
    ]),
  );
}

/**
 * The thresholds each bus of a stop crossed since the reads before.
 *
 * GTFS-Realtime identifies the trip: the next bus of the same route taking the
 * place of the one that just left is never mistaken for a crossing. Every mark
 * crossed fires, not only the closest one: a stop read every five minutes can
 * go from 11 to 4 in one step, and a scene waiting for "10" is as entitled to
 * run as one waiting for "5". A departure absent from the previous read is not
 * followed yet — it appeared, it did not approach.
 *
 * @param {Map<string, number>} before see `followDepartures`
 * @param {{ passage: string, route: string, minutes: number }[]} current
 * @returns {{ departure: object, threshold: number }[]}
 */
export function departureCrossings(before, current) {
  const crossings = [];
  for (const departure of current) {
    const was = before.get(departure.passage);
    if (was === undefined) continue;
    for (const threshold of DEPARTURE_THRESHOLDS) {
      if (was > threshold && departure.minutes <= threshold) {
        crossings.push({ departure, threshold });
      }
    }
  }
  return crossings;
}

/**
 * The scene events a read produced, as `{ key, data }` ready for
 * `publishSceneEvent`.
 *
 * The `stop` field is a `source: "devices"` select: the core compares the
 * external_id sent here with the device the author picked.
 *
 * @param {object} blueprint the blueprint that was read
 * @param {string} deviceExternalId
 * @param {string} name the name of the device, for the scene variables
 * @param {Map<string, number>} before the departures followed so far
 * @param {object[]} departures the ones that were just read
 * @returns {{ key: string, data: Record<string, string | number | boolean | null> }[]}
 */
export function sceneEventsBetween(blueprint, deviceExternalId, name, before, departures) {
  if (blueprint.type !== STOP_TYPE) return [];
  return departureCrossings(before, departures).map(({ departure, threshold }) => ({
    key: SCENE_TRIGGERS.DEPARTURE_APPROACHING,
    data: {
      stop: deviceExternalId,
      stop_name: name,
      route: departure.route,
      threshold: String(threshold),
      minutes: departure.minutes,
    },
  }));
}

/**
 * Remember a fresh reading of a device and fire the scene events it produced.
 *
 * @param {object} gladys
 * @param {object} blueprint
 * @param {string} name the name of the device, for the scene variables
 * @param {{ departures: object[] } | null | undefined} reading what `blueprint.onPoll` returned
 */
export async function publishSceneEvents(gladys, blueprint, name, reading) {
  if (reading === undefined || reading === null) {
    return;
  }
  const { departures } = reading;
  const before = followed.get(blueprint.key);
  followed.set(blueprint.key, followDepartures(before ?? new Map(), departures));
  if (before === undefined) {
    return;
  }

  const events = sceneEventsBetween(
    blueprint,
    blueprint.deviceExternalId(gladys),
    name,
    before,
    departures,
  );
  for (const { key, data } of events) {
    try {
      await gladys.publishSceneEvent(key, data);
      logger.info(`Scene event ${key} fired for ${name}`);
    } catch (err) {
      logger.warn(`Scene event ${key} for ${name} could not be published: ${err.message}`);
    }
  }
}
