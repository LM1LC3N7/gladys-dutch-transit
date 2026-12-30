// -----------------------------------------------------------------------------
// Device type: STOP
//
// One device per stop the user watches (typed in the configuration, suggested
// near the house, or created from an earlier suggestion). Read-only, ticked
// every minute: the countdowns are computed again from the last read of the
// national feed, which itself is only read once per `departures_poll_frequency`
// for all the stops together (src/api/realtime.js). The times of the feed are
// absolute, so a feed read every two minutes still gives countdowns that move
// every minute, at no request.
//
// Features, for each of the N next departures (N = `max_departures`):
//   - "Departure n"        : minutes to wait     (duration sensor)
//   - "Departure n route"  : "24"                (text sensor)
// plus one "Next departures" text feature summarizing the board
// ("24 3 min · 24 11 min · 4 ~14 min"), handy for a dashboard tile or a chat
// answer. "~": a time of the timetable, the vehicle not being tracked yet.
//
// None of them keeps an history, and the states that did not move are not even
// published (see stateCache.js): a countdown re-read every minute is the one
// value whose past is worth nothing and whose storage cost is the highest.
// -----------------------------------------------------------------------------

import {
  createLogger,
  DEVICE_FEATURE_CATEGORIES,
  DEVICE_FEATURE_TYPES,
  DEVICE_FEATURE_UNITS,
} from '@gladysassistant/integration-sdk';
import { gladysPollFrequency, stopPlatformId } from '../config.js';
import { TEXT_FEATURE_RANGE } from './featureRange.js';
import { changedStates } from './stateCache.js';
import { publishDeviceStates } from './publish.js';
import { fetchBoard, RealtimeApiError } from '../api/realtime.js';
import { stopByCode } from '../api/stops.js';
import { NETWORK } from '../network.js';

export const DEVICE_TYPE = 'transit-stop';

const logger = createLogger({ name: DEVICE_TYPE });

/** How often the countdowns are computed again: the slowest tick of Gladys. */
export const COUNTDOWN_SECONDS = 60;

// The countdown of "no departure": a sentinel rather than an empty value.
export const NO_DEPARTURE_MINUTES = 999;

/** Feature key of the n-th departure countdown (n starts at 1). */
export const departureFeatureKey = (rank) => `departure_${rank}`;
/** Feature key of the n-th departure route. */
export const departureRouteFeatureKey = (rank) => `departure_${rank}_route`;
export const SUMMARY_FEATURE = 'departures';

const LABELS = {
  en: {
    departure: (rank) => (rank === 1 ? 'Next departure' : `Departure ${rank}`),
    route: (rank) => (rank === 1 ? 'Next departure route' : `Departure ${rank} route`),
    summary: 'Next departures',
    none: 'No upcoming departure',
    incomplete: ' (list incomplete)',
    stop: 'stop',
  },
  fr: {
    departure: (rank) => (rank === 1 ? 'Prochain passage' : `Passage ${rank}`),
    route: (rank) => (rank === 1 ? 'Ligne du prochain passage' : `Ligne du passage ${rank}`),
    summary: 'Prochains passages',
    none: 'Aucun passage à venir',
    incomplete: ' (liste incomplète)',
    stop: 'arrêt',
  },
};

/**
 * One-line board: "24 3 min · 24 11 min · 4 ~14 min". A scheduled time (a
 * vehicle not tracked yet) carries a "~". A board missing a part of the
 * timetable says so: another departure may come before these.
 * @param {{ route: string, minutes: number, realtime?: boolean }[]} departures
 * @param {string} language
 * @param {boolean} [incomplete]
 */
export function formatSummary(departures, language = 'fr', incomplete = false) {
  if (departures.length === 0) {
    return LABELS[language].none;
  }
  const board = departures
    .map((departure) =>
      `${departure.route} ${departure.realtime === false ? '~' : ''}${departure.minutes} min`.trim(),
    )
    .join(' · ');
  return incomplete ? `${board}${LABELS[language].incomplete}` : board;
}

/** What every stop device name starts with, to find them in a list of devices. */
export const NAME_PREFIX = NETWORK.stopPrefix;

/**
 * Device name when the user did not give one: the network prefix then the
 * place as people know it — the label of a suggestion, else the stop name of
 * the stop table, else the stop code — plus the route filter. A name the user
 * typed is theirs, and published untouched.
 * @param {{ id: string, routes: string[], name: string | null, label?: string }} stop
 * @param {string} language
 */
export function deviceName(stop, language) {
  if (stop.name) {
    return stop.name;
  }
  if (stop.label) {
    return `${NAME_PREFIX}${stop.label}`;
  }
  const routes = stop.routes.length > 0 ? ` (${stop.routes.join(', ')})` : '';
  const known = stopByCode(stop.id)?.name;
  return `${NAME_PREFIX}${known || `${LABELS[language].stop} ${stop.id}`}${routes}`;
}

/** The summary of a stop whose source has not answered for a while. */
export const NO_DATA_SUMMARY = {
  en: 'No data right now: departures unknown.',
  fr: 'Pas de données pour l’instant : passages inconnus.',
};

const UNKNOWN_STOP_MESSAGE = (code) => ({
  en: `Stop ${code} is not in the national stop list: look its number up with “Find a stop” in the configuration.`,
  fr: `L’arrêt ${code} n’est pas dans la liste nationale des arrêts : retrouvez son numéro avec « Chercher un arrêt » dans la configuration.`,
});

/**
 * The blueprint of one watched stop. Built per configured entry (see
 * src/devices/index.js), because how many stops exist is a user decision.
 *
 * @param {{ id: string, routes: string[], name: string | null }} stop
 */
