// -----------------------------------------------------------------------------
// The next departures of a stop: its timetable (src/api/transitous.js) with the
// national real-time feed (GTFS-Realtime TripUpdates) applied to it.
//
// The feed names what differs from the timetable: delays, cancelled trips,
// skipped stops. A trip it does not name is on time or has not left yet: its
// departure is shown at its scheduled time, marked as such (`realtime: false`,
// a "~" on the boards).
//
// The predictions of the whole country come as ONE file: 0.3 MB compressed at
// night, about 1.8 MB in the day. Three consequences:
//
//   - it is read once per refresh interval, never more than once a minute (the
//     rule of the source), whatever the number of stops, widgets and scenes:
//     each takes its share from the last read. Watching ten stops costs what
//     watching one does;
//   - the request is conditional: an unchanged file answers 304 and the last
//     read goes on;
//   - its bytes are kept in the chunks they came in, and only the trips of the
//     timetables held are ever turned into objects (src/api/gtfsRealtime.js).
//     A stop added between two reads is decoded from the same bytes.
//
// An error, an empty file, a web page or an old file is an error with a
// message, never a board that reads "no departure" nor one of scheduled times
// passed off as the state of the traffic.
// -----------------------------------------------------------------------------

import { createLogger } from '@gladysassistant/integration-sdk';
import { readBodyChunks, request, SourcePausedError } from './http.js';
import {
  GtfsRealtimeDecodeError,
  decodeTripUpdates,
  STOP_SCHEDULE_RELATIONSHIP,
  TRIP_SCHEDULE_RELATIONSHIP,
} from './gtfsRealtime.js';
import { stopPlatformId } from '../config.js';
import { readFloorMs } from '../devices/pollSchedule.js';
import { NETWORK } from '../network.js';
import { normalizeRoute, stopByCode } from './stops.js';
import {
  passageKey,
  scheduledTripIds,
  scheduleOf,
  TransitousError,
  UNCERTAIN_MESSAGE,
} from './transitous.js';
import { recordTracking } from '../devices/tracking.js';

const logger = createLogger({ name: 'realtime' });

const { source: SOURCE } = NETWORK;

// A departure this far in the past is a vehicle that has left.
const DEPARTED_GRACE_SECONDS = 30;

// A feed whose header is older than this has stalled: it is still served (it
// is the best information there is), but the logs say so once.
export const STALE_FEED_SECONDS = 5 * 60;

// A header older than this is a feed that stopped: its predictions are not
// shown as real time any more, the read fails (and the outage of
// src/devices/outage.js says so).
export const DEAD_FEED_SECONDS = 10 * 60;

/**
 * How long the last good read stands in for a file served cut short or
 * empty: the times of the feed are absolute, so a reading of a few minutes
 * still gives the right waits.
 */
export const STALE_FEED_MAX_MS = 5 * 60_000;

/**
 * The biggest feed read, once decompressed. 1.3 MB at night, several times
 * that in the day (docs in TODO.md): room for growth, far from what would
 * fill the container.
 */
export const MAX_FEED_BYTES = 32 * 1024 * 1024;

/** The feed is 2 MB: a slow line, not a stalled one. */
export const FEED_TIMEOUT_MS = 30_000;

/** Error of the feed, with the explanation the user can act on. */
export class RealtimeApiError extends Error {
  /**
   * @param {string} message technical message, for the logs
   * @param {{ status?: number, userMessage?: { en: string, fr: string } }} [details]
   */
  constructor(message, { status, userMessage } = {}) {
    super(message);
    this.name = 'RealtimeApiError';
    this.status = status;
    this.userMessage = userMessage;
  }
}

/** The feed is not published any more (HTTP 404 or 410). @param {number} status */
function goneMessage(status) {
  return {
    en: `The real-time feed of ${SOURCE} is not published any more (HTTP ${status}): no value is shown until it comes back.`,
    fr: `Le flux temps réel de ${SOURCE} n’est plus publié (HTTP ${status}) : aucune valeur n’est affichée jusqu’à son retour.`,
  };
}

