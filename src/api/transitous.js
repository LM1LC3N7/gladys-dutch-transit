// -----------------------------------------------------------------------------
// Transitous (https://transitous.org): the timetable of a stop.
//
// The national real-time feed only carries what differs from the timetable:
// a tram on time that has not left its terminus is absent from it, and the
// stops a running bus will reach with an unchanged delay are absent too. The
// feed alone would read "no departure" at a stop served in five minutes. The
// timetable itself weighs 220 MB: far too much for this container.
//
// Transitous is a free, community-run public transport routing service
// (MOTIS) that loads this very timetable among a thousand others, with the
// same trip ids. It gives the next scheduled departures of ONE stop, with
// their line and direction, in a few kilobytes; src/api/realtime.js then
// applies the feed to them.
//
// Its usage policy (https://transitous.org/api/) asks for a User-Agent naming
// the application and a contact (src/api/http.js sends it), for open-source,
// non-commercial use only, and to stay light: a timetable is read again every
// half hour, never per refresh.
//
// Transitous ids are the GTFS ids prefixed with the feed (NETWORK.transitousPrefix).
// -----------------------------------------------------------------------------

import { createLogger } from '@gladysassistant/integration-sdk';
import { readBodyJson, request, SourcePausedError } from './http.js';
import { NETWORK } from '../network.js';
import { distanceMeters, stopByCode, stopIdOwner } from './stops.js';

const logger = createLogger({ name: 'transitous' });

// One collator for good: an Intl object built per call holds native memory
// that the garbage collector is slow to give back.
const routeOrder = new Intl.Collator('en', { numeric: true });

export const TRANSITOUS_API_URL = 'https://api.transitous.org/api';

/** How many departures a timetable holds: over an hour of the busiest quays. */
export const SCHEDULE_COUNT = 100;
/** A timetable is read again after this. */
export const SCHEDULE_REFRESH_MS = 30 * 60_000;
/** One that is running out is read again sooner, and so is a failed one. */
export const SCHEDULE_RETRY_MS = 5 * 60_000;
/** A vehicle later than this is not waited for. */
const LATE_SECONDS = 60 * 60;
/** Fewer departures left than this: running out. */
const FEW_DEPARTURES = 5;
/** A timetable older than this is not shown any more. */
export const SCHEDULE_MAX_MS = 6 * 60 * 60_000;

// Only the quay itself: Transitous would otherwise answer for every quay of
// the stop, and the one across the street goes the other way.
const QUAY_RADIUS_METERS = 5;
/** Two positions of one quay: the rounding of the coordinates. */
const SAME_PLACE_METERS = 2;

/** Error of the Transitous API, with the explanation the user can act on. */
export class TransitousError extends Error {
  /**
   * @param {string} message
   * @param {{ status?: number }} [details]
   */
  constructor(message, { status } = {}) {
    super(message);
    this.name = 'TransitousError';
    this.status = status;
    this.userMessage = {
      en: 'The timetable (Transitous) does not answer right now: a later refresh will try again.',
      fr: 'Les horaires (Transitous) ne répondent pas pour l’instant : un prochain rafraîchissement réessaiera.',
    };
  }
}

async function getStopTimes(query) {
  let response;
  try {
    response = await request(
      `${TRANSITOUS_API_URL}/v5/stoptimes?${query}&n=${SCHEDULE_COUNT}` +
        `&radius=${QUAY_RADIUS_METERS}&exactRadius=true`,
      { headers: { Accept: 'application/json' } },
    );
  } catch (err) {
    if (err instanceof SourcePausedError) throw new TransitousError(err.message);
    throw new TransitousError(`Transitous unreachable: ${err.message}`);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new TransitousError(`Transitous answered HTTP ${response.status}`, {
      status: response.status,
    });
  }
  let payload;
  try {
    payload = await readBodyJson(response);
  } catch (err) {
    throw new TransitousError(`Transitous answered something unreadable: ${err.message}`);
  }
  // An answer of another shape is no empty timetable.
  if (!Array.isArray(payload?.stopTimes)) {
    throw new TransitousError('Transitous answered without any list of departures');
  }
  return payload.stopTimes;
}

/**
 * The GTFS id behind a Transitous id: `nl-OpenOV_3979920` → `3979920`. Trip
 * ids carry a date before the prefix (`20261224_04:31_nl-OpenOV_408141754`).
 * @param {unknown} transitousId
 */
export function gtfsId(transitousId) {
  const value = String(transitousId ?? '');
  const at = value.lastIndexOf(NETWORK.transitousPrefix);
  return at === -1 ? value : value.slice(at + NETWORK.transitousPrefix.length);
}

