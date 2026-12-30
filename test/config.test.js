// -----------------------------------------------------------------------------
// Configuration: defaults, type coercion, watch-list mini-syntax.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_CONFIG,
  gladysPollFrequency,
  MIN_POLL_FREQUENCY,
  normalizeConfig,
  parseStopEntry,
  stopPlatformId,
} from '../src/config.js';

test('an empty configuration gets the defaults and watches nothing yet', () => {
  for (const raw of [undefined, null, {}]) {
    const config = normalizeConfig(raw);
    assert.equal(config.departures_poll_frequency, 120);
    assert.equal(config.max_departures, 3);
    assert.equal(config.nearby_stops, 3);
    assert.equal(config.language, 'en');
    assert.deepEqual(config.watched, { stops: [] });
  }
});

test('the stop syntax: code, route filter, custom name', () => {
  assert.deepEqual(parseStopEntry('30005050'), { id: '30005050', routes: [], name: null });
  // The way the national stop register writes it.
  assert.deepEqual(parseStopEntry('NL:Q:30005050'), { id: '30005050', routes: [], name: null });
  assert.deepEqual(parseStopEntry('nl:q:30005050@24:Tram'), {
    id: '30005050',
    routes: ['24'],
    name: 'Tram',
  });
  // A code the table does not know is kept as typed (reported unknown later).
  assert.deepEqual(parseStopEntry('99999'), { id: '99999', routes: [], name: null });
  assert.deepEqual(parseStopEntry(' 30005051 @ 14 | 062 : Tram to work '), {
    id: '30005051',
    // "062" is the 62: leading zeros are dropped.
    routes: ['14', '62'],
    name: 'Tram to work',
  });
  // The name may hold an '@': the name is cut first.
  assert.deepEqual(parseStopEntry('30005051:Me@home'), {
    id: '30005051',
    routes: [],
    name: 'Me@home',
  });
  assert.equal(parseStopEntry('@24'), null);
  assert.equal(parseStopEntry(''), null);
});

test('lists accept commas, semicolons and new lines, and drop duplicates', () => {
  const config = normalizeConfig({
    stops: '30005050;30005051@14\n30005031, 30005051@14; NL:Q:30005031',
  });
  assert.deepEqual(config.watched.stops.map(stopPlatformId), [
    '30005050',
    '30005051@14',
    '30005031',
  ]);
});

test('numbers and the language are coerced and bounded', () => {
  const config = normalizeConfig({
    departures_poll_frequency: '5',
    max_departures: '9',
    language: 'de',
  });
  // Never under the minute the source asks for.
  assert.equal(MIN_POLL_FREQUENCY, 60);
  assert.equal(config.departures_poll_frequency, 60);
  assert.equal(config.max_departures, 5);
  assert.equal(config.language, 'en');
  const frequency = (value) =>
    normalizeConfig({ departures_poll_frequency: value }).departures_poll_frequency;
  assert.equal(frequency(99_999), 3600);
  assert.equal(frequency('abc'), DEFAULT_CONFIG.departures_poll_frequency);
  assert.equal(frequency('300'), 300);
  assert.equal(normalizeConfig({ max_departures: 0 }).max_departures, 1);
  assert.equal(normalizeConfig({ language: 'fr' }).language, 'fr');
});

test('poll frequencies map onto the values the Gladys scheduler accepts', () => {
  assert.equal(gladysPollFrequency(30), 30_000);
  assert.equal(gladysPollFrequency(60), 60_000);
  assert.equal(gladysPollFrequency(300), 60_000);
});

test('the suggestion count is bounded, 0 turning it off', () => {
  assert.equal(normalizeConfig({ nearby_stops: '0' }).nearby_stops, 0);
  assert.equal(normalizeConfig({ nearby_stops: 99 }).nearby_stops, 8);
  assert.equal(normalizeConfig({ nearby_stops: 'x' }).nearby_stops, 3);
});
