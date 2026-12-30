// -----------------------------------------------------------------------------
// scripts/lib: stops.txt read out of a remote archive by ranges, with every
// bound of the ZIP and CSV readers. Synthetic archives only.
// -----------------------------------------------------------------------------

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { makeZip } from './helpers/zip.js';
import { restoreFetch } from './helpers/stubFetch.js';
import { clearPauses } from '../src/api/http.js';
import { BOUNDS, readQuay, readQuays } from '../scripts/lib/gtfsRemote.js';
import { centralDirectory, readCsvMember, ZipError } from '../scripts/lib/gtfsZip.js';

const HEADER =
  'stop_id,stop_code,stop_name,stop_lat,stop_lon,location_type,platform_code,stop_ifopt';
const STOPS = [
  HEADER,
  '1,x,"Utrecht, CS",52.0893,5.1101,0,C4,NL:Q:50000001',
  '2,x,Station,52.0893,5.1101,1,,NL:S:50000002',
  '3,x,Plein,52.123456789,5.2,,,NL:Q:50000003',
].join('\r\n');

const realFetch = globalThis.fetch;
afterEach(() => {
  restoreFetch();
  globalThis.fetch = realFetch;
  clearPauses();
});

/** A server answering ranges of an archive; `answer` may change an answer. */
function serve(archive, answer = (response) => response) {
  const ranges = [];
  globalThis.fetch = async (url, init) => {
    const range = new Headers(init.headers).get('range');
    ranges.push(range);
    const suffix = /^bytes=-(\d+)$/.exec(range);
    const exact = /^bytes=(\d+)-(\d+)$/.exec(range);
    const start = suffix ? Math.max(0, archive.length - Number(suffix[1])) : Number(exact[1]);
    const end = suffix ? archive.length - 1 : Number(exact[2]);
    const made = {
      body: archive.subarray(start, end + 1),
      status: 206,
      headers: { etag: '"v1"', 'content-range': `bytes ${start}-${end}/${archive.length}` },
    };
    const { body, status, headers } = answer(made, ranges.length);
    return new Response(body, { status, headers });
  };
  return ranges;
}

test('two ranges are enough: the directory, then stops.txt alone', async () => {
  // Noise that does not deflate: the archive is bigger than its tail.
  let seed = 1;
  const noise = Array.from({ length: 200_000 }, () => {
    seed = (seed * 48271) % 2147483647;
    return String.fromCharCode(33 + (seed % 90));
  }).join('');
  const archive = makeZip({ 'stops.txt': STOPS, 'stop_times.txt': noise });
  const ranges = serve(archive);
  assert.deepEqual(await readQuays(), [
    { code: '50000001', id: '1', name: 'Utrecht, CS (C4)', lat: 52.0893, lon: 5.1101 },
    { code: '50000003', id: '3', name: 'Plein', lat: 52.12346, lon: 5.2 },
  ]);
  assert.equal(ranges.length, 2);
  assert.match(ranges[0], /^bytes=-65536$/);
  const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(ranges[1]);
  assert.ok(Number(to) - Number(from) < 3000, ranges[1]);
});

test('an archive answered whole, replaced, cut, or without stops.txt is refused', async () => {
  const archive = makeZip({ 'stops.txt': STOPS });
  serve(archive, (made) => ({ ...made, status: 200 }));
  await assert.rejects(readQuays(), /HTTP 200 to a range request/);
  serve(archive, (made, count) =>
    count === 2 ? { ...made, headers: { ...made.headers, etag: '"v2"' } } : made,
  );
  await assert.rejects(readQuays(), /replaced while it was read/);
  serve(archive, (made, count) => (count === 2 ? { ...made, body: made.body.subarray(1) } : made));
  await assert.rejects(readQuays(), /range cut short/);
  serve(archive, (made, count) =>
    count === 2
      ? {
          ...made,
          headers: {
            ...made.headers,
            'content-range': `bytes 1-${made.body.length}/${archive.length}`,
          },
        }
      : made,
  );
  await assert.rejects(readQuays(), /another range/);
  serve(makeZip({ 'routes.txt': 'route_id' }));
  await assert.rejects(readQuays(), /stops\.txt missing/);
});

