// -----------------------------------------------------------------------------
// Do the timetable and the real-time feed still speak of the same trips?
//
// They come from two servers and are matched by trip id. The day the ids stop
// agreeing, every departure would quietly turn into a scheduled one ("~"): no
// delay, no cancellation, and nothing to tell it from a quiet evening. So the
// last departures that should have called at the watched stops are counted,
// each once: a vehicle on the road is in the feed (20 of 20 on 2026-12-30).
// When hardly any of them is, the status line of the integration says so.
//
// Lines that are never tracked look the same, and the message fits them too.
// -----------------------------------------------------------------------------

import { createLogger } from '@gladysassistant/integration-sdk';

const logger = createLogger({ name: 'tracking' });

/** The last departures counted. */
export const TRACKING_WINDOW = 20;
/** Fewer than this prove nothing. */
export const TRACKING_MIN = 10;
/** Tracked by this share of them at most: lost. */
const LOST_SHARE = 0.1;

/** @type {Map<string, boolean>} passage -> whether the feed ever named it, oldest first */
const passages = new Map();
let lost = false;
/** @type {(() => unknown) | null} */
let listener = null;

/**
 * Called when the tracking is lost or found again (the status line).
 * @param {(() => unknown) | null} fn
 */
export function setTrackingListener(fn) {
  listener = fn;
}

/** Whether hardly any of the last departures was in the feed. */
export function trackingLost() {
  return lost;
}

/** @param {{ passage: string, tracked: boolean }[]} seen departures that just passed */
export function recordTracking(seen) {
  for (const { passage, tracked } of seen) {
    passages.set(passage, tracked || passages.get(passage) === true);
  }
  for (const passage of passages.keys()) {
    if (passages.size <= TRACKING_WINDOW) break;
    passages.delete(passage);
  }
  const known = [...passages.values()].filter(Boolean).length;
  const next = passages.size >= TRACKING_MIN && known <= passages.size * LOST_SHARE;
  if (next === lost) return;
  lost = next;
  if (lost) {
    logger.warn(
      `${known} of the last ${passages.size} departures in the real-time feed: only scheduled times are shown`,
    );
  } else {
    logger.info('The real-time feed names the departures of the stops again');
  }
  listener?.();
}

/** Forget every departure counted (configuration change, tests). */
export function clearTracking() {
  passages.clear();
  lost = false;
}
