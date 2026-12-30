// -----------------------------------------------------------------------------
// The transit network this integration serves: the city and regional buses,
// trams, metros and public transport ferries of the Netherlands, as published
// in open data (GTFS and GTFS-Realtime) for the whole country in one place,
// under CC0 1.0, by Stichting OpenGeo.
//
// Everything that names the network or its feeds lives here, so the rest of
// the code reads "the network", "the feed".
//
// Two rules of the source shape the integration (README of gtfs.ovapi.nl):
//   - never represent, nor impersonate, a transport operator: no operator
//     brand is a name the integration shows (store name, device names,
//     messages). They are only written in the trademark notice of the docs;
//   - identify the program in the User-Agent, accept gzip, send conditional
//     requests (src/api/http.js, src/api/realtime.js).
// -----------------------------------------------------------------------------

/** The open server: no key, no account, HTTPS. */
const FEEDS = 'https://gtfs.ovapi.nl/nl';

/** The time zone of the network (the docs, the tests around midnight). */
export const TIME_ZONE = 'Europe/Amsterdam';

/** The scheme of the national quay numbers in `stop_ifopt` ("NL:Q:30005050"). */
const QUAY = /^NL:Q:(\d{8})$/;

/**
 * The stop code of a row of stops.txt: its national quay number, 8 digits, or
 * null for a row that is not a quay (a station, a train platform numbered
 * `IFF:…`, a stop abroad without a Dutch number).
 *
 * The stop_ids of the GTFS are numbered anew over time (one quay may even
 * have two at once); the quay number belongs to the quay. It is therefore the
 * code the user types and the devices are keyed on, forever.
 * @param {Record<string, string>} row
 * @returns {string | null}
 */
export function quayOf(row) {
  return QUAY.exec(String(row?.stop_ifopt ?? '').trim())?.[1] ?? null;
}

/** The longest platform mark shown behind a stop name ("A", "12", "Spoor 3"). */
const MAX_PLATFORM = 8;

/**
 * The name of a quay: the name of the stop, then its platform mark when there
 * is one ("Utrecht, CS Jaarbeurszijde" + "C4" → "… (C4)"): the quays of one
 * name are its directions.
 * @param {Record<string, string>} row a row of stops.txt
 */
export function stopNameOf(row) {
  const tidy = (value) =>
    String(value ?? '')
      .replace(/\s+/g, ' ')
      .trim();
  const name = tidy(row?.stop_name);
  const platform = tidy(row?.platform_code);
  return platform && platform.length <= MAX_PLATFORM ? `${name} (${platform})` : name;
}

export const NETWORK = {
  /** How the messages name the source of the data: its server, no operator. */
  source: 'gtfs.ovapi.nl',
  /** The device names start with it: "NL – Amsterdam, Dam (A)". */
  stopPrefix: 'NL – ',
  /** The language of the texts when the user did not choose one. */
  defaultLanguage: 'en',

  /**
   * The static GTFS of the country, 220 MB: never downloaded. Its server
   * answers HTTP Range requests, so `npm run update-stops` reads the central
   * directory at its end (64 KB) and stops.txt (1.6 MB) before a release. The
   * integration itself never reads it.
   */
  gtfs: {
    url: `${FEEDS}/gtfs-nl.zip`,
    // The licence of the data; written into gtfs/stops.json.
    termsUrl: 'https://gtfs.openov.nl/LICENSE.TXT',
    termsName: 'CC0 1.0',
  },

  /** Transitous ids are the GTFS ids behind this prefix: `nl-OpenOV_3979806`. */
  transitousPrefix: 'nl-OpenOV_',

  /**
   * The real time: one TripUpdates feed for the whole country, rebuilt every
   * minute. "At most once a minute" is the rule of the source for an
   * unconditional request; the integration never reads faster, and its
   * requests are conditional anyway.
   */
  realtime: {
    tripUpdatesUrl: `${FEEDS}/tripUpdates.pb`,
    minIntervalMs: 60_000,
  },

  /** The credit of the data (CC0 asks for none: given all the same). */
  attribution: {
    en: 'Data: Stichting OpenGeo (OVapi), CC0 1.0; timetable by Transitous.',
    fr: 'Données : Stichting OpenGeo (OVapi), CC0 1.0 ; horaires par Transitous.',
  },

  /** The search example of the "Find a stop" answers: a well-known stop. */
  examples: { search: 'Amsterdam, Dam' },
};
