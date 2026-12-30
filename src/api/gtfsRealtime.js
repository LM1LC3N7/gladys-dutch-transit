// -----------------------------------------------------------------------------
// Minimal GTFS-Realtime decoder: the TripUpdates of a handful of trips.
//
// The predictions of a whole country come as one Protocol Buffers message:
// 1.3 MB at night, several megabytes in the day. The usual way to read it
// (`gtfs-realtime-bindings`, built on protobufjs) materializes the WHOLE feed
// as JavaScript objects — a hundred thousand stop time updates and more — to
// then keep the three departures of the stop the user watches. In a container
// capped at 256 MB, that is the one allocation worth avoiding.
//
// So this module walks the wire format itself, and only builds objects for the
// trips of the watched timetables. Everything else is skipped by length,
// without being decoded. The body is walked in the
// chunks the network delivered: it is never joined into one buffer (which
// would hold the feed twice in memory), only an entity cut between two chunks
// is copied. It also keeps the integration free of any runtime dependency
// besides the Gladys SDK.
//
// Only the fields the integration reads are known here (field numbers from the
// official gtfs-realtime.proto, which is stable: fields are only ever added):
//
//   FeedMessage    header = 1, entity = 2
//   FeedHeader     timestamp = 3
//   FeedEntity     id = 1, is_deleted = 2, trip_update = 3
//   TripUpdate     trip = 1, stop_time_update = 2
//   TripDescriptor trip_id = 1, start_time = 2, start_date = 3,
//                  schedule_relationship = 4
//   StopTimeUpdate arrival = 2, departure = 3, stop_id = 4,
//                  schedule_relationship = 5
//   StopTimeEvent  delay = 1, time = 2
//
// Unknown fields — extensions included — are skipped, as protobuf requires.
// -----------------------------------------------------------------------------

/** TripDescriptor.ScheduleRelationship values the integration acts upon. */
export const TRIP_SCHEDULE_RELATIONSHIP = { SCHEDULED: 0, ADDED: 1, UNSCHEDULED: 2, CANCELED: 3 };

/** StopTimeUpdate.ScheduleRelationship values the integration acts upon. */
export const STOP_SCHEDULE_RELATIONSHIP = { SCHEDULED: 0, SKIPPED: 1, NO_DATA: 2 };

const WIRE = { VARINT: 0, FIXED64: 1, LENGTH_DELIMITED: 2, FIXED32: 5 };

/** Thrown when the payload is not a well-formed protobuf message. */
export class GtfsRealtimeDecodeError extends Error {
  constructor(message) {
    super(`Malformed GTFS-Realtime feed: ${message}`);
    this.name = 'GtfsRealtimeDecodeError';
  }
}

/**
 * A cursor over one protobuf message (a slice of the feed buffer). Reading a
 * nested message only creates a new cursor over the same buffer: no copy.
 */
class Reader {
  /**
   * @param {Uint8Array} buffer
   * @param {number} start
   * @param {number} end
   */
  constructor(buffer, start = 0, end = buffer.length) {
    this.buffer = buffer;
    this.pos = start;
    this.end = end;
  }

  done() {
    return this.pos >= this.end;
  }

  /**
   * A varint, as a Number. The values of this feed (POSIX times, sequences,
   * enums, small delays) all fit in 2^53; a negative int32 (a vehicle running
   * early) is encoded on ten bytes as a 64-bit two's complement, and is the one
   * case that needs BigInt to come back signed — see `readSignedVarint`.
   */
  readVarint() {
    let result = 0;
    let multiplier = 1;
    for (let i = 0; i < 10; i += 1) {
      if (this.pos >= this.end) {
        throw new GtfsRealtimeDecodeError('truncated varint');
      }
      const byte = this.buffer[this.pos];
      this.pos += 1;
      result += (byte & 0x7f) * multiplier;
      if ((byte & 0x80) === 0) {
        return result;
      }
      multiplier *= 128;
    }
    throw new GtfsRealtimeDecodeError('varint longer than 10 bytes');
  }

  /** A varint read as a signed 64-bit integer (protobuf int32 / int64). */
  readSignedVarint() {
    const start = this.pos;
    const unsigned = this.readVarint();
    if (unsigned <= Number.MAX_SAFE_INTEGER) {
      return unsigned;
    }
    // Re-read the bytes exactly: the Number accumulation above has lost the
    // low bits of a value this large.
    let value = 0n;
    let shift = 0n;
    for (let pos = start; pos < this.pos; pos += 1) {
      value |= BigInt(this.buffer[pos] & 0x7f) << shift;
      shift += 7n;
    }
    return Number(BigInt.asIntN(64, value));
  }

  /** The bounds of a length-delimited field, which the cursor then skips. */
  readLengthDelimited() {
    const length = this.readVarint();
    const start = this.pos;
    const end = start + length;
    if (end > this.end) {
      throw new GtfsRealtimeDecodeError('length-delimited field past the end of its message');
    }
    this.pos = end;
    return { start, end };
  }

