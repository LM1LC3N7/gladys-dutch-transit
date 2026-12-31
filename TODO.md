# TODO

## Decisions

- **Outage** (2026-12-31, from gladys-edmonton-transit): 3 failed reads in a row
  and 170 s since the first; the approaches are forgotten after 5 min of
  failures. The pauses of `src/api/http.js` (1, 2, 4… min after a 429 or a 5xx)
  make a failure of 4 min last about 7 min here: some thresholds are still lost
  then.
- **Version 0.1.0** set by hand in package.json, the lock, the manifest and
  `docker_image` (first release; the Release workflow takes over after). No
  test pins it. SDK `^0.16.1`.
- **Base**: gladys-adelaide-metro, with the later fixes of
  gladys-krakow-transit (pauses per source kept in `/data`, outage circuit,
  configuration retried, bounded bodies, monotonic clocks). Removed: route
  tables, network status, bike share, keys.
- **Source, checked 2026-12-24, again 2026-12-30 (unchanged)**: the national GTFS-Realtime feed
  `https://gtfs.ovapi.nl/nl/tripUpdates.pb`, CC0 1.0
  (`https://gtfs.openov.nl/LICENSE.TXT`), no contact to make, no indemnity
  clause. The JSON API per stop (`v0.ovapi.nl`) was rejected: certificate of
  another name, contact asked for repeated polling, licence page gone.
- **Never represent an operator** (rule of the source): neutral store name,
  devices in "NL – ", no operator name in anything shown (a test locks it).
- **No logo**: for that same reason the cover carries none. It is drawn by
  `npm run cover`, in nobody's livery.
- **The feed is sparse**: it leaves out the trips on time that have not left,
  and the stops whose delay does not change. Read alone, it would say "no
  departure" at a stop served in five minutes. The national timetable is
  220 MB: too heavy for the container. The timetable of each watched stop
  therefore comes from Transitous (same trip ids; 100 departures, every 30
  min, at most 6 h old), and the feed is applied to it. "~" marks a departure
  the feed does not name. A trip of the feed that the timetable does not hold
  (an extra run) is not shown (documented).
- **A quay with several `stop_id`s** (7,459 of 40,148; 8 ids at most): each id
  is asked, one request at a time, within 1 m (0 m loses the stop itself), and
  the answers are merged without duplicates. To stay light: an id listed by the
  answer of another is not asked, one that serves nothing twice in a row is
  asked every 3 h. A part
  that fails: "(list incomplete)", and an empty board is then an error. So is
  one whose timetable ends within 30 min (a filtered line, Transitous down).
- **An id that is gone (404)** is looked up at its own position, not at the one
  of its quay (they may be 40 m apart): the stop table keeps the positions that
  differ from the first one (2,272 quays, 92 KB more, 2.9 MB in all). One
  request a position, so 8 at most every 30 min, and every 3 h once two answers
  in a row found nothing. Nothing of the quay there: "(list incomplete)",
  until the table is generated anew. Checked 2026-12-30 with the table of 24
  December: 3,495 quays had lost an id. All but 4 found it again at its place,
  and these 4 say so. On 8 real quays, 5 had the very departures of the new
  table; one says "incomplete" although complete (its id moved to a sibling
  149 m away), one is unknown.
- **Not seen by the lookup**: an id _added_ to a quay away from the others (18
  quays in those 6 days), and two quays within 2 m of each other numbered anew
  together (Almelo, Centrumplein C and D, the last of the 8: C then shows departures of D too). Only a
  new table settles them. The docs say both.
- **A run is its trip id AND its service day**: a trip id comes back every day.
  Transitous writes the day in its own trip ids, the same as the `start_date` of
  the feed, after midnight too (checked 2026-12-30: 86 of 86; the start times
  may differ by a minute). Cancellations carry no `start_time` most of the time: the day is
  enough, at any hour. Without a day on one side: the start time, else the first
  planned time, within 12 h. With nothing to date it, a cancellation is ignored:
  the departure stays, and Transitous marks the cancelled ones too.
- **Scenes wait for a vehicle tracked live** (rule of the lot, same option and
  variables as gladys-gdansk-transit): `tracking` = `live` by default, `all`
  adds the "~". A trigger field cannot be a checkbox: it is a required select,
  and a crossing is sent once per value it answers to. Measured in the review of
  2026-12-30: 208 crossings of 599 were on a "~", one of them more than 10 min
  early; 17 departures of 73 were still "~" in their last 5 minutes, so the
  default misses them (documented).