/** Something answered that is not GTFS-Realtime (HTML page, empty, cut short). */
export const UNREADABLE_FEED_MESSAGE = {
  en: `${SOURCE} answered something that is not a real-time feed (a web page, an empty or cut file): the next refresh will try again.`,
  fr: `${SOURCE} a répondu autre chose qu’un flux temps réel (une page web, un fichier vide ou coupé) : le prochain rafraîchissement réessaiera.`,
};

/**
 * The error of a refused request, carrying what to do about it.
 * @param {number} status
 * @returns {RealtimeApiError}
 */
export function realtimeErrorFor(status) {
  const message = `${SOURCE} answered HTTP ${status}`;
  if (status === 429) {
    return new RealtimeApiError(`${message} (rate limited)`, {
      status,
      userMessage: {
        en: `${SOURCE} is rate limiting requests right now: a later refresh will try again.`,
        fr: `${SOURCE} limite les requêtes en ce moment : un prochain rafraîchissement réessaiera.`,
      },
    });
  }
  if (status === 404 || status === 410) {
    return new RealtimeApiError(`${message} (feed gone)`, {
      status,
      userMessage: goneMessage(status),
    });
  }
  return new RealtimeApiError(message, { status });
}

/** The message of a source left alone after failures. @param {SourcePausedError} err */
function pausedError(err) {
  const minutes = Math.max(1, Math.ceil(err.retryInMs / 60_000));
  const gone = err.status === 404 || err.status === 410 ? goneMessage(err.status) : null;
  return new RealtimeApiError(err.message, {
    status: err.status,
    userMessage: {
      en: `${gone?.en ?? `${SOURCE} did not answer well lately:`} ${gone ? 'Next' : 'next'} try in ${minutes} min.`,
      fr: `${gone?.fr ?? `${SOURCE} a mal répondu ces derniers temps :`} ${gone ? 'Prochain' : 'prochain'} essai dans ${minutes} min.`,
    },
  });
}

/**
 * GET the feed, unless it is still the version of `known`.
 * @param {{ etag: string | null, lastModified: string | null } | null} known
 * @returns {Promise<{ chunks: Uint8Array[], etag: string | null,
 *   lastModified: string | null } | null>} null: not modified
 */
async function readFeed(known) {
  let response;
  try {
    response = await request(NETWORK.realtime.tripUpdatesUrl, {
      timeoutMs: FEED_TIMEOUT_MS,
      // A feed taken off the server is asked again ever later, not once per
      // refresh without end.
      pauseGone: true,
      headers: {
        Accept: 'application/x-protobuf, application/octet-stream;q=0.9, */*;q=0.8',
        'Accept-Encoding': 'gzip',
        ...(known?.etag ? { 'If-None-Match': known.etag } : {}),
        ...(known?.lastModified ? { 'If-Modified-Since': known.lastModified } : {}),
      },
    });
  } catch (err) {
    if (err instanceof SourcePausedError) throw pausedError(err);
    throw new RealtimeApiError(`${SOURCE} unreachable: ${err.message}`, {
      userMessage: {
        en: `${SOURCE} cannot be reached: a later refresh will try again.`,
        fr: `${SOURCE} est injoignable : un prochain rafraîchissement réessaiera.`,
      },
    });
  }
  if (response.status === 304 && known) return null;
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw realtimeErrorFor(response.status);
  }
  const chunks = await readBodyChunks(response, MAX_FEED_BYTES);
  // An empty body decodes as a feed without any trip: every board would go
  // blank.
  if (chunks.every((chunk) => chunk.length === 0)) {
    throw new GtfsRealtimeDecodeError('empty feed');
  }
  return {
    chunks,
    etag: response.headers.get('etag'),
    lastModified: response.headers.get('last-modified'),
  };
}

// --- The last read ---------------------------------------------------------------