test('a member announced too large is not asked for', async () => {
  const archive = makeZip({ 'stops.txt': STOPS });
  const directory = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  archive.writeUInt32LE(BOUNDS.maxCompressed + 1, directory + 20);
  const ranges = serve(archive);
  await assert.rejects(readQuays(), /too large/);
  assert.equal(ranges.length, 1);
});

test('a row without a name, or placed out of the country, is no quay', () => {
  const row = {
    stop_id: '1',
    stop_name: 'Dam',
    stop_lat: '52.3',
    stop_lon: '4.9',
    location_type: '',
    platform_code: '',
    stop_ifopt: 'NL:Q:30005050',
  };
  assert.equal(readQuay(row).code, '30005050');
  for (const change of [
    { stop_name: '' },
    { stop_id: '' },
    { stop_lat: '0', stop_lon: '0' },
    { stop_lat: '55' },
    { stop_lon: '9' },
    { stop_lat: '' },
    { location_type: '1' },
    { stop_ifopt: '' },
  ])
    assert.equal(readQuay({ ...row, ...change }), null, JSON.stringify(change));
  assert.equal(readQuay({ ...row, stop_name: 'x'.repeat(500) }).name.length, 120);
});

const bounds = { maxInflatedBytes: 1_000_000, maxRows: 100 };

/** Rows of the first member of an archive. */
async function rowsOf(text, { deflate = true, columns = ['id', 'name'], ...limits } = {}) {
  const archive = makeZip({ 'a.txt': text }, { deflate });
  const member = centralDirectory(archive, archive.length).get('a.txt');
  const rows = [];
  await readCsvMember(archive, member, columns, (row) => rows.push({ ...row }), {
    ...bounds,
    ...limits,
  });
  return rows;
}

test('the CSV reader: quotes, commas in a field, byte order mark, line ends', async () => {
  const text = '﻿id,skip,name\r\n1,x,"Main, ""North"""\r\n\r\n2,y,Zuid\n3,z';
  for (const deflate of [true, false]) {
    assert.deepEqual(await rowsOf(text, { deflate }), [
      { id: '1', name: 'Main, "North"' },
      { id: '2', name: 'Zuid' },
      { id: '3', name: '' },
    ]);
  }
});

test('too many rows or bytes are refused, whatever the headers announce', async () => {
  const text = `id,name\n${'1,abc\n'.repeat(101)}`;
  await assert.rejects(rowsOf(text), /more than 100 rows/);
  for (const deflate of [true, false]) {
    await assert.rejects(rowsOf(text, { deflate, maxInflatedBytes: 50 }), /over 50 bytes/);
  }
});

test('a broken archive is refused, never read out of bounds', async () => {
  const archive = makeZip({ 'a.txt': 'id\n1\n'.repeat(50) });
  const size = archive.length;
  assert.throws(() => centralDirectory(Buffer.alloc(40), 40), /Not a ZIP/);
  assert.throws(() => centralDirectory(archive, size - 1), /size/);
  const changed = (edit) => {
    const copy = Buffer.from(archive);
    edit(copy);
    return copy;
  };
  const eocd = size - 22;
  assert.throws(
    () =>
      centralDirectory(
        changed((b) => b.writeUInt16LE(2000, eocd + 10)),
        size,
      ),
    /Too many files/,
  );
  assert.throws(
    () =>
      centralDirectory(
        changed((b) => b.writeUInt32LE(size, eocd + 16)),
        size,
      ),
    /out of bounds/,
  );
  assert.throws(
    () =>
      centralDirectory(
        changed((b) => b.writeUInt32LE(0, eocd + 16)),
        size,
      ),
    /Corrupt central directory/,
  );
  const member = centralDirectory(archive, size).get('a.txt');
  const readMember = (bytes, change = {}) =>
    readCsvMember(bytes, { ...member, ...change }, ['id'], () => {}, bounds);
  await assert.rejects(readMember(Buffer.alloc(100)), /bad local header/);
  await assert.rejects(readMember(archive, { method: 12 }), /unsupported ZIP compression/);
  await assert.rejects(readMember(archive, { compressedSize: size }), /cut short/);
  await assert.rejects(
    readMember(changed((b) => b.fill(0xff, 35, 35 + member.compressedSize))),
    ZipError,
  );
});
