// -----------------------------------------------------------------------------
// The members of a remote GTFS archive, read without any dependency and
// without the archive: the central directory from the last bytes of the file,
// then one member from its own bytes (gtfsRemote.js asks for them).
//
// Used by `npm run update-stops`. The bytes come from the network: every offset
// is checked and every inflated file is bounded, so a broken or hostile
// archive is refused, never read out of bounds. A member is never inflated
// whole: it is inflated as a stream, only the columns asked for are kept, and
// it stops at its own bounds (inflated bytes, rows).
// -----------------------------------------------------------------------------

import { createInflateRaw } from 'node:zlib';
import { StringDecoder } from 'node:string_decoder';

/** The central directory of a GTFS archive lists a few dozen files. */
const MAX_ENTRIES = 1024;

/** The fixed part of a local file header, before the name and the extra field. */
const LOCAL_HEADER_BYTES = 30;

/**
 * Room asked for behind a member's compressed size for its local header: 30
 * bytes, the name, and an extra field whose length only the header itself
 * says (28 bytes at most with the usual tools).
 */
export const LOCAL_HEADER_ROOM = 1024;

export class ZipError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ZipError';
  }
}

/**
 * The members listed by the central directory of an archive, from its last
 * bytes.
 * @param {Buffer} tail the last bytes of the archive
 * @param {number} archiveSize the size of the whole archive
 * @returns {Map<string, { name: string, method: number, compressedSize: number,
 *   localOffset: number }>}
 */
export function centralDirectory(tail, archiveSize) {
  const tailStart = archiveSize - tail.length;
  if (!Number.isSafeInteger(archiveSize) || tailStart < 0) {
    throw new ZipError('Corrupt ZIP archive (size)');
  }
  // The End Of Central Directory record closes the archive; a comment (up to
  // 64 KB) may follow it, hence the backward scan.
  let eocd = -1;
  for (let pos = tail.length - 22; pos >= 0; pos -= 1) {
    if (tail.readUInt32LE(pos) === 0x06054b50) {
      eocd = pos;
      break;
    }
  }
  if (eocd === -1) throw new ZipError('Not a ZIP archive (no end of central directory)');
  const count = tail.readUInt16LE(eocd + 10);
  if (count > MAX_ENTRIES) throw new ZipError(`Too many files in the archive (${count})`);
  let pos = tail.readUInt32LE(eocd + 16) - tailStart;
  const need = (length) => {
    if (pos < 0 || pos + length > eocd) {
      throw new ZipError('Corrupt ZIP archive (central directory out of bounds)');
    }
  };
  const members = new Map();
  for (let index = 0; index < count; index += 1) {
    need(46);
    if (tail.readUInt32LE(pos) !== 0x02014b50) throw new ZipError('Corrupt central directory');
    const nameLength = tail.readUInt16LE(pos + 28);
    need(46 + nameLength);
    const name = tail.toString('utf8', pos + 46, pos + 46 + nameLength);
    const member = {
      name,
      method: tail.readUInt16LE(pos + 10),
      compressedSize: tail.readUInt32LE(pos + 20),
      localOffset: tail.readUInt32LE(pos + 42),
    };
    // Only the members read are checked: a stop_times.txt past 4 GB (ZIP64)
    // must not refuse the routes.
    members.set(name, member);
    pos += 46 + nameLength + tail.readUInt16LE(pos + 30) + tail.readUInt16LE(pos + 32);
  }
  return members;
}

/**
 * The compressed data of a member, out of the bytes read from its local
 * header on.
 * @param {Buffer} bytes
 * @param {{ name: string, method: number, compressedSize: number }} member
 */
function memberData(bytes, { name, method, compressedSize }) {
  if (bytes.length < LOCAL_HEADER_BYTES || bytes.readUInt32LE(0) !== 0x04034b50) {
    throw new ZipError(`${name}: bad local header`);
  }
  if (method !== 0 && method !== 8) {
    throw new ZipError(`${name}: unsupported ZIP compression method ${method}`);
  }
  const start = LOCAL_HEADER_BYTES + bytes.readUInt16LE(26) + bytes.readUInt16LE(28);
  if (start + compressedSize > bytes.length) throw new ZipError(`${name}: cut short`);
  return bytes.subarray(start, start + compressedSize);
}

/** A kept field longer than this is cut: no GTFS id is near it. */
const MAX_KEPT_FIELD = 256;

/**
 * A CSV parser fed by chunks of text, keeping only some columns: the memory
 * it holds is the row being read (its kept fields, each cut at
 * MAX_KEPT_FIELD characters), never the file. It handles quoted
 * fields, doubled quotes and a UTF-8 byte order mark.
 */
