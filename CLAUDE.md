# CLAUDE.md

Guidance for Claude Code (and any other contributor) working in this repository.

## What this project is

An **external Gladys Assistant integration** for the public transport of the
Netherlands (bus, tram, metro, ferry; no trains). It runs as a Docker container
next to a Gladys instance, talks to Gladys through the official SDK
(`@gladysassistant/integration-sdk`), and publishes **read-only** devices: one
per watched stop.

Unofficial. The data source forbids to represent an operator: **no logo, and no
operator brand in anything the integration shows** (store name "Dutch Transit",
device prefix "NL – "). They are only written in the trademark notice. A test
locks it. No key anywhere.

**Design goal: usable by somebody who is not technical.** Nothing to type to
start: the house location (`location: true`) gives the suggested stops, and the
connection status line (`src/status.js`) says what to do next. Every new
setting needs a default that works, and every failure a message that says what
to do.

**Sister integrations.** `gladys-adelaide-metro` (the base of this one),
`gladys-krakow-transit` and the others derived from `gladys-stm` share this
code base. Everything that names the network lives in `src/network.js`, its
stops in `gtfs/`, its texts in the manifest and the docs.

## Commands

```bash
npm ci
npm test               # node --test --test-timeout=60000, no network access
npm run lint           # eslint
npm run format         # prettier --write .
npm run format:check   # what CI checks
npm run update-stops   # regenerate gtfs/ (network, Range requests, about 2 MB)
npm run freshness      # measure the age of the feed (network, bounded, once a minute at most)
node scripts/mutants.mjs   # mutants of scripts/mutants.json: each must fail the suite
npx github:GladysAssistant/integration-store .   # store admission checks
```

Run `npm test`, `npm run lint` and `npm run format:check` before every commit.
The CI minutes are counted: batch the pushes.

## Layout

```
index.js                      builds the SDK object, starts src/app.js
src/app.js                    SDK wiring: handlers, lifecycle, status (tested on a fake Gladys)
src/network.js                the network: feed, stop codes, credits
src/config.js                 defaults, type coercion, watch-list mini-syntax
src/configLoader.js           getConfig() on `connected`, tried again until it answers
src/api/http.js               fetch with timeout, User-Agent, pause per source (/data), bounded bodies
src/api/stops.js              the stop table (gtfs/): quay number → stop_ids and their positions, search, nearby
src/api/gtfsRealtime.js       minimal GTFS-Realtime decoder over body chunks (wanted trips only)
src/api/transitous.js         the timetable of a stop, its routes and directions
src/api/realtime.js           the national feed, applied to the timetables: departures, errors
src/status.js                 the connection status line: what the user must do next
src/devices/index.js          device registry (typed + suggested + created) + manifest actions
src/devices/suggestions.js    the stops closest to the house
src/devices/stop.js           one device per watched stop
src/devices/pollSchedule.js   drops the poll ticks inside the configured interval
src/devices/stateCache.js     drops the states that did not move since the last read
src/devices/publish.js        publishes only to the features the created device has
src/devices/readings.js       last reading per device, shared with the widgets
src/devices/refreshLoop.js    the container's own ticker over the created devices
src/devices/outage.js         reads failing in a row: unknown states once, status line
src/devices/tracking.js       departures the feed does not know: ids no longer matching, status line
src/scenes/triggers.js        scene events, computed between two polls of a device
src/scenes/actions.js         scene actions: a fresh read handed to the scene
src/widgets/index.js          dashboard widget
scripts/update-stops.mjs      generates gtfs/ (scripts/lib/: ranged ZIP and CSV readers)
scripts/measure-freshness.mjs age and size of the feed over time, as CSV
gtfs/                         the stop table, shipped with the image
test/                         node:test suites; helpers: fake SDK, fetch stub, GTFS-RT encoder, fixtures
docs/en.md, docs/fr.md        user documentation (re-hosted by Gladys)
gladys-assistant-integration.json   the store manifest
```

Keep the separation: `index.js` holds no transit logic, `src/api/` only reads
the sources, `src/devices/` only turns a reading into features, `src/scenes/`
and `src/widgets/` only turn a blueprint's `read` into events, outputs and
cards.

## Data sources: what is known and how (2026-12-24)

- **Real time**: `gtfs.ovapi.nl/nl/tripUpdates.pb`, keyless, rebuilt every
  minute, ETag. 0.3 MB gzip / 1.25 MB raw / 4,735 trips at night; 1.8 MB gzip /
  8,016 trips in the day. Never more than one read a minute: the server answers 429. It is **sparse**: trips on time not yet left are absent, stops whose
  delay does not change are omitted (the delay runs on to the next ones), a
  skipped stop carries no time, cancelled trips linger, `start_time` may go
  past 24h.
- **Timetable**: `api.transitous.org/api/v5/stoptimes`, ids `nl-OpenOV_<id>`,
  same trip ids as the feed, prefixed with the service day and the start time
  (`20261230_24:21_…`, the feed's `start_date` and `start_time`). A trip id
  comes back every day: **a run is its trip id and its service day**. An unknown stop is a 404. Open-source,
  non-commercial use, User-Agent with a contact, stay light: keep the caches.
- **Static GTFS**: `gtfs-nl.zip`, 220 MB, Range accepted: only its directory
  and `stops.txt` are ever read, by `update-stops`.
- **Politeness** (`src/api/http.js`): a 429, a 5xx or no answer pauses that
  source for 1 minute doubling to 6 hours, never shorter than `Retry-After`
  (capped at 6 h). Requests in flight together that fail together are one
  failure, and only a request sent after a pause lifts it (`order`, `sentAt`);
  pauses run on the monotonic clock and are saved in
  `/data/pauses.json` dated on the wall clock.

## Conventions

- ES modules, Node >= 22, no runtime dependency besides the SDK (the 256 MB
  sandbox is why the GTFS-RT decoder is hand-written).
- Prettier decides formatting; ESLint decides the rest.
- Comments explain **why**, in full sentences, in English.
- Every user-visible string in the manifest, actions and widgets is bilingual
  (`{ en, fr }`); text features follow the `language` setting.
- **An error is never "no departure"**: neither is an empty body, a web page, a
  stale feed, a feed without any trip, nor a timetable read in part.
- **A "~" starts no scene by default**: it can hide a delay. The trigger waits
  for a vehicle tracked live, unless the scene asks for the scheduled ones too.
- **External ids, feature keys, manifest keys are forever**: Gladys keys the
  devices, the scenes and the dashboards on them. Created devices are rebuilt
  from their params (`stop_code`, `routes`): never rename those.
- **Features follow the core model**: numeric `min` and `max` (0/0 for text),
  `read_only`, `has_feedback` (`test/helpers/coreFeature.js` checks them).
- **Versions belong to the Release workflow**: never edit `version` nor the
  `docker_image` tag by hand.
- **Changelog**: every user-visible change adds a line under `## [Unreleased]`.
- **Never commit a personal stop**: use landmarks in examples and tests
  (30005050 and 30005031, Amsterdam, Dam).
- Tests never touch the network: `test/helpers/stubFetch.js` routes `fetch`.
  They do read the real `gtfs/` table: a regeneration that drops a landmark
  shows there.
