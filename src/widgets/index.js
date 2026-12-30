// -----------------------------------------------------------------------------
// Dashboard widgets (manifest `widgets`, Gladys >= 5.1.0).
//
// The devices already put every value on the dashboard, one feature per tile,
// and that is exactly what a departure board is bad at. A widget is a card
// the integration composes itself: the board of a stop, soonest first.
//
// Each card reads through the same `read` as the poll, and takes the poll's
// last reading while it is younger than the card's own lifetime on the
// dashboard (src/devices/readings.js): a dashboard left open on a tablet must
// not read the source for nothing.
//
// Nothing here throws at the dashboard. A device of the wrong kind, a device
// removed from the watch lists or an API that is down all render as a card
// saying so — an empty or failed widget tells the user nothing.
// -----------------------------------------------------------------------------

import {
  createLogger,
  WIDGET_COLORS,
  WIDGET_TEXT_VARIANTS,
} from '@gladysassistant/integration-sdk';
import { DeviceSelectionError, deviceName, findSelectedBlueprint } from '../devices/index.js';
import { sharedReading } from '../devices/readings.js';
import { DEVICE_TYPE as STOP_TYPE } from '../devices/stop.js';

const logger = createLogger({ name: 'widgets' });

/** Keys of the `widgets` declared in the manifest. Never rename one. */
export const WIDGET_KEYS = {
  DEPARTURES: 'departures',
};

// How long the core may serve a card before pulling it again.
const TTL_SECONDS = {
  [WIDGET_KEYS.DEPARTURES]: 30,
};

// The core waits 15 s for a widget, then shows "data unavailable" until the
// dashboard is reloaded. Past this deadline the card says it is loading, and
// the read keeps going: it is remembered, so the re-pull finds it.
export const PULL_DEADLINE_MS = 9000;
const LOADING_TTL_SECONDS = 15;

// The core caps a status list at ten rows, and a card is read at a glance.
const BOARD_ROWS = 8;
// The content budget of the widget contract (see the SDK's
// validateWidgetContent): a body text holds 300 characters, a heading 40.
const BODY_MAX = 300;
const HEADING_MAX = 40;

const { NEUTRAL, SUCCESS, WARNING } = WIDGET_COLORS;

/** Cut a text to a budget, with an ellipsis when it was longer. */
export function truncate(text, max) {
  const value = String(text ?? '');
  return value.length <= max ? value : `${value.slice(0, max - 1).trimEnd()}…`;
}

/**
 * Settle with the promise, or with null once the deadline passed.
 * @param {Promise<object>} promise
 * @param {number} deadlineMs
 * @returns {Promise<object|null>}
 */
function withDeadline(promise, deadlineMs) {
  promise.catch((err) => logger.debug(`Widget read failed after the deadline: ${err.message}`));
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), deadlineMs);
    timer.unref?.();
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** A one-paragraph card, for everything that is not data. */
function messageContent(ttlSeconds, message) {
  return {
    ttl_seconds: ttlSeconds,
    components: [{ type: 'text', variant: WIDGET_TEXT_VARIANTS.BODY, text: message }],
  };
}

const heading = (name) => ({
  type: 'text',
  variant: WIDGET_TEXT_VARIANTS.HEADING,
  text: truncate(name, HEADING_MAX),
});

/**
 * The countdown of one departure as the board displays it: "~" marks a time
 * of the timetable.
 * @param {{ minutes: number, realtime?: boolean }} departure
 */
function formatMinutes({ minutes, realtime }) {
  const mark = realtime === false ? '~' : '';
  if (minutes > 0) return `${mark}${minutes} min`;
  return mark ? { en: '~ Now', fr: '~ Maintenant' } : { en: 'Now', fr: 'À l’arrêt' };
}

/** @param {{ delaySeconds?: number, realtime?: boolean }} departure */
function departureColor({ delaySeconds = 0, realtime }) {
  if (realtime === false) return NEUTRAL;
  // More than five minutes late is worth a glance before leaving.
  return delaySeconds > 300 ? WARNING : SUCCESS;
}

/**
 * The card of a stop: the next departure as a tile, the board below.
 *
 * @param {string} name
 * @param {{ route: string, minutes: number, delaySeconds?: number,
 *   realtime?: boolean }[]} departures
 * @param {boolean} [incomplete] a part of the timetable could not be read
 */