/**
 * The last good read: when it was asked (`mono`), its bytes, and the trips
 * decoded from them.
 * @type {{ mono: number, chunks: Uint8Array[], etag: string | null, lastModified: string | null,
 *   decoded: { tripIds: Set<string>, feed: ReturnType<typeof decodeTripUpdates> } | null } | null}
 */
let cache = null;
/** The last request sent, good or not, and the error it ended with. */
let lastAttempt = { mono: -Infinity, error: null };
/** @type {Promise<object> | null} */
let inFlight = null;
let staleFeedReported = false;

/**
 * The configuration changed: the trips are decoded anew. The bytes and the
 * date of the last request stay: a change of configuration is no reason to ask
 * the source twice in a minute.
 */
export function clearRealtimeCache() {
  if (cache) cache.decoded = null;
  staleFeedReported = false;
}

/** Forget everything, the bytes included (tests). */
export function resetRealtime() {
  cache = null;
  lastAttempt = { mono: -Infinity, error: null };
  inFlight = null;
  clearRealtimeCache();
}

/**
 * A read decoded for the trips of the timetables held, decoded again only when
 * a timetable brought new trips. Throws GtfsRealtimeDecodeError on a corrupt
 * feed.
 */
function decoded(entry) {
  const tripIds = scheduledTripIds();
  if (!entry.decoded || !tripIds.isSubsetOf(entry.decoded.tripIds)) {
    const feed = decodeTripUpdates(entry.chunks, tripIds);
    logger.debug(
      `TripUpdates: ${feed.entities} trips, ${feed.trips.size} of the ${tripIds.size} watched`,
    );
    entry.decoded = { tripIds, feed };
  }
  return entry.decoded.feed;
}

/**
 * How long a read stands for the next asker: a little under the configured
 * interval (`readFloorMs`: a tick a second early must not wait a whole
 * further tick), never under the minute the source asks for.
 * @param {{ departures_poll_frequency: number }} config
 */
export function feedMaxAgeMs(config) {
  return Math.max(
    NETWORK.realtime.minIntervalMs,
    readFloorMs(config.departures_poll_frequency * 1000),
  );
}

