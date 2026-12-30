// -----------------------------------------------------------------------------
// Regenerate gtfs/stops.json from the national static GTFS
// (`npm run update-stops`, before a release).
//
// The table shipped with the image makes the stop search and the "near my
// home" suggestions instant and free of any request.
//
// The archive (220 MB) is never downloaded: only the ranges of its directory
// and of stops.txt are read (scripts/lib/gtfsRemote.js), 1.7 MB. Run it once:
// the archive changes once a day.
// -----------------------------------------------------------------------------

import { mkdirSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { readQuays } from './lib/gtfsRemote.js';
import { NETWORK } from '../src/network.js';

/**
 * Group the rows of a quay: one stop, all its stop_ids. The first row names
 * and places it; the stop_ids standing elsewhere keep their own position, in a
 * last column that most stops do not have.
 * @param {{ code: string, id: string, name: string, lat: number, lon: number }[]} quays
 * @returns {[string, string, number, number, string[], Record<string, [number, number]>?][]}
 *   sorted by code
 */
export function buildStops(quays) {
  const byCode = new Map();
  for (const { code, id, name, lat, lon } of quays) {
    const row = byCode.get(code);
    if (!row) {
      byCode.set(code, [code, name, lat, lon, [id]]);
      continue;
    }
    row[4].push(id);
    if (lat !== row[2] || lon !== row[3]) (row[5] ??= {})[id] = [lat, lon];
  }
  for (const row of byCode.values()) row[4].sort();
  return [...byCode.values()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
}

/** The JSON of the stop table, one stop a line: a readable diff. */
export function stopsJson(generated, stops) {
  const { url: source, termsUrl: terms } = NETWORK.gtfs;
  const head = JSON.stringify({ generated, source, terms }).slice(0, -1);
  return `${head},"stops":[\n${stops.map((stop) => JSON.stringify(stop)).join(',\n')}\n]}\n`;
}

async function main() {
  const quays = await readQuays();
  const stops = buildStops(quays);
  if (stops.length < 10_000) throw new Error(`Only ${stops.length} stops: nothing written`);
  const generated = new Date().toISOString().slice(0, 10);
  const dir = new URL('../gtfs/', import.meta.url);
  mkdirSync(dir, { recursive: true });
  writeFileSync(new URL('stops.json', dir), stopsJson(generated, stops));
  console.log(`${stops.length} stops (${quays.length} stop ids)`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