export function departuresContent(name, departures, incomplete = false) {
  const components = [heading(name)];
  const board = departures.slice(0, BOARD_ROWS);
  const [next] = board;
  if (!next) {
    components.push({
      type: 'text',
      variant: WIDGET_TEXT_VARIANTS.BODY,
      text: { en: 'No upcoming departure.', fr: 'Aucun passage à venir.' },
    });
    return { ttl_seconds: TTL_SECONDS[WIDGET_KEYS.DEPARTURES], components };
  }

  components.push({
    type: 'value',
    value: next.minutes,
    unit: 'min',
    label: routeLabel(next, 24),
    icon: 'clock',
    color: next.realtime === false ? NEUTRAL : SUCCESS,
  });
  components.push({
    type: 'status',
    items: board.map((departure) => ({
      label: routeLabel(departure, 40),
      value: formatMinutes(departure),
      color: departureColor(departure),
    })),
  });
  if (incomplete) {
    components.push({
      type: 'text',
      variant: WIDGET_TEXT_VARIANTS.CAPTION,
      text: {
        en: 'List incomplete: a part of the timetable could not be read.',
        fr: 'Liste incomplète : une partie des horaires n’a pas pu être lue.',
      },
    });
  }
  if (board.some((departure) => departure.realtime === false)) {
    components.push({
      type: 'text',
      variant: WIDGET_TEXT_VARIANTS.CAPTION,
      text: { en: '~ scheduled time, not tracked yet.', fr: '~ horaire prévu, pas encore suivi.' },
    });
  }
  return { ttl_seconds: TTL_SECONDS[WIDGET_KEYS.DEPARTURES], components };
}

/**
 * "Route 24 → Frederiksplein": the route, and where it goes when the source said so.
 * @param {{ route: string, headsign?: string }} departure
 * @param {number} max the budget of the component
 */
function routeLabel(departure, max) {
  const direction = departure.headsign ? ` → ${departure.headsign}` : '';
  if (!departure.route) {
    return {
      en: truncate(`Departure${direction}`, max),
      fr: truncate(`Passage${direction}`, max),
    };
  }
  return {
    en: truncate(`Route ${departure.route}${direction}`, max),
    fr: truncate(`Ligne ${departure.route}${direction}`, max),
  };
}

/** The poll's last reading when fresh enough, else one shared read. */
function latestReading(blueprint, config, widgetKey) {
  return sharedReading(blueprint, config, { maxAgeMs: TTL_SECONDS[widgetKey] * 1000 });
}

const HANDLERS = {
  async [WIDGET_KEYS.DEPARTURES](gladys, { settings, config }) {
    const blueprint = findSelectedBlueprint(gladys, settings.stop, config, STOP_TYPE);
    const { departures, incomplete } = await latestReading(
      blueprint,
      config,
      WIDGET_KEYS.DEPARTURES,
    );
    return departuresContent(deviceName(gladys, blueprint, config), departures, incomplete);
  },
};

/**
 * Handlers of the widgets, by key, with every failure turned into a card that
 * says what is wrong.
 */
export const WIDGETS = Object.fromEntries(
  Object.entries(HANDLERS).map(([key, handler]) => [
    key,
    async (gladys, context, { deadlineMs = PULL_DEADLINE_MS } = {}) => {
      try {
        const content = await withDeadline(handler(gladys, context), deadlineMs);
        if (content === null) {
          logger.info(`Widget ${key}: no answer within ${deadlineMs} ms, serving a loading card`);
          return messageContent(LOADING_TTL_SECONDS, {
            en: 'Reading the data, this takes longer than usual…',
            fr: 'Lecture des données, plus longue que d’habitude…',
          });
        }
        return content;
      } catch (err) {
        if (err instanceof DeviceSelectionError) {
          return messageContent(TTL_SECONDS[key], err.userMessage);
        }
        if (err?.userMessage) {
          logger.warn(`Widget ${key} failed: ${err.message}`);
          return messageContent(TTL_SECONDS[key], err.userMessage);
        }
        logger.warn(`Widget ${key} failed: ${err.message}`);
        return messageContent(TTL_SECONDS[key], {
          en: truncate(`The data could not be read right now (${err.message}).`, BODY_MAX),
          fr: truncate(
            `Les données n’ont pas pu être lues pour l’instant (${err.message}).`,
            BODY_MAX,
          ),
        });
      }
    },
  ]),
);