/** One request, shared by everyone asking meanwhile. */
function refresh(mono) {
  inFlight ??= (async () => {
    lastAttempt = { mono, error: null };
    try {
      const read = await readFeed(cache);
      if (read) {
        const entry = { ...read, mono, decoded: null };
        // A corrupt feed fails here, before it takes the place of a good one.
        // The country is never without a trip (4,700 in the dead of night): a
        // header alone is no state of the traffic either.
        if (decoded(entry).entities === 0) {
          throw new GtfsRealtimeDecodeError('feed without any trip');
        }
        cache = entry;
      } else {
        cache.mono = mono;
      }
    } catch (err) {
      if (err instanceof GtfsRealtimeDecodeError) err.userMessage = UNREADABLE_FEED_MESSAGE;
      lastAttempt.error = err;
      throw err;
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

/**
 * The feed decoded for the timetables held, read at most once per refresh interval
 * whatever the number of askers. After a failure too, the source is not asked
 * again within the minute: the same error answers.
 *
 * @param {ReturnType<import('../config.js').normalizeConfig>} config
 * @param {{ mono?: number }} [options] `mono` ages
 *   the read on the monotonic clock: a wall clock set back must not keep an
 *   old feed "fresh"
 */
export async function getTripUpdates(config, { mono = performance.now() } = {}) {
  let error = null;
  if (inFlight || !cache || mono - cache.mono >= feedMaxAgeMs(config)) {
    if (!inFlight && mono - lastAttempt.mono < NETWORK.realtime.minIntervalMs) {
      error = lastAttempt.error;
    } else {
      await refresh(mono).catch((err) => {
        error = err;
      });
    }
  }
  if (error) {
    // A file cut short while the server rewrites it: the last good read
    // stands in for a few minutes. It keeps its age: the feed is asked again
    // at the next minute.
    const standsIn =
      error instanceof GtfsRealtimeDecodeError && cache && mono - cache.mono < STALE_FEED_MAX_MS;
    if (!standsIn) throw error;
    logger.debug(`${error.message}: the last good read stands in`);
  }
  return decoded(cache);
}

// --- Departures ------------------------------------------------------------------

/** How far a stop time may be from the timetable and still be that passage. */
const SAME_PASSAGE_SECONDS = 120;
/** A departure this old is one the feed must know, up to this long after. */
const PASSED_AFTER_SECONDS = 60;
const PASSED_BEFORE_SECONDS = 10 * 60;
/** Without a service day: the same trip of another day is 24 h away. */
const HALF_DAY_SECONDS = 12 * 3600;
/** A timetable ending sooner than this cannot say "no departure". */
const COVERED_SECONDS = 30 * 60;

// Built once, never per call: every formatter holds native memory.
const amsterdamHour = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Amsterdam',
  hour: '2-digit',
  hourCycle: 'h23',
});

/**
 * When a run starts (POSIX seconds): GTFS counts the hours from "noon minus
 * twelve hours", so that a night when the clocks change is no exception, and
 * goes past 24:00:00 for the runs after midnight.
 * @param {{ startDate?: string, startTime?: string }} run
 * @returns {number | null} null without a readable date and time
 */
export function runStart({ startDate, startTime }) {
  const date = /^(\d{4})(\d{2})(\d{2})$/.exec(startDate ?? '');
  const time = /^(\d{1,2}):(\d{2}):(\d{2})$/.exec(startTime ?? '');
  if (!date || !time) return null;
  const noonUtc = Date.UTC(Number(date[1]), Number(date[2]) - 1, Number(date[3]), 12);
  const hour = Number(amsterdamHour.format(noonUtc));
  const dayStart = noonUtc / 1000 - hour * 3600;
  return dayStart + Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3]);
}

const isCancelled = (run) => run.scheduleRelationship === TRIP_SCHEDULE_RELATIONSHIP.CANCELED;
const isSkipped = (update) => update.scheduleRelationship === STOP_SCHEDULE_RELATIONSHIP.SKIPPED;
const isNoData = (update) => update.scheduleRelationship === STOP_SCHEDULE_RELATIONSHIP.NO_DATA;

/** The time and the delay of an update, the departure first. */
function eventOf(update) {
  return update.departure?.time ? update.departure : update.arrival;
}

/** The planned time of the first stop a run times (POSIX seconds). */
function plannedTime(run) {
  for (const update of run.updates) {
    const event = eventOf(update);
    if (event?.time) return event.time - (event.delay ?? 0);
  }
  return null;
}

/**
 * Whether a run of the feed is the one of a scheduled departure, which has its
 * trip id: the feed also holds the cancelled runs of the days before, and the
 * timetable those of the days after.
 *
 * Both name the service day of the run, the same way after midnight. Most
 * cancelled runs carry no start time: the day is all it takes. Should one side
 * not name it, the start of the run, else its first planned time, must be
 * within half a day. With nothing to date it, the run is left aside: a doubt
 * never takes a departure off the board.
 */
function isRunOf(run, { serviceDay, scheduled }) {
  if (run.startDate && serviceDay) return run.startDate === serviceDay;
  const at = runStart(run) ?? plannedTime(run);
  return at !== null && Math.abs(at - scheduled) < HALF_DAY_SECONDS;
}

/** The run of the feed a scheduled departure belongs to: the live one first. */
function runOf(runs, departure) {
  const same = (runs ?? []).filter((run) => isRunOf(run, departure));
  return same.find((run) => !isCancelled(run)) ?? same[0];
}

/**
 * What the feed says of one scheduled departure.
 * @param {import('./gtfsRealtime.js').TripRun | undefined} run
 * @param {{ scheduled: number, cancelled: boolean }} departure
 * @param {string[]} stopIds the stop_ids of the quay
 * @returns {{ time: number, delay?: number, realtime: boolean } | null} null:
 *   the vehicle does not call at the stop
 */
