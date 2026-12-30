# Third-party notices

Dutch Transit for Gladys (gladys-dutch-transit)
Copyright 2026 the gladys-dutch-transit contributors, Apache License 2.0
(see LICENSE).

## Code

This product includes software adapted from:

- gladys-transport-commun-lyonnais
  (https://github.com/prohand/gladys-transport-commun-lyonnais), licensed
  under the Apache License 2.0: src/devices/pollSchedule.js, stateCache.js,
  readings.js, featureRange.js, publish.js, refreshLoop.js, and the
  structure of index.js, src/devices/index.js, src/scenes/ and src/widgets/.
- integration-template-js
  (https://github.com/GladysAssistant/integration-template-js), licensed
  under the Apache License 2.0: the GitHub workflows, the release script, the
  Dockerfile and the lint configuration.
- gladys-adelaide-metro (https://github.com/LM1LC3N7/gladys-adelaide-metro),
  gladys-krakow-transit (https://github.com/LM1LC3N7/gladys-krakow-transit) and
  their sister integrations, licensed under the Apache License 2.0: the rest of
  the shared code.

The only runtime dependency, @gladysassistant/integration-sdk, is licensed
under the Apache License 2.0.

## Data

This product includes data derived from the national static GTFS of the
Netherlands (gtfs/stops.json): the national number, name, position and
stop_ids of each stop.

Source: Stichting OpenGeo (OVapi), https://gtfs.ovapi.nl/nl/.

Licence: CC0 1.0 Universal, https://gtfs.openov.nl/LICENSE.TXT

The data are provided "as is", without warranty. Their use here does not imply
that Stichting OpenGeo or any transport operator participates in, sponsors,
approves or endorses this software.

Data sources read at run time (not distributed with this software):

- the national GTFS-Realtime TripUpdates feed
  (https://gtfs.ovapi.nl/nl/tripUpdates.pb), under the same licence;
- Transitous (https://transitous.org/sources/), community routing service
  built on the same timetables and OpenStreetMap (© OpenStreetMap
  contributors, ODbL).

## Trademarks

The names and logos of the Dutch transport operators (among them GVB, RET,
HTM, NS, Arriva, Connexxion, Keolis, Qbuzz, EBS and Transdev) are or may be
trademarks of their owners. This integration is unofficial, represents none of
them, and is not affiliated with nor endorsed by them. No logo is used, and
these names name nothing the integration shows.