/** The longest headsign read; the rest is cut. */
const MAX_HEADSIGN = 200;

/**
 * A headsign without the route it repeats ("24 Amsterdam, Frederiksplein"
 * reads as "Amsterdam, Frederiksplein" on a board already showing the route).
 * @param {string} headsign
 * @param {string} route
 */
export function tidyHeadsign(headsign, route) {
  // A headsign is a few words: the cap keeps the regex below linear on a
  // hostile one (80 000 spaces).
  const full = String(headsign ?? '')
    .trim()
    .slice(0, MAX_HEADSIGN);
  const prefix = `${route} `;
  let value = full;
  if (route && value.toLowerCase().startsWith(prefix.toLowerCase())) {
    value = value.slice(prefix.length);
  }
  // A "~" marks a scheduled time on the boards.
  value = value.replace(/\s+~\s+/g, ' / ').trim();
  return value || full;
}

/** Whether a place of the answer is the quay asked for. */
function isQuay(place, stop) {
  const id = gtfsId(place.stopId);
  if (stop.ids.includes(id)) return true;
  // The stop_ids are numbered anew at times: an id no quay of the table has,
  // on the very place of this one, is this one.
  return (
    !stopIdOwner(id) &&
    Number.isFinite(place.lat) &&
    Number.isFinite(place.lon) &&
    distanceMeters(place, stop) <= SAME_PLACE_METERS
  );
}

/**
 * One scheduled departure, or null for an entry that is none.
 * @param {object} entry
 * @param {import('./stops.js').Stop} stop
 */
function readEntry(entry, stop) {
  const place = entry?.place ?? {};
  if (!isQuay(place, stop)) return null;
  // A terminus: the trip ends here, nobody boards it.
  if (place.pickupType === 'NOT_ALLOWED') return null;
  const at = Date.parse(place.scheduledDeparture ?? place.departure);
  if (!Number.isFinite(at)) return null;
  const route = String(entry.routeShortName || entry.displayName || entry.routeLongName || '')
    .trim()
    .slice(0, 40);
  return {
    tripId: gtfsId(entry.tripId),
    stopId: gtfsId(place.stopId),
    route,
    headsign: tidyHeadsign(entry.headsign, route),
    scheduled: Math.floor(at / 1000),
    cancelled: entry.cancelled === true || entry.tripCancelled === true || place.cancelled === true,
  };
}

/** The timetable of a quay, by its stop_id, else by its place. */
async function readSchedule(stop) {
  for (const id of stop.ids) {
    try {
      return await getStopTimes(`stopId=${encodeURIComponent(NETWORK.transitousPrefix + id)}`);
    } catch (err) {
      // 404: a stop_id of another day.
      if (err.status !== 404) throw err;
    }
  }
  const entries = await getStopTimes(`center=${stop.lat},${stop.lon}`);
  if (entries.length === 0) {
    throw new TransitousError(`Stop ${stop.code} is not in the timetable of Transitous`);
  }
  return entries;
}

/**
 * @typedef {{ tripId: string, stopId: string, route: string, headsign: string,
 *   scheduled: number, cancelled: boolean }} ScheduledDeparture
 */

/**
 * The timetables read, per stop code. `at` and `attempt` are on the monotonic
 * clock.
 * @type {Map<string, { at: number, attempt: number, departures: ScheduledDeparture[] | null,
 *   error: Error | null, pending: Promise<void> | null }>}
 */
const schedules = new Map();

/** Forget every timetable (tests). */
export function clearTransitousCache() {
  schedules.clear();
}

/** Whether a timetable still says something of what comes next. */
function usable(entry, nowSeconds, mono) {
  if (!entry.departures) return false;
  const age = mono - entry.at;
  if (age < 0 || age >= SCHEDULE_MAX_MS) return false;
  // Read empty: a stop nothing serves. Run out: unknown, not "no departure".
  return entry.departures.length === 0 || entry.departures.at(-1).scheduled >= nowSeconds;
}

/**
 * The departures of the last timetable whose time has just passed and which
 * the new one, starting now, may lack: a late vehicle is still to come.
 */
function lateOnes(before, read, nowSeconds) {
  const known = new Set(read.map(({ tripId, scheduled }) => `${tripId}|${scheduled}`));
  return (before ?? []).filter(
    ({ tripId, scheduled }) =>
      scheduled < nowSeconds &&
      scheduled >= nowSeconds - LATE_SECONDS &&
      !known.has(`${tripId}|${scheduled}`),
  );
}