function applyRun(run, { scheduled, cancelled }, stopIds) {
  if (!run) return cancelled ? null : { time: scheduled, realtime: false };
  if (isCancelled(run)) return null;
  const own = run.updates.filter((update) => stopIds.includes(update.stopId));
  // A trip may call twice at a stop (a loop): the closest passage is this one.
  const [passage] = own
    .filter((update) => !isSkipped(update) && !isNoData(update) && eventOf(update)?.time)
    .map((update) => {
      const { time, delay } = eventOf(update);
      const gap = delay === undefined ? 0 : Math.abs(time - delay - scheduled);
      return { time, delay: delay ?? time - scheduled, gap };
    })
    .filter(({ gap }) => gap <= SAME_PASSAGE_SECONDS)
    .sort((a, b) => a.gap - b.gap);
  if (passage) return { time: passage.time, delay: passage.delay, realtime: true };
  if (own.some(isSkipped)) return null;
  if (own.some(isNoData)) return { time: scheduled, realtime: false };
  // A stop the feed does not name keeps the delay of the last one named
  // before it.
  let last = null;
  for (const update of run.updates) {
    const event = eventOf(update);
    if (isSkipped(update) || !event?.time || event.delay === undefined) continue;
    const at = event.time - event.delay;
    if (at <= scheduled && (!last || at >= last.at)) last = { at, delay: event.delay };
  }
  if (last) return { time: scheduled + last.delay, delay: last.delay, realtime: true };
  return { time: scheduled, realtime: false };
}

/**
 * @typedef {{ route: string, headsign: string, tripId: string, passage: string, time: number,
 *   minutes: number, gone: boolean, delaySeconds: number | undefined, realtime: boolean }} Departure
 *   `passage` tells the passages of one trip id apart: another day, a loop;
 *   `gone`: its time is past, by a few seconds at most
 * @typedef {{ departures: Departure[], incomplete: boolean }} Board `incomplete`:
 *   a part of the timetable of the stop could not be read
 */

/** Whether a departure passes the route filter of a watched stop. */
const isWatched = (stop, { route }) =>
  stop.routes.length === 0 || stop.routes.includes(normalizeRoute(route));

/**
 * The upcoming departures of one watched stop, soonest first, route filter
 * applied: its timetable, corrected by the feed.
 *
 * A trip of the feed that the timetable does not hold is left out: nothing
 * would tell its line, its direction, nor a departure from the arrival at a
 * terminus.
 *
 * @param {{ trips: Map<string, import('./gtfsRealtime.js').TripRun[]> }} feed
 * @param {import('./transitous.js').ScheduledDeparture[]} schedule
 * @param {{ id: string, routes: string[] }} stop
 * @param {number} nowSeconds POSIX time
 * @returns {Departure[]}
 */
export function boardOf(feed, schedule, stop, nowSeconds) {
  const ids = stopByCode(stop.id)?.ids ?? [];
  const departures = [];
  for (const entry of schedule) {
    if (!isWatched(stop, entry)) continue;
    const run = runOf(feed.trips.get(entry.tripId), entry);
    // The stop_id of the timetable too: the ids may be numbered anew.
    const passage = applyRun(run, entry, [...ids, entry.stopId]);
    if (!passage || passage.time < nowSeconds - DEPARTED_GRACE_SECONDS) continue;
    departures.push({
      route: entry.route,
      headsign: entry.headsign,
      tripId: entry.tripId,
      passage: passageKey(entry),
      time: passage.time,
      minutes: Math.max(0, Math.floor((passage.time - nowSeconds) / 60)),
      gone: passage.time < nowSeconds,
      delaySeconds: passage.delay,
      realtime: passage.realtime,
    });
  }
  return departures.sort((a, b) => a.time - b.time);
}

