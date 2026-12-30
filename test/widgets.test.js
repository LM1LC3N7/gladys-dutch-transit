// -----------------------------------------------------------------------------
// Dashboard widgets: every content must pass the SDK's own validator (the
// vocabulary and the budget the core enforces), and no failure may reach the
// dashboard as an exception.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { validateWidgetContent } from '@gladysassistant/integration-sdk';
import { createFakeGladys } from './helpers/fakeGladys.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';
import { DAM, FEED_PATH, nationalFeed, timetable, TIMETABLE_PATH } from './helpers/fixtures.js';
import { resetAll } from './helpers/reset.js';
import { normalizeConfig } from '../src/config.js';
import { departuresContent, truncate, WIDGETS } from '../src/widgets/index.js';

const STOP_ID = `transit-stop:${DAM}`;
const config = normalizeConfig({ stops: DAM, language: 'fr' });

/** Twelve trams four minutes apart: all tracked, the fourth 10 min late. */
function routes(extra = {}) {
  const now = Date.now();
  const rows = Array.from({ length: 12 }, (_, index) => ({
    trip: `T${index}`,
    minutes: index * 4,
    route: index % 2 ? '4' : '24',
  }));
  return {
    [TIMETABLE_PATH]: timetable(now, rows),
    [FEED_PATH]: nationalFeed(
      now,
      rows.map(({ trip, minutes }, index) => ({
        trip,
        updates: [{ minutes, delay: index === 3 ? 600 : 0 }],
      })),
    ),
    ...extra,
  };
}

function assertValid(content) {
  assert.deepEqual(validateWidgetContent(content), []);
}

beforeEach(resetAll);
afterEach(restoreFetch);

test('the departures board is valid and capped', async () => {
  stubFetch(routes());
  const content = await WIDGETS.departures(createFakeGladys(), {
    settings: { stop: STOP_ID },
    config,
  });
  assertValid(content);
  const board = content.components.find((component) => component.type === 'status');
  assert.equal(board.items.length, 8);
  // 12 min on the timetable, 22 in reality: it comes after two others.
  const late = board.items.filter((item) => item.color === 'warning');
  assert.equal(late.length, 1);
  assert.equal(late[0].value, '22 min');
  assert.deepEqual(Object.keys(WIDGETS), ['departures']);
});

test('failures become a card that says what is wrong', async () => {
  stubFetch(routes({ [FEED_PATH]: { status: 403, body: '' } }));
  const refused = await WIDGETS.departures(createFakeGladys(), {
    settings: { stop: STOP_ID },
    config,
  });
  assertValid(refused);
  assert.match(refused.components[0].text.en, /could not be read right now/);

  const unset = await WIDGETS.departures(createFakeGladys(), { settings: {}, config });
  assertValid(unset);
  assert.match(unset.components[0].text.en, /Choose a stop/);
});

test('a slow API gets a loading card rather than a dashboard error', async () => {
  // An answer that comes, but long after the card's deadline.
  globalThis.fetch = () =>
    new Promise((resolve) =>
      setTimeout(() => resolve({ ok: false, status: 503, text: async () => '' }), 100),
    );
  const content = await WIDGETS.departures(
    createFakeGladys(),
    { settings: { stop: STOP_ID }, config },
    { deadlineMs: 10 },
  );
  assertValid(content);
  assert.match(content.components[0].text.en, /longer than usual/);
});

test('truncate', () => {
  assert.equal(truncate('abc', 5), 'abc');
  assert.equal(truncate('abcdef', 5), 'abcd…');
});

test('a scheduled departure is grey and marked "~", with a line saying what it means', () => {
  const now = Math.floor(Date.now() / 1000);
  const row = { route: '24', headsign: 'VUmc', minutes: 5, time: now + 300, realtime: false };
  const content = departuresContent('Arrêt', [row]);
  assertValid(content);
  const board = content.components.find((component) => component.type === 'status');
  assert.equal(board.items[0].color, 'neutral');
  assert.match(board.items[0].value, /^~5 min$/);
  assert.equal(content.components.at(-1).text.fr, '~ horaire prévu, pas encore suivi.');

  const tracked = departuresContent('Arrêt', [{ ...row, delaySeconds: 0, realtime: true }]);
  assertValid(tracked);
  assert.doesNotMatch(JSON.stringify(tracked), /~/);
});

test('a board read in part says so', () => {
  const row = { route: '24', headsign: 'VUmc', minutes: 5, realtime: true };
  const content = departuresContent('Arrêt', [row], true);
  assertValid(content);
  assert.match(content.components.at(-1).text.fr, /^Liste incomplète/);
  assert.match(content.components.at(-1).text.en, /^List incomplete/);
  assert.doesNotMatch(JSON.stringify(departuresContent('Arrêt', [row])), /incompl/);
});

test('a departure without a line name still has a label', () => {
  const now = Math.floor(Date.now() / 1000);
  const content = departuresContent('Arrêt', [
    { route: '', headsign: 'VUmc', minutes: 5, time: now + 300, realtime: false },
  ]);
  assertValid(content);
  assert.match(JSON.stringify(content), /Departure → VUmc/);
});

test('an empty board says so', () => {
  const content = departuresContent('Arrêt', []);
  assertValid(content);
  assert.match(content.components[1].text.fr, /Aucun passage/);
});