export function createStopBlueprint(stop) {
  // The route filter is part of the platform id: watching the same stop twice
  // with two different filters must yield two distinct devices.
  const platformId = stopPlatformId(stop);

  return {
    key: `${DEVICE_TYPE}:${platformId}`,
    type: DEVICE_TYPE,
    stop,

    deviceExternalId(gladys) {
      return gladys.externalIds(DEVICE_TYPE, platformId).device;
    },

    pollIntervalMs() {
      return COUNTDOWN_SECONDS * 1000;
    },

    buildDevice(gladys, config) {
      const ids = gladys.externalIds(DEVICE_TYPE, platformId);
      const labels = LABELS[config.language];
      const features = [];

      for (let rank = 1; rank <= config.max_departures; rank += 1) {
        features.push({
          name: labels.departure(rank),
          external_id: ids.feature(departureFeatureKey(rank)),
          category: DEVICE_FEATURE_CATEGORIES.DURATION,
          type: DEVICE_FEATURE_TYPES.DURATION.INTEGER,
          unit: DEVICE_FEATURE_UNITS.MINUTES,
          min: 0,
          max: NO_DEPARTURE_MINUTES,
          read_only: true,
          has_feedback: false,
          // A countdown re-read every minute: its history is the shape of
          // every timetable, and would write thousands of rows a day.
          keep_history: false,
        });
        features.push({
          name: labels.route(rank),
          external_id: ids.feature(departureRouteFeatureKey(rank)),
          category: DEVICE_FEATURE_CATEGORIES.TEXT,
          type: DEVICE_FEATURE_TYPES.TEXT.TEXT,
          ...TEXT_FEATURE_RANGE,
          read_only: true,
          has_feedback: false,
          keep_history: false,
        });
      }

      features.push({
        name: labels.summary,
        external_id: ids.feature(SUMMARY_FEATURE),
        category: DEVICE_FEATURE_CATEGORIES.TEXT,
        type: DEVICE_FEATURE_TYPES.TEXT.TEXT,
        ...TEXT_FEATURE_RANGE,
        read_only: true,
        has_feedback: false,
        keep_history: false,
      });

      return {
        name: deviceName(stop, config.language),
        external_id: ids.device,
        // Gladys calls onPoll at this interval, in milliseconds, and only
        // accepts the values its own scheduler knows. The configured refresh
        // interval is the one of the feed (src/api/realtime.js).
        poll_frequency: gladysPollFrequency(COUNTDOWN_SECONDS),
        // `should_poll` is what actually schedules the device: the core only
        // inserts it in its poll scheduler when the flag is set at creation.
        should_poll: true,
        params: [
          { name: 'stop_code', value: stop.id },
          { name: 'routes', value: stop.routes.join(',') },
        ],
        features,
      };
    },

    /**
     * The upcoming departures of the stop, soonest first, route filter
     * applied (`{ departures, incomplete }`). Shared by the poll, the dashboard widget and the scene action,
     * so the three always agree on what "the next bus" is.
     */
    read(config) {
      if (!stopByCode(stop.id)) {
        return Promise.reject(
          new RealtimeApiError(`Unknown stop ${stop.id}`, {
            userMessage: UNKNOWN_STOP_MESSAGE(stop.id),
          }),
        );
      }
      return fetchBoard(config, stop);
    },

    /**
     * Nothing known: the "no departure" sentinel, no route, and a summary
     * saying the data is missing. Published once by an outage
     * (src/devices/outage.js), so a "2 min" from before it is not left on
     * screen.
     */
    outageStates(gladys, config) {
      const ids = gladys.externalIds(DEVICE_TYPE, platformId);
      const states = [
        {
          device_feature_external_id: ids.feature(SUMMARY_FEATURE),
          text: NO_DATA_SUMMARY[config.language],
        },
      ];
      for (let rank = 1; rank <= config.max_departures; rank += 1) {
        states.push({
          device_feature_external_id: ids.feature(departureFeatureKey(rank)),
          state: NO_DEPARTURE_MINUTES,
        });
        states.push({
          device_feature_external_id: ids.feature(departureRouteFeatureKey(rank)),
          text: '',
        });
      }
      return states;
    },

    async onPoll(gladys, config) {
      const ids = gladys.externalIds(DEVICE_TYPE, platformId);
      const reading = await this.read(config);
      const { departures, incomplete } = reading;

      logger.info(
        `Stop ${platformId}: ${departures.length} departure(s) upcoming${incomplete ? ', list incomplete' : ''}`,
      );

      const states = [
        {
          device_feature_external_id: ids.feature(SUMMARY_FEATURE),
          text: formatSummary(
            departures.slice(0, config.max_departures),
            config.language,
            incomplete,
          ),
        },
      ];

      for (let rank = 1; rank <= config.max_departures; rank += 1) {
        const departure = departures[rank - 1];
        states.push({
          device_feature_external_id: ids.feature(departureFeatureKey(rank)),
          // A sentinel rather than nothing: a stale "2 min" left over from the
          // last read would read as a bus that is never coming.
          state: departure
            ? Math.min(departure.minutes, NO_DEPARTURE_MINUTES)
            : NO_DEPARTURE_MINUTES,
        });
        states.push({
          device_feature_external_id: ids.feature(departureRouteFeatureKey(rank)),
          text: departure ? departure.route : '',
        });
      }

      const updates = changedStates(states);
      if (updates.length > 0) {
        await publishDeviceStates(gladys, ids.device, updates);
      }
      // The whole board, not the published slice: the scene triggers watch
      // every route of the stop (see src/scenes/triggers.js).
      return reading;
    },
  };
}
