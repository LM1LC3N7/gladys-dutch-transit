// -----------------------------------------------------------------------------
// The stop table of the country: every quay, by its national 8-digit number,
// with its name, its position and the GTFS stop_ids behind it
// (gtfs/stops.json). Generated from the static GTFS by `npm run update-stops`
// before a release.
//
// It answers, without any request:
//   - which stops are near this house            (stopsNear);
//   - which stops match "Amsterdam, Dam"         (searchStops);
//   - which stop_ids are behind a quay number    (stopByCode);
//   - where each of these stop_ids stands        (placeOfStopId).
//
// The stop_ids may be numbered anew after a release: src/api/transitous.js
// then looks for the lost one where it stood. The stop_ids of one quay may be
// 40 m apart: a row ends with the positions of those that are not at its own.
// -----------------------------------------------------------------------------

import { readFileSync } from 'node:fs';

// Built once: an Intl object per call holds native memory.
const byName = new Intl.Collator('nl');

const DATA_DIR = new URL('../../gtfs/', import.meta.url);

/**
 * @typedef {{ code: string, name: string, lat: number, lon: number, ids: string[],
 *   apart: Record<string, [number, number]> }} Stop `apart`: the stop_ids that
 *   do not stand at `lat`, `lon`
 */

/** Shared by the stops whose stop_ids all stand at one place: most of them. */
const NONE_APART = Object.freeze({});

/** @type {{ stops: Stop[], byCode: Map<string, Stop>, owners: Map<string, string>,
 *   generated: string } | null} */
let table = null;

/** The stop table, read on first use (not at import time). */
function loadStops() {
  if (!table) {
    const raw = JSON.parse(readFileSync(new URL('stops.json', DATA_DIR), 'utf8'));
    const stops = raw.stops.map(([code, name, lat, lon, ids, apart = NONE_APART]) => ({
      code,
      name,
      lat,
      lon,
      ids,
      apart,
    }));
    const owners = new Map();
    for (const stop of stops) for (const id of stop.ids) owners.set(id, stop.code);
    table = {
      stops,
      byCode: new Map(stops.map((stop) => [stop.code, stop])),
      owners,
      generated: raw.generated,
    };
  }
  return table;
}

/**
 * The quay number a stop_id belongs to, or null when the table has none.
 * @param {string} id
 */
export function stopIdOwner(id) {
  return loadStops().owners.get(String(id)) ?? null;
}

/**
 * Where a stop_id of a quay stands.
 * @param {Stop} stop
 * @param {string} id
 * @returns {{ lat: number, lon: number }}
 */
export function placeOfStopId(stop, id) {
  const [lat, lon] = stop.apart[id] ?? [stop.lat, stop.lon];
  return { lat, lon };
}

/** The date the shipped stop table was generated, for the logs and the docs. */
export function stopTableDate() {
  return loadStops().generated;
}

/**
 * The stop behind a quay number, or null when the table lacks it (a typo, or a
 * stop taken away). "NL:Q:30005050", the form of OpenStreetMap and of the
 * data, is read as 30005050.
 * @param {string} code
 * @returns {Stop | null}
 */
export function stopByCode(code) {
  const value = String(code ?? '')
    .trim()
    .replace(/^NL:Q:/i, '');
  return loadStops().byCode.get(value) ?? null;
}

/**
 * A route as a filter compares it: upper case, without the leading zeros
 * some operators publish ("099" is the 99).
 * @param {string} route
 */
export function normalizeRoute(route) {
  return String(route ?? '')
    .trim()
    .replace(/^0+(?=.)/, '')
    .toUpperCase();
}

/**
 * Distance in meters between two points (haversine): enough precision to sort
 * the stops of a neighborhood.
 */
export function distanceMeters(a, b) {
  const toRad = (degrees) => (degrees * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return Math.round(6_371_000 * 2 * Math.asin(Math.sqrt(h)));
}

/**
 * The stops within `radiusMeters` of a point, closest first.
 * @param {{ lat: number, lon: number }} point
 * @param {number} radiusMeters
 * @returns {(Stop & { distance: number })[]}
 */
export function stopsNear(point, radiusMeters) {
  // A cheap box first: a degree of latitude is 111 km everywhere.
  const dLat = radiusMeters / 111_320;
  const dLon = radiusMeters / (111_320 * Math.cos((point.lat * Math.PI) / 180));
  return loadStops()
    .stops.filter(
      (stop) => Math.abs(stop.lat - point.lat) <= dLat && Math.abs(stop.lon - point.lon) <= dLon,
    )
    .map((stop) => ({ ...stop, distance: distanceMeters(point, stop) }))
    .filter((stop) => stop.distance <= radiusMeters)
    .sort((a, b) => a.distance - b.distance);
}

/**
 * Lower case, without accents nor punctuation: "Café Zuid" matches
 * "cafe zuid", "'s-Hertogenbosch" matches "s hertogenbosch".
 */
export function fold(text) {
  return String(text)
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/[^\p{Letter}\p{Number}]+/gu, ' ')
    .toLowerCase()
    .trim();
}

/**
 * The stops whose name holds every word of the query, or whose code is the
 * query: "amsterdam dam", "30005050", "dam amsterdam".
 * @param {string} query
 * @param {{ limit?: number }} [options]
 * @returns {Stop[]}
 */
export function searchStops(query, { limit = 8 } = {}) {
  const words = fold(query).split(' ').filter(Boolean);
  if (words.length === 0) return [];
  const exact = stopByCode(query);
  const folded = words.join(' ');
  // The best answers first: the stop named exactly so, whatever its platform
  // ("Amsterdam, Dam (A)"), then the names that start with the query, then
  // the others.
  const rank = (stop) => {
    const name = fold(stop.name.replace(/ \([^()]*\)$/, ''));
    if (name === folded) return 0;
    return name.startsWith(folded) ? 1 : 2;
  };
  const matches = loadStops()
    .stops.filter((stop) => {
      if (stop === exact) return false;
      const name = ` ${fold(stop.name)} `;
      return words.every((word) => name.includes(` ${word}`));
    })
    .map((stop) => ({ stop, rank: rank(stop) }))
    .sort((a, b) => a.rank - b.rank || byName.compare(a.stop.name, b.stop.name))
    .map(({ stop }) => stop);
  return [...(exact ? [exact] : []), ...matches].slice(0, limit);
}
