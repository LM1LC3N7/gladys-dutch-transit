# Dutch Transit

The **next bus, tram, metro and ferry departures** in real time near your home
in the Netherlands, in Gladys. Trains are not covered.

Unofficial integration: it represents no transport operator, and is neither
affiliated with nor endorsed by any of them. It carries no logo, and its names
use no operator brand (devices start with **NL –**).

It was tested against the live open data, never in a real home: tell us on the
Gladys forum how it behaves for you.

## Get started in 3 steps

No technical knowledge is needed, and no account: there is **nothing to
create, no key**.

1. **Check the address of your house in Gladys**: _Settings → Houses_. The
   house must have a position on the map. The integration uses it to find the
   stops near you.
2. **Install the integration** from the integration catalog, and accept the
   access to the house location. Open its configuration page and press
   **Save**, without filling anything in.
3. Open the **Discover** tab of the integration. The 3 stops closest to your
   home (within 600 m) are offered there, with their name and the direction of
   their routes, e.g. "NL – Amsterdam, Dam (4 → Station RAI, 24 → VUmc)".
   Press **Add** on each one you want.

That's it. You now get the **next departures** at each stop.

The message at the top of the configuration page tells you what to do next.
For example: "Ready: 3 stops to add. Open the “Discover” tab…".

You can rename the devices freely in Gladys.

### Showing the departures on the dashboard

1. Open the dashboard, then press **Edit**.
2. Add a widget and choose **Dutch departures**.
3. Choose the stop, then save.

Departures tracked in real time are green. Scheduled times carry a **~** and
are grey: "~12 min" means "scheduled in 12 minutes".

## Where the departures come from

- **Real time**: the open national feed (`gtfs.ovapi.nl`, no key). One file
  covers the whole country; it is read every 2 minutes by default for all your
  stops at once. Its publisher asks for no more than one read a minute, which
  is also the shortest interval you can set. The minutes on screen are counted
  down every minute.
- **Timetable**: the feed only names the trips that differ from the timetable:
  late, early, cancelled, or not calling at your stop. The timetable of your
  stops comes from Transitous, a free community service, asked every half
  hour. The delays and cancellations of the feed are applied to it.
- **The "~"**: a departure the feed does not name. The vehicle is on time, has
  not left its terminus yet, or is not tracked: all three look the same.
- **A "~" can hide a delay**: once tracked, such a vehicle may turn out to be
  10 minutes late, or more. Do not count on a "~" without a margin, and see
  **Scenes** below.
- **Extra trips are not shown**: a trip that only the real-time feed knows
  (added during the day, or missing from the timetable) has no line or
  direction to show. A vehicle may therefore come that the integration did not
  announce.
- **"(list incomplete)"**: a stop may be split in several parts in the data. When
  one of them cannot be read, or is no longer found under the number this
  version knows, the departures of the others are shown with this mark, and
  another vehicle may come first. If they leave nothing to show, the stop counts
  as not read, never as "no departure". A part added to a stop after this
  version was made is not known: its departures are missing without this mark.
- **Two platforms 2 m apart or less**, when both change number in the data at the
  same time, may each show departures of the other, without a mark, until an
  update of the integration brings the new stop list (seen at one pair of
  platforms in 6 days).

When a server is overloaded (HTTP 429, 5xx), no longer publishes the feed (HTTP
404, 410) or does not answer, the integration leaves it alone for a minute, then
2, 4… up to 6 hours, or longer if the server asks for it (`Retry-After`, capped
at 6 hours). This pause survives a restart of the integration. One failed read
changes nothing on the devices. After about 3 minutes of failures (3 failed
reads in a row at least), they show 999, an empty route and "No data right now"
in the summary, and the status line of the integration says why, until the next
good read. A feed dated more than 10 minutes ago is treated the same way. When
only the timetable cannot be read, the last one is used as long as it covers
what comes next, 6 hours at most. It holds 100 departures: at a very busy stop,
that is about 4 hours.

## Watching other stops (work, school…)

For a stop far from home:

1. At the bottom of the configuration page, press **Find a stop**. Type the
   town then the stop, e.g. "Amsterdam, Dam".
2. The answer lists the stops with their number and the direction of their
   routes, e.g. `30005050 — Amsterdam, Dam (4 → Station RAI, 24 → VUmc)`.
3. Copy the number (`30005050`) in **Stops**, save, then add the stop in the
   **Discover** tab.

The code is the national number of the stop, 8 digits (written
`NL:Q:30005050` in the open data). Each side of the street and each platform
has its own number: pick the one you board at.

### Going further

The **Stops** field accepts several codes separated by commas, a route filter
after `@` and a name after `:`.

| Entry                      | Meaning                               |
| -------------------------- | ------------------------------------- |
| `30005050`                 | every route calling at this stop      |
| `30005050@24`              | route 24 only                         |
| `30005050@4\|24`           | routes 4 and 24                       |
| `30005050@24:Tram to work` | route 24, displayed as "Tram to work" |