function isDue(entry, nowSeconds, mono) {
  if (mono < entry.attempt) return true;
  const sinceAttempt = mono - entry.attempt;
  if (sinceAttempt < SCHEDULE_RETRY_MS) return false;
  if (entry.error || !entry.departures) return true;
  if (sinceAttempt >= SCHEDULE_REFRESH_MS) return true;
  const left = entry.departures.filter((next) => next.scheduled >= nowSeconds).length;
  return entry.departures.length > 0 && left < FEW_DEPARTURES;
}

/**
 * The scheduled departures of a stop, soonest first, read again when due. A
 * failed read leaves the last timetable in place while it still says what
 * comes next.
 *
 * @param {string} code the quay number
 * @param {{ mono?: number, now?: number }} [options] `mono` ages the cache
 *   (monotonic clock), `now` is the wall clock, in ms
 * @returns {Promise<ScheduledDeparture[]>}
 */
export async function scheduleOf(code, { mono = performance.now(), now = Date.now() } = {}) {
  const stop = stopByCode(code);
  if (!stop) throw new TransitousError(`Stop ${code} is not in the stop table`);
  const nowSeconds = Math.floor(now / 1000);
  let entry = schedules.get(stop.code);
  if (!entry) {
    // The stops nobody asks about any more (a search, a deleted device).
    for (const [other, { attempt }] of schedules) {
      if (mono - attempt >= SCHEDULE_MAX_MS) schedules.delete(other);
    }
    entry = { at: mono, attempt: -Infinity, departures: null, error: null, pending: null };
    schedules.set(stop.code, entry);
  }
  if (!entry.pending && isDue(entry, nowSeconds, mono)) {
    entry.attempt = mono;
    entry.pending = readSchedule(stop)
      .then((entries) => {
        const read = entries.map((raw) => readEntry(raw, stop)).filter(Boolean);
        entry.departures = [...lateOnes(entry.departures, read, nowSeconds), ...read].sort(
          (a, b) => a.scheduled - b.scheduled,
        );
        entry.at = mono;
        entry.error = null;
      })
      .catch((err) => {
        entry.error = err;
        logger.warn(`Timetable of stop ${stop.code} not read: ${err.message}`);
      })
      .finally(() => {
        entry.pending = null;
      });
  }
  if (entry.pending) await entry.pending;
  if (usable(entry, nowSeconds, mono)) return entry.departures;
  throw entry.error ?? new TransitousError(`The timetable of stop ${stop.code} has run out`);
}

/** The trips of every timetable held: what the decoder of the feed keeps. */
export function scheduledTripIds() {
  const ids = new Set();
  for (const { departures } of schedules.values()) {
    for (const { tripId } of departures ?? []) ids.add(tripId);
  }
  return ids;
}

/**
 * The routes calling at a stop, each with its direction — what tells
 * "Amsterdam, Dam (24 → Frederiksplein)" from the stop across the street.
 * `null` when Transitous cannot answer (the caller falls back on the stop
 * name).
 *
 * @param {string} code
 * @param {{ mono?: number, now?: number }} [options]
 * @returns {Promise<{ code: string, name: string,
 *   routes: { route: string, headsigns: string[] }[] } | null>}
 */
export async function describeStop(code, options) {
  const stop = stopByCode(code);
  if (!stop) return null;
  let departures;
  try {
    departures = await scheduleOf(code, options);
  } catch (err) {
    logger.debug(`Stop ${code} could not be described: ${err.message}`);
    return null;
  }
  // A route may call in both directions at a terminus or on a loop: keep
  // every direction, in order of appearance.
  const byRoute = new Map();
  for (const { route, headsign } of departures) {
    if (!route) continue;
    const headsigns = byRoute.get(route) ?? [];
    if (headsign && !headsigns.includes(headsign)) headsigns.push(headsign);
    byRoute.set(route, headsigns);
  }
  const routes = [...byRoute]
    .map(([route, headsigns]) => ({ route, headsigns }))
    .sort((a, b) => routeOrder.compare(a.route, b.route));
  return { code: stop.code, name: stop.name, routes };
}

/**
 * "4 → Station RAI, 24 → Frederiksplein": the routes of a stop with their directions.
 * @param {{ routes: { route: string, headsigns: string[] }[] } | null} description
 */
export function formatRoutes(description) {
  return (description?.routes ?? [])
    .map(({ route, headsigns }) =>
      headsigns?.length ? `${route} → ${headsigns.join('/')}` : route,
    )
    .join(', ');
}