- **A scene event fires once** per run, service day and threshold, for each
  value of `tracking`: a delay that grows then shrinks, or a "~" that becomes
  tracked, does not announce the bus again. A "~" under a mark takes nothing from
  the tracked crossing that follows. Kept in memory only: a restart forgets it.
- **An event that fails** (rule of the lot): refused by Gladys (`GladysApiError`)
  or never sent (no connection: the `cause` of "fetch failed"), it is tried once
  more, at the next read, if it is still the lowest mark of a vehicle that has not
  left. An answer that is lost (`TimeoutError` of the SDK after 15 s, connection
  cut) counts as sent: the scene may have run.
- **Status line**: the stops still to add come first, the tracking lost after
  them. Only the routes kept by the filter of a stop are counted for it.
- **Ids that no longer match**: of the last 20 departures that should have
  passed (1 to 10 min ago, 10 at least), 10 % or fewer known to the feed shows
  in the status line. Measured 2026-12-30: 20 of 20 known. Lines never tracked
  give the same message, which says so.
- **Live check, 2026-12-30, 15:00 UTC**: first read 1.7 s, 4.9 MB raw, 8,635
  trips, 177 MB resident under Node 24. Against Transitous' own real time at
  five busy stops: same tracked trips, 97 of 100 times within 30 s at the one
  that had some, the others being an older read of the feed on their side (ours
  equal the feed). The feed still held 1,551 cancelled runs of the two days
  before, under the trip ids of the day: matching the day of the run keeps them
  off the boards. A stop where people only alight reads "no departure".
- **Feed failure = error**: the timetable alone is never passed off as the
  state of the traffic. A feed without any trip is one too: never seen (4,700 at
  night).
- **Transitous** policy: open-source, non-commercial, User-Agent with a
  contact (the repository URL), stay light.
- **Stop code = national quay number** (8 digits, `stop_ifopt`): the
  `stop_id`s are numbered anew over time, and a stop can have two at once. An
  unknown `stop_id` is looked up again by place. Trains (`IFF:` platforms) are
  out.
- **Refresh**: the feed every 120 s by default, never under 60 s, conditional;
  the countdowns move every minute without any request. The server really
  answers HTTP 429 to a second read within the minute (seen): a container
  restarted within a minute pauses about 60 s, then recovers. With 60 s
  configured, the jitter of the ticks may turn a read into one every 120 s.
- **One failure for the requests sent together**: a dashboard, the core and the
  internal loop ask the timetables of several stops side by side; each refusal
  doubled the pause of Transitous, up to 6 hours for ten stops. A failure counts only
  when its request was sent after the last one counted, never shortens a pause,
  and a good answer lifts a pause only when its request was sent after it. Sent
  before, it leaves the pause and puts the count back to one (review r5): a stop
  always refused before the others are served paused them for hours.
- **Memory**: the feed weighs 1.25 MB raw at night, 4.5 MB in the
  afternoon. The bytes stay in their chunks; objects are only made for the trips of
  the watched stops. Measured 2026-12-24 under Node 24: a feed of 7.5 MB raw
  (the night one six times over) decodes in about 60 ms at 136 MB resident,
  with the stop table loaded; the whole integration with 4 stops on the night
  feed took 157 MB.
  Measured again 2026-12-30 in a container limited to 256 MB (Node 24, feed of
  5.2 MB, 4 stops, 20 reads of the feed): 134 to 143 MB resident, as before the
  positions were added to the stop table.
- **Intl objects** (formatter, collators) are built once, at module level: one
  per call makes the native memory grow (forum topic 11809).
- **A route filter sees the next 100 departures of the stop** only (documented).
- **No `gi install`**: the sandbox was unstable during this lot, so nothing was
  tried in a real Gladys.
- **Keywords for the store**, when the manifest allows them: netherlands,
  dutch, bus, tram, metro, ferry, departures, public transport, openbaar
  vervoer, vertrektijden.

## Not checked

- A real Gladys, a real home, several days in a row.
- The freshness over a night: `npm run freshness -- --minutes 5 --hours 8 > freshness.csv`
  (one conditional request each time, never under a minute; stop the
  integration first: two readers behind one address share the server's limit).

## Next

- `alerts.pb` of the same server: service alerts per stop or route.
- Run `npm run update-stops` before each release.
- Ask the Transitous team for an explicit OK before the integration gets many
  users.

## Next patch

Next patch: with tracking=all, keep the remaining thresholds of a trip that loses its live tracking near the stop unless its last tracked delay was large (src/scenes/triggers.js:149); not seen on OVapi (0 of 3,277 tracked calls over 4 minutes)

Next patch: say in the docs (EN, FR) that after an outage a threshold may start late, and advise {{minutes}} in the message
