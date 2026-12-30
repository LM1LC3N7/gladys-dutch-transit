// -----------------------------------------------------------------------------
// Payloads shared by the suites, all made up: the timetable of a stop as
// Transitous answers it (trimmed to the fields the integration reads) and the
// national feed, encoded by the test encoder.
//
// The stops are places everybody knows, taken from the stop table
// (gtfs/stops.json), never somebody's home:
//   30005050 = 3979806            Amsterdam, Dam (24)
//   30005051 = 4172824            Amsterdam, Waterlooplein
//   30005031 = 3979709            Amsterdam, Dam (another quay)
//   30005138 = 4154667, 4228747   Amsterdam, Dam (two stop_ids)
// -----------------------------------------------------------------------------

import { NETWORK } from '../../src/network.js';
import { encodeFeed } from './gtfsRealtimeEncoder.js';

export const FEED_PATH = new URL(NETWORK.realtime.tripUpdatesUrl).pathname;
export const TIMETABLE_PATH = '/v5/stoptimes';

/** Dam, the stop most suites watch, and its stop_id. */
export const DAM = '30005050';
export const DAM_ID = '3979806';

const PREFIX = NETWORK.transitousPrefix;

/**
 * /v5/stoptimes for one quay: departures scheduled `minutes` from `now` (ms).
 * @param {number} now
 * @param {object[]} rows
 */
export function timetable(now, rows) {
  const iso = (ms) => new Date(Math.floor(ms / 1000) * 1000).toISOString();
  return {
    stopTimes: rows.map(
      (
        {
          trip,
          minutes,
          route = '24',
          headsign = 'VUmc',
          stopId = DAM_ID,
          lat,
          lon,
          pickupType = 'NORMAL',
          cancelled = false,
          tripCancelled = false,
        },
        index,
      ) => ({
        place: {
          stopId: `${PREFIX}${stopId}`,
          lat,
          lon,
          scheduledDeparture: iso(now + minutes * 60_000),
          departure: iso(now + minutes * 60_000),
          pickupType,
        },
        tripId: `20261011_04:31_${PREFIX}${trip ?? `T${index}`}`,
        routeShortName: route,
        headsign,
        cancelled,
        tripCancelled,
      }),
    ),
  };
}

/**
 * The national feed: `updates` rows are scheduled `minutes` from `now` (ms)
 * and run `delay` seconds late.
 * @param {number} now
 * @param {{ trip: string, date?: string, start?: string, cancelled?: boolean,
 *   updates?: { stopId?: string, minutes?: number, delay?: number, skipped?: boolean,
 *   noData?: boolean }[] }[]} runs
 * @param {number | undefined} [timestamp]
 */
export function nationalFeed(now, runs = [], timestamp = Math.floor(now / 1000)) {
  const seconds = Math.floor(now / 1000);
  return encodeFeed({
    timestamp,
    entities: runs.map(({ trip, date, start, cancelled, updates = [] }, index) => ({
      id: `e${index}`,
      tripUpdate: {
        trip: {
          tripId: trip,
          startDate: date,
          startTime: start,
          scheduleRelationship: cancelled ? 3 : 0,
        },
        stopTimeUpdates: updates.map(
          ({ stopId = DAM_ID, minutes = 0, delay = 0, skipped, noData }) => ({
            stopId,
            ...(skipped ? { scheduleRelationship: 1 } : {}),
            ...(noData ? { scheduleRelationship: 2 } : {}),
            ...(skipped || noData
              ? {}
              : { departure: { time: seconds + minutes * 60 + delay, delay } }),
          }),
        ),
      },
    })),
  });
}
