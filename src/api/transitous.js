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
// their line and direction, in 200 to 400 KB of JSON (a tenth of it on the
// wire); src/api/realtime.js then applies the feed to them.
//
// Its usage policy (https://transitous.org/api/) asks for a User-Agent naming
// the application and a contact (src/api/http.js sends it), for open-source,
// non-commercial use only, and to stay light: a timetable is read again every
// half hour, never per refresh.
//
// A quay may have several stop_ids (8 at most in the table), some of them
// meters apart, each with its own departures: every one is asked, one request
// at a time, and the answers are merged. An id already listed by the answer of
// another one is not asked, and one that serves nothing is asked every three
// hours only. One that no longer exists (404) was numbered anew: whatever stands
// at its own position takes its place. While a part is missing, or a lost
// stop_id is not found again, the timetable says so (`incomplete`).
//
// Transitous ids are the GTFS ids prefixed with the feed (NETWORK.transitousPrefix).
// -----------------------------------------------------------------------------

import { createLogger } from '@gladysassistant/integration-sdk';
import { readBodyJson, request, SourcePausedError } from './http.js';
import { NETWORK } from '../network.js';
import { distanceMeters, placeOfStopId, stopByCode, stopIdOwner } from './stops.js';

const logger = createLogger({ name: 'transitous' });

// One collator for good: an Intl object built per call holds native memory
// that the garbage collector is slow to give back.
const routeOrder = new Intl.Collator('en', { numeric: true });

export const TRANSITOUS_API_URL = 'https://api.transitous.org/api';

/** How many departures an answer holds: over an hour of the busiest quays. */
export const SCHEDULE_COUNT = 100;
/** A timetable is read again after this. */
export const SCHEDULE_REFRESH_MS = 30 * 60_000;
/** One that is running out is read again sooner, and so is a failed one. */
export const SCHEDULE_RETRY_MS = 5 * 60_000;
/** A stop_id without any departure twice in a row is asked this often. */
export const SCHEDULE_IDLE_MS = 3 * 60 * 60_000;
/** A vehicle later than this is not waited for. */
const LATE_SECONDS = 60 * 60;
/** A timetable ending sooner than this is running out. */
const RUNNING_OUT_SECONDS = 15 * 60;
/** A timetable older than this is not shown any more. */
export const SCHEDULE_MAX_MS = 6 * 60 * 60_000;

// Only the stop_id asked for: Transitous would otherwise answer for every quay
// of the stop, and the one across the street goes the other way. Not 0: the
// rounding of the coordinates then loses the stop itself.
const ID_RADIUS_METERS = 1;
/** Two positions of one stop_id: the rounding of the coordinates. */
const SAME_PLACE_METERS = 2;
/** A stop_id looked up by its place: every stop `SAME_PLACE_METERS` may accept. */
const PLACE_RADIUS_METERS = 3;

/** Error of the Transitous API, with the explanation the user can act on. */
export class TransitousError extends Error {
  /**
   * @param {string} message
   * @param {{ status?: number, userMessage?: { en: string, fr: string } }} [details]
   */
  constructor(message, { status, userMessage } = {}) {
    super(message);
    this.name = 'TransitousError';
    this.status = status;
    this.userMessage = userMessage ?? {
      en: 'The timetable (Transitous) does not answer right now: a later refresh will try again.',
      fr: 'Les horaires (Transitous) ne répondent pas pour l’instant : un prochain rafraîchissement réessaiera.',
    };
  }
}

/** Transitous answers, but not about the coming departures of the stop. */
export const UNCERTAIN_MESSAGE = {
  en: 'The timetable (Transitous) does not tell the next departures of this stop right now: they are unknown. A later refresh will try again.',
  fr: 'Les horaires (Transitous) ne disent pas les prochains passages de cet arrêt pour l’instant : ils sont inconnus. Un prochain rafraîchissement réessaiera.',
};