class CsvColumns {
  /**
   * @param {string[]} columns the columns kept
   * @param {(row: Record<string, string>) => void} onRow
   * @param {{ name: string, maxRows: number }} bounds
   */
  constructor(columns, onRow, { name, maxRows }) {
    this.columns = columns;
    this.onRow = onRow;
    this.name = name;
    this.maxRows = maxRows;
    this.rows = 0;
    /** @type {Map<number, string> | null} column index → name, once the header is read */
    this.kept = null;
    this.header = [];
    this.headerField = '';
    this.values = new Map();
    this.field = '';
    this.column = 0;
    this.quoted = false;
    this.quotePending = false;
    this.crPending = false;
    this.started = false;
    this.nonEmpty = false;
  }

  /** @param {string} text */
  push(text) {
    let start = 0;
    if (!this.started && text.length > 0) {
      this.started = true;
      if (text.charCodeAt(0) === 0xfeff) start = 1;
    }
    for (let i = start; i < text.length; i += 1) {
      const char = text[i];
      if (this.crPending) {
        this.crPending = false;
        if (char === '\n') continue;
      }
      if (this.quotePending) {
        // A quote inside a quoted field: doubled, or the end of the quoting.
        this.quotePending = false;
        if (char === '"') {
          this.append('"');
          continue;
        }
        this.quoted = false;
      }
      if (this.quoted) {
        if (char === '"') this.quotePending = true;
        else this.append(char);
      } else if (char === '"') {
        this.quoted = true;
      } else if (char === ',') {
        this.endField();
      } else if (char === '\n' || char === '\r') {
        if (char === '\r') this.crPending = true;
        this.endRow();
      } else {
        this.append(char);
      }
    }
  }

  /** The end of the text. */
  end() {
    if (this.quotePending) this.quoted = false;
    this.endRow();
  }

  append(char) {
    this.nonEmpty = true;
    if (this.kept === null) {
      if (this.headerField.length < MAX_KEPT_FIELD) this.headerField += char;
    } else if (this.kept.has(this.column) && this.field.length < MAX_KEPT_FIELD) {
      this.field += char;
    }
  }

  endField() {
    if (this.kept === null) {
      this.header.push(this.headerField.trim());
      this.headerField = '';
    } else if (this.kept.has(this.column)) {
      this.values.set(this.column, this.field.trim());
    }
    this.field = '';
    this.column += 1;
  }

  endRow() {
    this.endField();
    const nonEmpty = this.nonEmpty;
    this.nonEmpty = false;
    this.column = 0;
    if (this.kept === null) {
      const header = this.header;
      this.header = [];
      if (!nonEmpty) return;
      this.kept = new Map();
      header.forEach((key, index) => {
        if (this.columns.includes(key)) this.kept.set(index, key);
      });
      return;
    }
    const values = this.values;
    this.values = new Map();
    if (!nonEmpty) return;
    this.rows += 1;
    if (this.rows > this.maxRows) {
      throw new ZipError(`${this.name}: more than ${this.maxRows} rows`);
    }
    const row = Object.create(null);
    for (const [index, key] of this.kept) row[key] = values.get(index) ?? '';
    this.onRow(row);
  }
}

/**
 * Read some columns of a CSV member, row by row, without ever holding the
 * file inflated: it is inflated as a stream and refused (ZipError) past
 * `maxInflatedBytes` or `maxRows`, after a few chunks of memory at most.
 *
 * @param {Buffer} bytes the bytes of the archive from the member's local header
 * @param {{ name: string, method: number, compressedSize: number }} member
 * @param {string[]} columns
 * @param {(row: Record<string, string>) => void} onRow
 * @param {{ maxInflatedBytes: number, maxRows: number }} bounds
 * @returns {Promise<void>}
 */
export async function readCsvMember(bytes, member, columns, onRow, { maxInflatedBytes, maxRows }) {
  const { name, method } = member;
  const data = memberData(bytes, member);
  const parser = new CsvColumns(columns, onRow, { name, maxRows });
  const decoder = new StringDecoder('utf8');
  const tooLarge = () => new ZipError(`${name}: over ${maxInflatedBytes} bytes once inflated`);
  if (method === 0) {
    if (data.length > maxInflatedBytes) throw tooLarge();
    parser.push(decoder.write(data));
    parser.push(decoder.end());
    parser.end();
    return;
  }
  await new Promise((resolve, reject) => {
    const inflate = createInflateRaw({ chunkSize: 64 * 1024 });
    let size = 0;
    let done = false;
    const fail = (err) => {
      if (done) return;
      done = true;
      inflate.destroy();
      reject(err instanceof ZipError ? err : new ZipError(`${name}: ${err.code ?? err.message}`));
    };
    inflate.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      // Stopped at the first chunk past the bound: nothing more is inflated.
      if (size > maxInflatedBytes) return fail(tooLarge());
      try {
        parser.push(decoder.write(chunk));
      } catch (err) {
        fail(err);
      }
    });
    inflate.on('error', fail);
    inflate.on('end', () => {
      if (done) return;
      try {
        parser.push(decoder.end());
        parser.end();
        done = true;
        resolve();
      } catch (err) {
        fail(err);
      }
    });
    inflate.end(data);
  });
}
