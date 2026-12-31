# Changelog

All notable changes to this integration are documented in this file. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project
uses [semantic versioning](https://semver.org/).

Describe each change under `## [Unreleased]` as you make it. The Release
workflow moves that section under the version it ships, and the section becomes
the notes of the version's GitHub Release.

## [Unreleased]

## [0.1.2] - 2026-12-31

### Fixed

- A short failure of the national feed empties the devices and loses events less often. They show 999
  after about 3 minutes, three failed reads in a row at least; it was after three failed reads, two
  minutes when the refresh interval is one minute. "Departure approaching" forgets the thresholds
  crossed meanwhile only after 5 minutes without a good read.
- A vehicle that left while the reads were failing is not announced any more when they work again.
- States that Gladys does not accept, for instance while it restarts, no longer count as a failure of
  the source.

## [0.1.1] - 2026-12-31

### Added

- First version: the next bus, tram, metro and ferry departures of every stop
  of the Netherlands, in real time, without any key or account.
- One device per stop: minutes to wait, route, and a summary of the next
  departures. A scheduled time not tracked in real time carries a "~".
- The stops closest to the house offered in the Discover tab, and a stop
  search by name.
- A departures board for the dashboard, a "Departure approaching" scene
  trigger and a "Read the next departures" scene action. The trigger counts the
  vehicles tracked live; an option of the trigger adds the scheduled departures
  ("~"), which can hide a delay. Both tell the scene whether the time is tracked
  or scheduled. A run starts a scene once per number of minutes; an event Gladys
  refuses is sent once more, at the next read.
- A failed, empty or stale real-time feed is reported as such, never as "no
  departure". A stop whose timetable was read in part says "list incomplete",
  and so does one with a part that changed number and was not found again.
- A pause per source after a 429, a 5xx or no answer, saved in `/data`; the
  requests sent together that fail together count as one failure.
- The status line says so when the real-time feed names hardly any of the last
  departures of the stops.

[Unreleased]: https://github.com/LM1LC3N7/gladys-dutch-transit/compare/v0.1.2...HEAD
[0.1.2]: https://github.com/LM1LC3N7/gladys-dutch-transit/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/LM1LC3N7/gladys-dutch-transit/releases/tag/v0.1.1
