// -----------------------------------------------------------------------------
// How fresh is the national real-time feed over a night? (not part of the
// image, not run by the CI). One conditional request per interval, one CSV line
// each on the standard output: time, HTTP status, size, date of the feed, its
// age and its number of trips. It ends by itself.
//
// The source allows one read a minute: the interval is never shorter, and an
// integration running behind the same address shares that limit (stop it
// first). A paused source is waited for, as the integration does.
//
// Run: npm run freshness -- --minutes 5 --hours 8 > freshness.csv
// -----------------------------------------------------------------------------

import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { readBodyChunks, request, SourcePausedError } from '../src/api/http.js';
import { decodeTripUpdates } from '../src/api/gtfsRealtime.js';
import { NETWORK } from '../src/network.js';

const MAX_FEED_BYTES = 32 * 1024 * 1024;
const MAX_HOURS = 24;

const { values } = parseArgs({
  options: {
    minutes: { type: 'string', default: '5' },
    hours: { type: 'string', default: '8' },
  },
});
const minutes = Number(values.minutes);
const hours = Number(values.hours);
if (!(minutes > 0) || !(hours > 0)) {
  console.error('Usage: npm run freshness -- [--minutes 5] [--hours 8]');
  process.exit(2);
}
const intervalMs = Math.max(NETWORK.realtime.minIntervalMs, minutes * 60_000);
const durationMs = Math.min(hours, MAX_HOURS) * 3_600_000;

const stop = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop.abort());

/** The version of the last good read: sent back so an unchanged feed is a 304. */
let known = null;

async function measure() {
  const response = await request(NETWORK.realtime.tripUpdatesUrl, {
    timeoutMs: 60_000,
    pauseGone: true,
    headers: {
      'Accept-Encoding': 'gzip',
      ...(known?.etag ? { 'If-None-Match': known.etag } : {}),
    },
  });
  if (response.status === 304 && known) {
    return [304, 0, known.timestamp, known.entities];
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return [response.status];
  }
  const chunks = await readBodyChunks(response, MAX_FEED_BYTES);
  const bytes = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const { timestamp, entities } = decodeTripUpdates(chunks, new Set());
  known = { etag: response.headers.get('etag'), timestamp, entities };
  return [response.status, bytes, timestamp, entities];
}

console.log('utc,status,raw_bytes,feed_utc,age_s,trips');
const endAt = performance.now() + durationMs;
while (!stop.signal.aborted) {
  const startedAt = performance.now();
  let line;
  try {
    const [status, bytes = '', timestamp, entities = ''] = await measure();
    const now = Date.now() / 1000;
    line = [
      status,
      bytes,
      timestamp ? new Date(timestamp * 1000).toISOString() : '',
      timestamp ? Math.round(now - timestamp) : '',
      entities,
    ];
  } catch (err) {
    line = [err instanceof SourcePausedError ? 'paused' : 'failed', '', '', '', ''];
    console.error(err.message);
  }
  console.log([new Date().toISOString(), ...line].join(','));
  const next = startedAt + intervalMs;
  if (next > endAt) break;
  await sleep(Math.max(0, next - performance.now()), null, { signal: stop.signal }).catch(() => {});
}