async function getStopTimes(query, radius) {
  let response;
  try {
    response = await request(
      `${TRANSITOUS_API_URL}/v5/stoptimes?${query}&n=${SCHEDULE_COUNT}` +
        `&radius=${radius}&exactRadius=true`,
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

/**
 * The service day of a Transitous trip id: `20261230_24:21_nl-OpenOV_410120129`
 * → `20261230`. It is the `start_date` of the feed: a run leaving after
 * midnight belongs to the day before in both.
 * @param {unknown} transitousId
 * @returns {string | null} null for an id of another shape
 */
export function serviceDayOf(transitousId) {
  return /^(\d{8})_/.exec(String(transitousId ?? ''))?.[1] ?? null;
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

/**
 * Whether a place of the answer is the quay asked for.
 * @param {object} place
 * @param {import('./stops.js').Stop} stop
 * @param {{ lat: number, lon: number }} around where the part asked for stands
 */
function isQuay(place, stop, around) {
  const id = gtfsId(place.stopId);
  if (stop.ids.includes(id)) return true;
  // The stop_ids are numbered anew at times: an id no quay of the table has,
  // where one of this quay stands, is that one.
  return (
    !stopIdOwner(id) &&
    Number.isFinite(place.lat) &&
    Number.isFinite(place.lon) &&
    distanceMeters(place, around) <= SAME_PLACE_METERS
  );
}

/** When an entry leaves, by the timetable (POSIX seconds), NaN when it does not. */
function scheduledAt(entry) {
  return Math.floor(Date.parse(entry.place?.scheduledDeparture ?? entry.place?.departure) / 1000);
}

/**
 * One scheduled departure, or null for an entry that is none.
 * @param {object} entry of the quay
 */
function readEntry(entry) {
  const { place } = entry;
  // A terminus: the trip ends here, nobody boards it.
  if (place.pickupType === 'NOT_ALLOWED') return null;
  const scheduled = scheduledAt(entry);
  if (!Number.isFinite(scheduled)) return null;
  const route = String(entry.routeShortName || entry.displayName || entry.routeLongName || '')
    .trim()
    .slice(0, 40);
  return {
    tripId: gtfsId(entry.tripId),
    serviceDay: serviceDayOf(entry.tripId),
    stopId: gtfsId(place.stopId),
    route,
    headsign: tidyHeadsign(entry.headsign, route),
    scheduled,
    cancelled: entry.cancelled === true || entry.tripCancelled === true || place.cancelled === true,
  };
}

/**
 * @typedef {{ tripId: string, serviceDay: string | null, stopId: string, route: string,
 *   headsign: string, scheduled: number, cancelled: boolean }} ScheduledDeparture
 *
 * What one stop_id (or the place of a lost one) of a quay last answered. `at`
 * (last good read) and `attempt` are on the monotonic clock; `until` is the
 * POSIX time up to which the answer is complete, Infinity when it holds
 * everything there is; `empty` counts the answers in a row without this quay.
 * @typedef {{ at: number, attempt: number, departures: ScheduledDeparture[] | null,
 *   until: number, empty: number, gone: boolean, error: Error | null }} Part
 *
 * @typedef {{ departures: ScheduledDeparture[], until: number, incomplete: boolean }} Schedule
 */

/**
 * The key of a part looked up by its place, among those of the stop_ids: the
 * lost stop_ids of one position share it.
 */
const placeKey = ({ lat, lon }) => `${lat},${lon}`;

/** Whether something of the quay stands where a lost stop_id did. */
const isFound = (place) => Boolean(place?.departures) && place.empty === 0;

/**
 * The timetables read, per stop code.
 * @type {Map<string, { asked: number, parts: Map<string, Part>,
 *   pending: Promise<void> | null }>}
 */
const schedules = new Map();

/** Forget every timetable (tests). */
export function clearTransitousCache() {
  schedules.clear();
}

const newPart = () => ({
  at: -Infinity,
  attempt: -Infinity,
  departures: null,
  until: Infinity,
  empty: 0,
  gone: false,
  error: null,
});

/** One passage of one run: the same trip_id runs again on other days. */
export const passageKey = ({ tripId, serviceDay, scheduled }) =>
  `${tripId}|${serviceDay ?? ''}|${scheduled}`;

/** Whether a part still says something of what comes next. */
function usable(part, nowSeconds, mono) {
  if (!part.departures) return false;
  const age = mono - part.at;
  if (age < 0 || age >= SCHEDULE_MAX_MS) return false;
  // Run out: unknown, not "no departure".
  return part.until >= nowSeconds;
}

/**
 * The departures of the last timetable whose time has just passed and which
 * the new one, starting now, may lack: a late vehicle is still to come.
 */
function lateOnes(before, read, nowSeconds) {
  const known = new Set(read.map(passageKey));
  return (before ?? []).filter(
    (departure) =>
      departure.scheduled < nowSeconds &&
      departure.scheduled >= nowSeconds - LATE_SECONDS &&
      !known.has(passageKey(departure)),
  );
}

function isDue(part, nowSeconds, mono) {
  if (mono < part.attempt) return true;
  const sinceAttempt = mono - part.attempt;
  if (sinceAttempt < SCHEDULE_RETRY_MS) return false;
  if (part.error || !part.departures) return true;
  if (sinceAttempt >= (part.empty >= 2 ? SCHEDULE_IDLE_MS : SCHEDULE_REFRESH_MS)) return true;
  // A lost stop_id has no more to say, however soon its last answer ends.
  return !part.gone && part.until < nowSeconds + RUNNING_OUT_SECONDS;
}

/** A good answer, kept in its part. */
function store(part, departures, until, nowSeconds, mono) {
  part.departures = [...lateOnes(part.departures, departures, nowSeconds), ...departures];
  part.until = until;
  part.at = mono;
  part.attempt = mono;
  part.error = null;
}

/**
 * Ask one part of a quay: a stop_id, or the `place` where a lost one stood. The
 * other stop_ids the answer for a stop_id lists are read with it: Transitous
 * answers for every stop within the meter.
 */
async function readPart(stop, parts, key, nowSeconds, mono, place = null) {
  const part = parts.get(key);
  part.attempt = mono;
  let entries;
  try {
    entries = place
      ? await getStopTimes(`center=${place.lat},${place.lon}`, PLACE_RADIUS_METERS)
      : await getStopTimes(
          `stopId=${encodeURIComponent(NETWORK.transitousPrefix + key)}`,
          ID_RADIUS_METERS,
        );
    part.gone = false;
  } catch (err) {
    if (err.status !== 404 || place) {
      part.error = err;
      logger.warn(`Timetable of stop ${stop.code} (${key}) not read: ${err.message}`);
      return;
    }
    // 404: a stop_id of another day. What it last said stands until its place
    // answers (`readDue`).
    part.gone = true;
    part.error = null;
    part.empty += 1;
    if (!part.departures?.length) store(part, [], Infinity, nowSeconds, mono);
    return;
  }
  const around = place ?? placeOfStopId(stop, key);
  const own = entries.filter((entry) => entry?.place && isQuay(entry.place, stop, around));
  const full = entries.length >= SCHEDULE_COUNT;
  if (full && own.length === 0) {
    // Other quays took all the room: nothing is known of this one.
    part.error = new TransitousError(`Stop ${stop.code} (${key}): only other quays answered`, {
      userMessage: UNCERTAIN_MESSAGE,
    });
    logger.warn(part.error.message);
    return;
  }
  const until = full ? Math.max(...entries.map(scheduledAt).filter(Number.isFinite)) : Infinity;
  store(part, own.map(readEntry).filter(Boolean), until, nowSeconds, mono);
  part.empty = own.length === 0 ? part.empty + 1 : 0;
  if (place) return;
  for (const id of new Set(own.map((entry) => gtfsId(entry.place.stopId)))) {
    const other = parts.get(id);
    if (!other || other === part) continue;
    store(other, [], until, nowSeconds, mono);
    other.empty = 0;
    other.gone = false;
  }
}

/** Ask the parts of a quay that are due, one after the other. */
async function readDue(stop, parts, nowSeconds, mono) {
  // All of them first: the answer of one may fill in the next ones.
  for (const id of stop.ids) if (!parts.has(id)) parts.set(id, newPart());
  for (const id of stop.ids) {
    if (isDue(parts.get(id), nowSeconds, mono)) await readPart(stop, parts, id, nowSeconds, mono);
  }
  // The stop_ids numbered anew since the table was made: whatever stands where
  // each of them did. One request a position, 8 at most as for the stop_ids.
  const lost = new Map();
  for (const id of stop.ids) {
    if (!parts.get(id).gone) continue;
    const place = placeOfStopId(stop, id);
    const key = placeKey(place);
    if (!lost.has(key)) lost.set(key, { place, gone: [] });
    lost.get(key).gone.push(parts.get(id));
  }
  for (const key of parts.keys()) {
    if (!lost.has(key) && !stop.ids.includes(key)) parts.delete(key);
  }
  for (const [key, { place, gone }] of lost) {
    if (!parts.has(key)) parts.set(key, newPart());
    const part = parts.get(key);
    if (!isDue(part, nowSeconds, mono)) continue;
    await readPart(stop, parts, key, nowSeconds, mono, place);
    if (part.error || !isFound(part)) continue;
    for (const old of gone) store(old, [], Infinity, nowSeconds, mono);
  }
}

/**
 * The parts of a quay as one timetable, soonest first.
 * @returns {Schedule}
 */
function merge(stop, parts, nowSeconds, mono) {
  const all = [...parts.values()];
  const good = all.filter((part) => usable(part, nowSeconds, mono));
  const failure = all.find((part) => part.error)?.error;
  if (good.length === 0) {
    throw failure ?? new TransitousError(`The timetable of stop ${stop.code} has run out`);
  }
  const passages = new Map();
  for (const departure of good.flatMap((part) => part.departures)) {
    const key = passageKey(departure);
    if (!passages.has(key)) passages.set(key, departure);
  }
  // A stop_id is gone and nothing took its place: unknown, never "no
  // departure".
  if (passages.size === 0 && all.some((part) => part.gone)) {
    throw (
      failure ??
      new TransitousError(`Stop ${stop.code} is not in the timetable of Transitous`, {
        userMessage: UNCERTAIN_MESSAGE,
      })
    );
  }
  // Lost, and nothing of the quay where it stood: its departures, if it still
  // has some under another number, are not in the list.
  const missing = stop.ids.some(
    (id) => parts.get(id).gone && !isFound(parts.get(placeKey(placeOfStopId(stop, id)))),
  );
  return {
    departures: [...passages.values()].sort((a, b) => a.scheduled - b.scheduled),
    until: Math.min(...good.map((part) => part.until)),
    incomplete: missing || good.length < all.length,
  };
}

/**
 * The scheduled departures of a stop, soonest first, read again when due. A
 * failed read leaves the last timetable in place while it still says what
 * comes next.
 *
 * @param {string} code the quay number
 * @param {{ mono?: number, now?: number }} [options] `mono` ages the cache
 *   (monotonic clock), `now` is the wall clock, in ms
 * @returns {Promise<Schedule>} `until`: the POSIX time up to which nothing is
 *   missing; `incomplete`: a stop_id of the quay could not be read, or is lost
 */
export async function scheduleOf(code, { mono = performance.now(), now = Date.now() } = {}) {
  const stop = stopByCode(code);
  if (!stop) throw new TransitousError(`Stop ${code} is not in the stop table`);
  const nowSeconds = Math.floor(now / 1000);
  let entry = schedules.get(stop.code);
  if (!entry) {
    // The stops nobody asks about any more (a search, a deleted device).
    for (const [other, { asked }] of schedules) {
      if (mono - asked >= SCHEDULE_MAX_MS) schedules.delete(other);
    }
    entry = { asked: mono, parts: new Map(), pending: null };
    schedules.set(stop.code, entry);
  }
  entry.asked = mono;
  entry.pending ??= readDue(stop, entry.parts, nowSeconds, mono).finally(() => {
    entry.pending = null;
  });
  await entry.pending;
  return merge(stop, entry.parts, nowSeconds, mono);
}

/** The trips of every timetable held: what the decoder of the feed keeps. */
export function scheduledTripIds() {
  const ids = new Set();
  for (const { parts } of schedules.values()) {
    for (const { departures } of parts.values()) {
      for (const { tripId } of departures ?? []) ids.add(tripId);
    }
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
    ({ departures } = await scheduleOf(code, options));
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
