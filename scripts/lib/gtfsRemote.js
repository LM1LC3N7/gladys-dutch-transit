// -----------------------------------------------------------------------------
// The stops.txt of the national GTFS archive, read with HTTP Range requests
// for `npm run update-stops`: two requests, 1.7 MB, out of a 220 MB file that
// is never downloaded.
//
//   1. the last 64 KB: the central directory, which says where the member is;
//   2. the bytes of stops.txt.
//
// The archive is replaced once a day: both ranges must come from the version
// the directory describes, so their ETag is compared and a mix is
// refused (`If-Range` would answer the whole 220 MB instead).
//
// A server that ignores the range (HTTP 200) would send the whole archive: its
// body is cancelled unread.
// -----------------------------------------------------------------------------

import { readBody, request } from '../../src/api/http.js';
import { centralDirectory, LOCAL_HEADER_ROOM, readCsvMember, ZipError } from './gtfsZip.js';
import { NETWORK, quayOf, stopNameOf } from '../../src/network.js';

const TAIL_BYTES = 64 * 1024;
/** The members are read on a possibly slow line: a minute, not ten seconds. */
const TIMEOUT_MS = 60_000;

/**
 * The bounds of stops.txt: compressed and inflated bytes, rows. In 2026-12:
 * 1.6 MB / 5.8 MB / 70,915 stops.
 */
export const BOUNDS = {
  maxCompressed: 8 * 1024 * 1024,
  maxInflatedBytes: 32 * 1024 * 1024,
  maxRows: 300_000,
};

/** The longest name kept from the archive. */
const MAX_NAME = 120;

/**
 * GET a range of the archive.
 * @param {string} range "bytes=…"
 * @param {number} maxBytes
 * @param {string | null} [etag] the version expected
 * @returns {Promise<{ bytes: Buffer, etag: string | null, size: number, start: number }>}
 */
async function getRange(range, maxBytes, etag = null) {
  const response = await request(NETWORK.gtfs.url, {
    timeoutMs: TIMEOUT_MS,
    // Bytes of a file, not of a compressed copy of it.
    headers: { Range: range, 'Accept-Encoding': 'identity' },
  });
  const found = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
  if (response.status !== 206 || !found) {
    await response.body?.cancel().catch(() => {});
    throw new ZipError(`the archive answered HTTP ${response.status} to a range request`);
  }
  const version = response.headers.get('etag');
  if (etag && version !== etag) {
    await response.body?.cancel().catch(() => {});
    throw new ZipError('the archive was replaced while it was read');
  }
  const bytes = await readBody(response, maxBytes);
  const [start, end, size] = found.slice(1).map(Number);
  if (bytes.length !== end - start + 1) throw new ZipError('range cut short');
  return { bytes, etag: version, size, start };
}

/**
 * Read the quays of the archive.
 * @returns {Promise<{ code: string, id: string, name: string, lat: number, lon: number }[]>}
 */
export async function readQuays() {
  const tail = await getRange(`bytes=-${TAIL_BYTES}`, TAIL_BYTES);
  const member = centralDirectory(tail.bytes, tail.size).get('stops.txt');
  if (!member) throw new ZipError('stops.txt missing from the archive');
  const { maxCompressed, ...bounds } = BOUNDS;
  if (member.compressedSize > maxCompressed) throw new ZipError('stops.txt: too large');
  const last = Math.min(
    tail.size - 1,
    member.localOffset + member.compressedSize + LOCAL_HEADER_ROOM - 1,
  );
  const { bytes, start } = await getRange(
    `bytes=${member.localOffset}-${last}`,
    maxCompressed + LOCAL_HEADER_ROOM,
    tail.etag,
  );
  if (start !== member.localOffset) throw new ZipError('stops.txt: another range answered');
  const columns = [
    'stop_id',
    'stop_name',
    'stop_lat',
    'stop_lon',
    'location_type',
    'platform_code',
    'stop_ifopt',
  ];
  const quays = [];
  await readCsvMember(
    bytes,
    member,
    columns,
    (row) => {
      const quay = readQuay(row);
      if (quay) quays.push(quay);
    },
    bounds,
  );
  return quays;
}

/**
 * A quay of the country out of a row of stops.txt, or null: a station, a
 * train platform, a row without a name or placed outside the Netherlands (a
 * position left at 0,0).
 * @param {Record<string, string>} row
 */
export function readQuay(row) {
  const code = quayOf(row);
  if (!code || !row.stop_id || (row.location_type !== '' && row.location_type !== '0')) return null;
  const name = stopNameOf(row).slice(0, MAX_NAME);
  const lat = Number(row.stop_lat);
  const lon = Number(row.stop_lon);
  if (!name || !(lat > 50 && lat < 54) || !(lon > 3 && lon < 8)) return null;
  // Five decimals: one metre.
  const round = (value) => Math.round(value * 1e5) / 1e5;
  return { code, id: row.stop_id, name, lat: round(lat), lon: round(lon) };
}