  readString() {
    const { start, end } = this.readLengthDelimited();
    return textDecoder.decode(this.buffer.subarray(start, end));
  }

  readMessage() {
    const { start, end } = this.readLengthDelimited();
    return new Reader(this.buffer, start, end);
  }

  /** The next field tag: `{ field, wire }`. */
  readTag() {
    const tag = this.readVarint();
    return { field: Math.floor(tag / 8), wire: tag % 8 };
  }

  /** Skip the value of a field the decoder does not read. */
  skip(wire) {
    switch (wire) {
      case WIRE.VARINT:
        this.readVarint();
        return;
      case WIRE.FIXED64:
        this.advance(8);
        return;
      case WIRE.LENGTH_DELIMITED:
        this.readLengthDelimited();
        return;
      case WIRE.FIXED32:
        this.advance(4);
        return;
      default:
        // Groups (3, 4) are long deprecated and absent from gtfs-realtime.proto.
        throw new GtfsRealtimeDecodeError(`unsupported wire type ${wire}`);
    }
  }

  advance(bytes) {
    if (this.pos + bytes > this.end) {
      throw new GtfsRealtimeDecodeError('fixed-size field past the end of its message');
    }
    this.pos += bytes;
  }
}

const textDecoder = new TextDecoder('utf-8');

/**
 * Iterate over the fields of a message, handing each tag to `onField`, which
 * reads the value itself or returns false to have it skipped.
 *
 * @param {Reader} reader
 * @param {(field: number, wire: number) => boolean | void} onField
 */
function forEachField(reader, onField) {
  while (!reader.done()) {
    const { field, wire } = reader.readTag();
    if (onField(field, wire) === false) {
      reader.skip(wire);
    }
  }
}

/** StopTimeEvent -> `{ time, delay }`, either possibly undefined. */
function readStopTimeEvent(reader) {
  const event = {};
  forEachField(reader, (field, wire) => {
    if (field === 1 && wire === WIRE.VARINT) {
      event.delay = reader.readSignedVarint();
    } else if (field === 2 && wire === WIRE.VARINT) {
      event.time = reader.readSignedVarint();
    } else {
      return false;
    }
    return true;
  });
  return event;
}

/** A whole StopTimeUpdate, of a trip the caller watches. */
function readStopTimeUpdate(reader) {
  const update = { scheduleRelationship: STOP_SCHEDULE_RELATIONSHIP.SCHEDULED };
  forEachField(reader, (field, wire) => {
    if (field === 2 && wire === WIRE.LENGTH_DELIMITED) {
      update.arrival = readStopTimeEvent(reader.readMessage());
    } else if (field === 3 && wire === WIRE.LENGTH_DELIMITED) {
      update.departure = readStopTimeEvent(reader.readMessage());
    } else if (field === 4 && wire === WIRE.LENGTH_DELIMITED) {
      update.stopId = reader.readString();
    } else if (field === 5 && wire === WIRE.VARINT) {
      update.scheduleRelationship = reader.readVarint();
    } else {
      return false;
    }
    return true;
  });
  return update;
}

/** TripDescriptor -> which run of which trip, and whether it is cancelled. */
function readTripDescriptor(reader) {
  const trip = { scheduleRelationship: TRIP_SCHEDULE_RELATIONSHIP.SCHEDULED };
  forEachField(reader, (field, wire) => {
    if (field === 1 && wire === WIRE.LENGTH_DELIMITED) {
      trip.tripId = reader.readString();
    } else if (field === 2 && wire === WIRE.LENGTH_DELIMITED) {
      trip.startTime = reader.readString();
    } else if (field === 3 && wire === WIRE.LENGTH_DELIMITED) {
      trip.startDate = reader.readString();
    } else if (field === 4 && wire === WIRE.VARINT) {
      trip.scheduleRelationship = reader.readVarint();
    } else {
      return false;
    }
    return true;
  });
  return trip;
}

/**
 * One TripUpdate, or null when its trip is not a watched one. The trip
 * descriptor may come after the stop time updates on the wire (protobuf does
 * not order fields): it is looked for first.
 */
function readTripUpdate(reader, tripIds) {
  const probe = new Reader(reader.buffer, reader.pos, reader.end);
  let trip = null;
  forEachField(probe, (field, wire) => {
    if (field !== 1 || wire !== WIRE.LENGTH_DELIMITED) return false;
    trip = readTripDescriptor(probe.readMessage());
    return true;
  });
  if (!trip || !tripIds.has(trip.tripId)) return null;
  trip.updates = [];
  forEachField(reader, (field, wire) => {
    if (field !== 2 || wire !== WIRE.LENGTH_DELIMITED) return false;
    trip.updates.push(readStopTimeUpdate(reader.readMessage()));
    return true;
  });
  return trip;
}

