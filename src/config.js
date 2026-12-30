// -----------------------------------------------------------------------------
// Integration configuration.
//
// The values come from the `config_schema` declared in
// `gladys-assistant-integration.json`: Gladys renders the form, the SDK fetches
// the result (`gladys.getConfig()`) and notifies every change through
// `gladys.onConfigUpdated()`.
//
// This module owns the defaults, forces the types (a form may send strings)
// and parses the "list of things to watch" fields into the structures the
// device modules consume.
// -----------------------------------------------------------------------------

import { NETWORK } from './network.js';
import { normalizeRoute, stopByCode } from './api/stops.js';

// Defaults: they MUST stay consistent with the `default` values declared in the
// `config_schema` of the manifest (test/manifest.test.js enforces it).
export const DEFAULT_CONFIG = {
  // --- What to watch --------------------------------------------------------
  // How many of the stops closest to the house are proposed in the Discovery
  // screen (src/devices/suggestions.js). 0 turns the suggestion off.
  nearby_stops: 3,
  stops: '',

  // --- Refresh interval, in seconds -----------------------------------------
  // How often the national feed is read, once for every watched stop. Its
  // times are absolute: the countdowns move every minute between two reads
  // (src/devices/stop.js). Two minutes is right for a file of up to 2 MB
  // served for free; the source asks for one read a minute at most.
  departures_poll_frequency: 120,

  // --- Misc -----------------------------------------------------------------
  max_departures: 3,
  language: NETWORK.defaultLanguage,
};

// One read a minute at most is the rule of the source; above one hour a
// "real-time" sensor stops being real-time.
export const MIN_POLL_FREQUENCY = NETWORK.realtime.minIntervalMs / 1000;
const MAX_POLL_FREQUENCY = 3600;

/** Languages the text features can be published in. */
export const LANGUAGES = ['fr', 'en'];

// The intervals Gladys itself knows how to schedule (`DEVICE_POLL_FREQUENCIES`
// in the core), in MILLISECONDS. Publishing a `poll_frequency` outside this
// list makes the core reject the WHOLE `POST /discovered_device` batch with a
// 400, which leaves the Discovery screen empty.
export const GLADYS_POLL_FREQUENCIES_MS = [1000, 2000, 10000, 15000, 30000, 60000];

/**
 * The interval Gladys is asked to poll a device at, for a configured refresh
 * interval expressed in seconds: the fastest tick that stays under it (60 s
 * for anything above a minute).
 *
 * @param {number} seconds configured refresh interval
 * @returns {number} a value of GLADYS_POLL_FREQUENCIES_MS
 */
export function gladysPollFrequency(seconds) {
  const wanted = Number(seconds) * 1000;
  const supported = GLADYS_POLL_FREQUENCIES_MS.filter((frequency) => frequency <= wanted);
  return supported.length > 0 ? Math.max(...supported) : Math.min(...GLADYS_POLL_FREQUENCIES_MS);
}

/**
 * Clamp a refresh interval to the accepted range, falling back to the default
 * when the form sent something unusable (empty string, NaN...).
 * @param {unknown} value raw value from the config form
 * @param {number} fallback default declared in the manifest
 * @returns {number} a refresh interval in seconds
 */
export function normalizePollFrequency(value, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.min(MAX_POLL_FREQUENCY, Math.max(MIN_POLL_FREQUENCY, Math.round(parsed)));
}

/** The most suggestions: beyond that, the Discovery screen is a list to read. */
export const MAX_NEARBY = 8;

/**
 * A count of suggestions, bounded to 0..MAX_NEARBY.
 * @param {unknown} value
 * @param {number} fallback
 */
function normalizeCount(value, fallback) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const parsed = Math.round(Number(value));
  return Number.isFinite(parsed) ? Math.min(MAX_NEARBY, Math.max(0, parsed)) : fallback;
}

/**
 * Split a user-provided list. Accepts commas, semicolons and newlines so the
 * user can paste a column from a spreadsheet as easily as a one-liner.
 * @param {unknown} raw
 * @returns {string[]} trimmed, non-empty entries
 */
function splitList(raw) {
  if (typeof raw !== 'string') {
    return [];
  }
  return raw
    .split(/[,;\n]/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/**
 * Parse a watched stop.
 *
 * Syntax: `<stop code>[@<route>[|<route>...]][:<custom name>]`
 *   - `30005050`                    every route calling at quay 30005050
 *   - `30005050@24`                 only route 24
 *   - `30005050@24|4`               routes 24 and 4
 *   - `30005050@24:Tram to work`    only route 24, displayed as "Tram to work"
 *
 * The stop code is the national number of the quay. Its full form, as open
 * data writes it (`NL:Q:30005050`), is accepted too.
 *
 * @param {string} entry one raw entry of the `stops` field
 * @returns {{ id: string, routes: string[], name: string | null } | null}
 */
export function parseStopEntry(entry) {
  const text = entry.trim().replace(/^NL:Q:/i, '');
  // The custom name is free text and may itself contain '@': cut on ':' first.
  const separatorIndex = text.indexOf(':');
  const target = separatorIndex === -1 ? text : text.slice(0, separatorIndex);
  const name = separatorIndex === -1 ? null : text.slice(separatorIndex + 1).trim() || null;

  const [rawId, rawRoutes] = target.split('@');
  // The device id is the code of the table: one stop, one device. A code the
  // table does not know is kept as typed, and reported unknown.
  const typed = rawId.trim();
  const id = stopByCode(typed)?.code ?? typed;
  if (id.length === 0) {
    return null;
  }

  const routes = (rawRoutes ?? '')
    .split('|')
    .map(normalizeRoute)
    .filter((route) => route.length > 0);

  return { id, routes, name };
}

/**
 * Keep the first entry of each identity: the same stop listed twice with the
 * same filter would be two blueprints publishing to one device.
 * @template T
 * @param {T[]} entries
 * @param {(entry: T) => string} identity
 * @returns {T[]}
 */
function uniqueBy(entries, identity) {
  const seen = new Set();
  return entries.filter((entry) => {
    const key = identity(entry);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

/** The identity of a watched stop: its id and its route filter. */
export function stopPlatformId(stop) {
  return stop.routes.length > 0 ? `${stop.id}@${stop.routes.join('|')}` : stop.id;
}

/**
 * Merge the user config with the defaults and pre-parse the watch lists, so
 * the rest of the code never deals with `undefined` nor with raw strings.
 * @param {Record<string, unknown> | null} [stored] config returned by the SDK
 */
export function normalizeConfig(stored) {
  const raw = stored ?? {};
  const config = {
    ...DEFAULT_CONFIG,
    ...raw,
    nearby_stops: normalizeCount(raw.nearby_stops, DEFAULT_CONFIG.nearby_stops),
    departures_poll_frequency: normalizePollFrequency(
      raw.departures_poll_frequency,
      DEFAULT_CONFIG.departures_poll_frequency,
    ),
    max_departures: Math.min(
      5,
      Math.max(1, Math.round(Number(raw.max_departures ?? DEFAULT_CONFIG.max_departures)) || 1),
    ),
    language: LANGUAGES.includes(raw.language) ? raw.language : DEFAULT_CONFIG.language,
  };

  // Pre-parsed watch lists, consumed by src/devices/index.js.
  config.watched = {
    stops: uniqueBy(splitList(config.stops).map(parseStopEntry).filter(Boolean), stopPlatformId),
  };

  return config;
}