/**
 * Throw when the feed is too old to speak for the traffic. A feed without a
 * header time cannot say how old it is: never shown.
 */
function checkAge(timestamp, nowSeconds) {
  if (!timestamp) {
    throw new RealtimeApiError('TripUpdates feed without a header time', {
      userMessage: {
        en: `The real-time feed of ${SOURCE} carries no date: no departure is shown.`,
        fr: `Le flux temps réel de ${SOURCE} ne porte pas de date : aucun passage n’est affiché.`,
      },
    });
  }
  const ageSeconds = nowSeconds - timestamp;
  const minutes = Math.round(ageSeconds / 60);
  if (ageSeconds > DEAD_FEED_SECONDS) {
    throw new RealtimeApiError(`TripUpdates feed is ${minutes} minutes old`, {
      userMessage: {
        en: `The real-time feed of ${SOURCE} has not been updated for ${minutes} min: no departure is shown.`,
        fr: `Le flux temps réel de ${SOURCE} n’est plus mis à jour depuis ${minutes} min : aucun passage n’est affiché.`,
      },
    });
  }
  if (ageSeconds > STALE_FEED_SECONDS && !staleFeedReported) {
    staleFeedReported = true;
    logger.warn(`The feed is ${minutes} minutes old: the predictions may be out of date.`);
  }
}

/**
 * Which departures of the last minutes the feed knows: a vehicle that should
 * have called at the stop is in it, unless its line is not tracked. None of
 * them known, stop after stop: the timetable and the feed do not agree any
 * more on the trip ids, and the status line says so (src/devices/tracking.js).
 * The routes left out by the filter of the stop are not the user's: not counted.
 */
function trackPassed(feed, schedule, stop, nowSeconds) {
  recordTracking(
    schedule
      .filter(
        (entry) =>
          isWatched(stop, entry) &&
          !entry.cancelled &&
          entry.scheduled <= nowSeconds - PASSED_AFTER_SECONDS &&
          entry.scheduled >= nowSeconds - PASSED_BEFORE_SECONDS,
      )
      .map((entry) => ({
        passage: passageKey(entry),
        tracked: runOf(feed.trips.get(entry.tripId), entry) !== undefined,
      })),
  );
}

/**
 * The upcoming departures of one watched stop (see `boardOf`). An empty board
 * is only an answer when the whole timetable was read and goes on for a while:
 * otherwise it is an error.
 *
 * @param {ReturnType<import('../config.js').normalizeConfig>} config
 * @param {{ id: string, routes: string[] }} stop
 * @param {{ now?: number, mono?: number }} [options] `now` dates the
 *   countdowns (wall clock), `mono` ages the caches
 * @returns {Promise<Board>}
 */
export async function fetchBoard(
  config,
  stop,
  { now = Date.now(), mono = performance.now() } = {},
) {
  // The timetable first: it names the trips to decode.
  const { departures: schedule, until, incomplete } = await scheduleOf(stop.id, { now, mono });
  const feed = await getTripUpdates(config, { mono });
  const nowSeconds = Math.floor(now / 1000);
  checkAge(feed.timestamp, nowSeconds);
  trackPassed(feed, schedule, stop, nowSeconds);
  const departures = boardOf(feed, schedule, stop, nowSeconds);
  if (departures.length === 0 && (incomplete || until < nowSeconds + COVERED_SECONDS)) {
    throw new TransitousError(`Stop ${stopPlatformId(stop)}: no departure known, not all read`, {
      userMessage: UNCERTAIN_MESSAGE,
    });
  }
  logger.debug(`Stop ${stopPlatformId(stop)}: ${departures.length} departure(s)`);
  // The first one leaves after the end of a part of the timetable (a quay with
  // a busy stop_id and a quiet one): another may come before it.
  const [first] = departures;
  const beyond = first !== undefined && first.time - (first.delaySeconds ?? 0) > until;
  return { departures, incomplete: incomplete || beyond };
}