/** FeedEntity -> its trip update, when it carries one of a watched trip. */
function readEntity(reader, tripIds) {
  let deleted = false;
  let tripUpdate = null;
  forEachField(reader, (field, wire) => {
    if (field === 2 && wire === WIRE.VARINT) {
      deleted = reader.readVarint() === 1;
      return true;
    }
    if (field === 3 && wire === WIRE.LENGTH_DELIMITED) {
      tripUpdate = readTripUpdate(reader.readMessage(), tripIds);
      return true;
    }
    return false;
  });
  return deleted ? null : tripUpdate;
}

/**
 * The fields of the feed message, read across the chunks of the body.
 *
 * A nested message lying in one chunk is handed over as a view of it; one cut
 * between chunks is copied into a buffer of its own size (bounded by the bytes
 * really there, never by the length it announces).
 */
class ChunkCursor {
  /** @param {Uint8Array[]} chunks */
  constructor(chunks) {
    this.chunks = chunks.filter((chunk) => chunk.length > 0);
    this.index = 0;
    this.pos = 0;
    this.left = this.chunks.reduce((size, chunk) => size + chunk.length, 0);
  }

  /** `length` bytes, as a Reader over them. */
  take(length) {
    if (length > this.left) {
      throw new GtfsRealtimeDecodeError('length-delimited field past the end of the feed');
    }
    this.left -= length;
    const chunk = this.chunks[this.index];
    if (length === 0) return new Reader(new Uint8Array(0));
    if (this.pos + length <= chunk.length) {
      const reader = new Reader(chunk, this.pos, this.pos + length);
      this.advance(length);
      return reader;
    }
    const joined = new Uint8Array(length);
    let filled = 0;
    while (filled < length) {
      const current = this.chunks[this.index];
      const part = current.subarray(this.pos, this.pos + length - filled);
      joined.set(part, filled);
      filled += part.length;
      this.advance(part.length);
    }
    return new Reader(joined);
  }

  advance(length) {
    this.pos += length;
    if (this.pos === this.chunks[this.index].length) {
      this.index += 1;
      this.pos = 0;
    }
  }

  readVarint() {
    // A varint may be cut between two chunks: gathered byte by byte.
    const bytes = [];
    for (;;) {
      if (this.left === 0) throw new GtfsRealtimeDecodeError('truncated varint');
      const byte = this.chunks[this.index][this.pos];
      this.left -= 1;
      this.advance(1);
      bytes.push(byte);
      if ((byte & 0x80) === 0 || bytes.length > 10) return new Reader(bytes).readVarint();
    }
  }
}

/** Iterate over the top-level fields of the feed: `onMessage(field, reader)`. */
function forEachMessage(cursor, onMessage) {
  while (cursor.left > 0) {
    const tag = cursor.readVarint();
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (wire === WIRE.LENGTH_DELIMITED) {
      onMessage(field, cursor.take(cursor.readVarint()));
    } else if (wire === WIRE.VARINT) {
      cursor.readVarint();
    } else if (wire === WIRE.FIXED64 || wire === WIRE.FIXED32) {
      cursor.take(wire === WIRE.FIXED64 ? 8 : 4);
    } else {
      throw new GtfsRealtimeDecodeError(`unsupported wire type ${wire}`);
    }
  }
}

/** FeedHeader -> its timestamp (POSIX seconds), when it carries one. */
function readHeaderTimestamp(reader) {
  let timestamp;
  forEachField(reader, (field, wire) => {
    if (field !== 3 || wire !== WIRE.VARINT) return false;
    timestamp = reader.readVarint();
    return true;
  });
  return timestamp;
}

/**
 * @typedef {{ time?: number, delay?: number }} StopTimeEvent
 * @typedef {{ stopId?: string, scheduleRelationship: number, arrival?: StopTimeEvent,
 *   departure?: StopTimeEvent }} StopTimeUpdate
 * @typedef {{ tripId: string, startDate?: string, startTime?: string,
 *   scheduleRelationship: number, updates: StopTimeUpdate[] }} TripRun
 */

/**
 * Decode the watched trips out of a TripUpdates feed.
 *
 * @param {Uint8Array | Uint8Array[]} body the raw protobuf payload, whole or
 *   in the chunks it came in
 * @param {Set<string>} tripIds GTFS trip_id values
 * @returns {{ timestamp: number | undefined, entities: number, trips: Map<string, TripRun[]> }}
 *   the feed timestamp (POSIX seconds), the number of trips the feed holds and
 *   the watched ones: a trip may run on several days, each its own entity
 */
export function decodeTripUpdates(body, tripIds) {
  let timestamp;
  let entities = 0;
  const trips = new Map();

  forEachMessage(new ChunkCursor(Array.isArray(body) ? body : [body]), (field, reader) => {
    if (field === 1) {
      timestamp = readHeaderTimestamp(reader);
    } else if (field === 2) {
      entities += 1;
      const run = readEntity(reader, tripIds);
      if (!run) return;
      const runs = trips.get(run.tripId);
      if (runs) runs.push(run);
      else trips.set(run.tripId, [run]);
    }
  });

  return { timestamp, entities, trips };
}