Routes are named by their number, as signed: `4`, `24`, `300`.

A filter looks among the next 100 departures of the stop. At a very busy stop,
a route that runs rarely may therefore show up only an hour or two ahead.

## What each device holds

- **Next departure**, **Departure 2**…: the minutes to wait. 999 means no
  departure is coming, or no data right now.
- **Next departure route**…: the route ("4", "24").
- **Next departures**: a summary, e.g. `24 3 min · 24 11 min · 4 ~14 min`.

On the device, only the summary carries the **~**: the minutes alone do not say
whether the time is tracked or only scheduled.

Cancelled trips and trips that skip your stop are left out.

## Scenes

**Trigger – Departure approaching**: a departure gets under 1, 2, 3, 5, 10 or
15 minutes. Example: "when the 24 is 5 minutes away, turn the hall light on".

- **Departures that count**: "Tracked live only", the initial setting, starts
  the scene for a tracked vehicle only. Some vehicles are never tracked, or only
  once they have left: near a terminus, or on a line that is not tracked, the
  scene may not start. On 30 December 2026, 17 departures out of 73 were still
  marked **~** during their last 5 minutes.
- "Also scheduled, not tracked" counts the times marked **~** too: the scene may
  then start for a bus that comes 10 minutes later, or more. A run already seen
  live only counts by its tracked time.
- A run starts the scene once for a given number of minutes, even when its delay
  changes, or when it is first scheduled, then tracked (a restart of the
  integration, or a change of its configuration, forgets it). If Gladys refuses
  the event, it is sent once more, at the next read, if it still holds: not for a
  vehicle that has left, got later again, or is already under a lower number of
  minutes.
- The scene gets the stop, the route, the minutes, **Tracked live** (yes/no) and
  **Tracked or scheduled** (in words).

**Action – Read the next departures**: e.g. a message every morning "Your 24
leaves in {{minutes}} minutes ({{timing}})". It gives the first departure even
when it is only scheduled: **Tracked live** and **Tracked or scheduled** say so,
**Following one tracked live** says it for the one after.

## Troubleshooting

| Message or symptom                                         | What to do                                                                                                                                                                                                                                                                                    |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "set the address of your house"                            | _Settings → Houses_: place the house on the map, then save the configuration of the integration again.                                                                                                                                                                                        |
| "Gladys did not share the location of your house"          | Reinstall the integration and accept the location access, or type stop codes.                                                                                                                                                                                                                 |
| Nothing in the Discover tab                                | Read the message of the configuration page. No stop within 600 m of the house? Use **Find a stop**.                                                                                                                                                                                           |
| "Stop … is not in the national stop list"                  | Check the number with **Find a stop**. A brand new stop comes with the next version of the integration.                                                                                                                                                                                       |
| "gtfs.ovapi.nl did not answer well lately: next try in …"  | Nothing to do: the integration tries again by itself at that time. Seen for about a minute when the integration has just been restarted.                                                                                                                                                      |
| "The timetable (Transitous) does not answer right now"     | Nothing to do: the integration tries again by itself.                                                                                                                                                                                                                                         |
| A stop stays at 999                                        | No departure coming (at night), a route filter matching no route of the stop, or a rare route that is not among the next 100 departures of the stop.                                                                                                                                          |
| Every departure carries a "~"                              | Nothing is late, the vehicles are not tracked yet, or the timetable and the real-time feed no longer match (next line).                                                                                                                                                                       |
| "names hardly any of the last departures of your stops"    | The last departures were not in the real-time feed: delays and cancellations are unknown. These lines may not be tracked at all. If it lasts at a stop that used to have real time, look for an update of the integration.                                                                    |
| "does not tell the next departures of this stop right now" | The timetable was read in part, or ends too soon to be sure: the departures are unknown. The integration tries again by itself. If it lasts, the stop probably has no service planned, and its number in the data has changed: look for an update of the integration, or choose another stop. |
| "(list incomplete)" that lasts                             | A part of the stop has changed number in the data, and was not found again: some departures may be missing. Look for an update of the integration.                                                                                                                                            |
| The "Departure approaching" scene does not start           | The vehicle was not tracked live (**~**): see **Departures that count**.                                                                                                                                                                                                                      |

## Privacy, data and licences

- The position of your house is only compared with the stop list shipped with
  the integration: it is sent nowhere. The stops you watch, and those found
  near your home, are asked to Transitous (their number, or their position):
  that service can therefore tell the area.
- Stop list and real time: **Stichting OpenGeo (OVapi)**, public domain
  dedication [CC0 1.0](https://gtfs.openov.nl/LICENSE.TXT). The data comes "as
  is", without any guarantee.
- Timetable: [Transitous](https://transitous.org/sources/), from the same open
  data and from OpenStreetMap,
  [© OpenStreetMap contributors](https://www.openstreetmap.org/copyright)
  (ODbL).
- The names and logos of the transport operators are or may be trademarks of
  their owners. This integration is unofficial and uses no logo.
- Integration code: Apache 2.0 licence.
