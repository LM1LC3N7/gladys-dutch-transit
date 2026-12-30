// -----------------------------------------------------------------------------
// The hand-written GTFS-Realtime decoder (src/api/gtfsRealtime.js).
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeTripUpdates,
  GtfsRealtimeDecodeError,
  STOP_SCHEDULE_RELATIONSHIP,
  TRIP_SCHEDULE_RELATIONSHIP,
} from '../src/api/gtfsRealtime.js';
import { encodeFeed } from './helpers/gtfsRealtimeEncoder.js';

const NOW = 1_760_100_000;
const only = (...ids) => new Set(ids);

test('decodes the header time and the watched trips only', () => {
  const feed = encodeFeed({
    timestamp: NOW,
    entities: [
      {
        tripUpdate: {
          trip: { tripId: 'T1', startDate: '20261010', startTime: '25:10:00', routeId: '24' },
          stopTimeUpdates: [
            {
              stopSequence: 3,
              stopId: '1',
              arrival: { time: NOW + 300, delay: 60 },
              departure: { time: NOW + 320, delay: 60 },
            },
            { stopId: '2', scheduleRelationship: 1 },
          ],
        },
      },
      { tripUpdate: { trip: { tripId: 'T2' }, stopTimeUpdates: [{ stopId: '1' }] } },
    ],
  });
  const decoded = decodeTripUpdates(feed, only('T1'));
  assert.equal(decoded.timestamp, NOW);
  assert.equal(decoded.entities, 2);
  assert.deepEqual(
    [...decoded.trips],
    [
      [
        'T1',
        [
          {
            tripId: 'T1',
            startDate: '20261010',
            startTime: '25:10:00',
            scheduleRelationship: TRIP_SCHEDULE_RELATIONSHIP.SCHEDULED,
            updates: [
              {
                stopId: '1',
                scheduleRelationship: STOP_SCHEDULE_RELATIONSHIP.SCHEDULED,
                arrival: { time: NOW + 300, delay: 60 },
                departure: { time: NOW + 320, delay: 60 },
              },
              { stopId: '2', scheduleRelationship: STOP_SCHEDULE_RELATIONSHIP.SKIPPED },
            ],
          },
        ],
      ],
    ],
  );
});

test('one trip on two days keeps its two runs', () => {
  const run = (startDate, scheduleRelationship) => ({
    tripUpdate: { trip: { tripId: 'T1', startDate, scheduleRelationship } },
  });
  const { trips } = decodeTripUpdates(
    encodeFeed({ entities: [run('20261009', 3), run('20261010')] }),
    only('T1'),
  );
  assert.deepEqual(
    trips.get('T1').map((entry) => [entry.startDate, entry.scheduleRelationship]),
    [
      ['20261009', TRIP_SCHEDULE_RELATIONSHIP.CANCELED],
      ['20261010', TRIP_SCHEDULE_RELATIONSHIP.SCHEDULED],
    ],
  );
});

test('reads a negative delay (a bus running early) as a negative number', () => {
  const feed = encodeFeed({
    entities: [
      {
        tripUpdate: {
          trip: { tripId: 'T1' },
          stopTimeUpdates: [{ stopId: '1', departure: { time: NOW, delay: -45 } }],
        },
      },
    ],
  });
  const [run] = decodeTripUpdates(feed, only('T1')).trips.get('T1');
  assert.equal(run.updates[0].departure.delay, -45);
});

test('keeps the stop times when the trip comes last on the wire', () => {
  const feed = encodeFeed({
    entities: [
      {
        tripLast: true,
        tripUpdate: {
          trip: { tripId: 'T9', scheduleRelationship: 3 },
          stopTimeUpdates: [{ stopId: '1', arrival: { time: NOW } }],
        },
      },
    ],
  });
  const [run] = decodeTripUpdates(feed, only('T9')).trips.get('T9');
  assert.equal(run.scheduleRelationship, TRIP_SCHEDULE_RELATIONSHIP.CANCELED);
  assert.equal(run.updates.length, 1);
});

test('skips the fields it does not read, the deleted entities and the nameless trips', () => {
  const feed = encodeFeed({
    entities: [
      { vehicle: { timestamp: NOW } },
      { isDeleted: true, tripUpdate: { trip: { tripId: 'T1' } } },
      { tripUpdate: { trip: {} } },
      { vehicle: { timestamp: NOW }, tripUpdate: { trip: { tripId: 'T2' } } },
    ],
  });
  const { trips, entities } = decodeTripUpdates(feed, only('T1', 'T2'));
  assert.deepEqual([...trips.keys()], ['T2']);
  assert.equal(entities, 4);
});

test('without any trip to keep, the feed is still walked and checked', () => {
  const feed = encodeFeed({ timestamp: NOW, entities: [{ tripUpdate: { trip: {} } }] });
  assert.deepEqual(decodeTripUpdates(feed, only()), {
    timestamp: NOW,
    entities: 1,
    trips: new Map(),
  });
});

test('a truncated payload or a web page is a malformed feed', () => {
  const feed = encodeFeed({
    timestamp: NOW,
    entities: [{ tripUpdate: { trip: { tripId: 'T1' }, stopTimeUpdates: [{ stopId: '1' }] } }],
  });
  for (let cut = 1; cut < 10; cut += 1) {
    assert.throws(
      () => decodeTripUpdates(feed.subarray(0, feed.length - cut), only('T1')),
      GtfsRealtimeDecodeError,
      `cut by ${cut}`,
    );
  }
  assert.throws(
    () => decodeTripUpdates(new TextEncoder().encode('<html>Onderhoud</html>'), only('1')),
    GtfsRealtimeDecodeError,
  );
});

test('the chunks of the body may cut anything, a varint included', () => {
  const feed = encodeFeed({
    timestamp: NOW,
    entities: ['T1', 'T2', 'T3'].map((tripId) => ({
      tripUpdate: {
        trip: { tripId },
        // Long enough for a length on two bytes.
        stopTimeUpdates: Array.from({ length: 12 }, (_, i) => ({
          stopId: `stop-${i}`,
          departure: { time: NOW + i, delay: -i },
        })),
      },
    })),
  });
  const whole = decodeTripUpdates(feed, only('T1', 'T3'));
  assert.equal(whole.trips.size, 2);
  for (let at = 0; at <= feed.length; at += 1) {
    const chunks = [feed.subarray(0, at), feed.subarray(at)];
    assert.deepEqual(decodeTripUpdates(chunks, only('T1', 'T3')), whole, `cut at ${at}`);
  }
  const bytes = Array.from(feed, (byte) => Uint8Array.of(byte));
  assert.deepEqual(decodeTripUpdates(bytes, only('T1', 'T3')), whole);
  // Cut short across chunks: malformed too.
  assert.throws(() => decodeTripUpdates(bytes.slice(0, -1), only('T1')), GtfsRealtimeDecodeError);
});
