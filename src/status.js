// -----------------------------------------------------------------------------
// The connection status shown in the Configuration screen of the integration.
//
// For somebody who is not technical, this line IS the user interface: it is
// the one place Gladys shows what the integration is doing. So it never says
// "connected" and stops there — it says what the user has to do next, in the
// order they have to do it:
//   1. nothing to show yet: locate the house in Gladys, or type a stop code;
//   2. devices waiting: open the Discovery tab and press "Add";
//   3. everything added: what is watched, and where the data comes from.
//
// Each message fits in a couple of lines of the Configuration screen.
// -----------------------------------------------------------------------------

import { buildBlueprints, buildDiscoveredDevices } from './devices/index.js';
import { outageOf } from './devices/outage.js';
import { trackingLost } from './devices/tracking.js';
import { getSuggestions } from './devices/suggestions.js';
import { NETWORK } from './network.js';

/** "3 arrêts", "1 stop". @param {number} count */
export function inventory(count) {
  const s = count > 1 ? 's' : '';
  return { en: `${count} stop${s}`, fr: `${count} arrêt${s}` };
}

const NOTHING_YET = {
  no_location: {
    en: 'To find the stops near you, set the address of your house in Gladys (Settings → Houses), then save this configuration again. Or type a stop code below.',
    fr: 'Pour trouver les arrêts près de chez vous, indiquez l’adresse de votre maison dans Gladys (Paramètres → Maisons), puis enregistrez à nouveau cette configuration. Ou tapez un code d’arrêt ci-dessous.',
  },
  no_house: {
    en: 'Gladys did not share the location of your house: type a stop code below, or reinstall the integration and accept the location access.',
    fr: 'Gladys n’a pas partagé la position de votre maison : tapez un code d’arrêt ci-dessous, ou réinstallez l’intégration en acceptant l’accès à la position.',
  },
  failed: {
    en: 'The stops near your house could not be looked up right now: save the configuration again in a few minutes, or type a stop code below.',
    fr: 'Les arrêts près de chez vous n’ont pas pu être cherchés : enregistrez à nouveau la configuration dans quelques minutes, ou tapez un code d’arrêt ci-dessous.',
  },
  disabled: {
    en: 'Nothing to watch yet: type a stop code below, or turn the suggestions near your house back on.',
    fr: 'Rien à surveiller : tapez un code d’arrêt ci-dessous, ou réactivez les suggestions près de chez vous.',
  },
};

/** What follows "Connected, but", or the stops still to add. */
const UNTRACKED = {
  en: `the real-time feed (${NETWORK.source}) names hardly any of the last departures of your stops: only scheduled times (~) are shown, without delays nor cancellations. Either these lines are not tracked, or the timetable and the feed no longer match: if it lasts, look for an update of the integration.`,
  fr: `le flux temps réel (${NETWORK.source}) ne nomme presque aucun des derniers passages de vos arrêts : seuls les horaires prévus (~) sont affichés, sans retards ni suppressions. Soit ces lignes ne sont pas suivies, soit les horaires et le flux ne correspondent plus : si cela dure, cherchez une mise à jour de l’intégration.`,
};

/**
 * What the status line says, and whether the integration counts as connected.
 *
 * @param {object} gladys
 * @param {ReturnType<import('./config.js').normalizeConfig>} config
 * @returns {{ connected: boolean, message: { en: string, fr: string } }}
 */
export function describeStatus(gladys, config) {
  const discovered = buildDiscoveredDevices(gladys, config);
  if (discovered.length === 0) {
    const reason = NOTHING_YET[getSuggestions().status] ?? NOTHING_YET.disabled;
    return { connected: false, message: reason };
  }

  const created = new Set((gladys.devices ?? []).map((device) => device.external_id));
  const waiting = discovered.filter((device) => !created.has(device.external_id));

  // Devices whose source has not answered for a while (src/devices/outage.js):
  // said first, and "connected" only while another created device still reads.
  const createdKeys = buildBlueprints(gladys, config)
    .filter((blueprint) => created.has(blueprint.deviceExternalId(gladys)))
    .map((blueprint) => blueprint.key);
  const outage = outageOf(createdKeys);
  // The credit of the source, also while another device is in outage.
  const credit = { en: ` ${NETWORK.attribution.en}`, fr: ` ${NETWORK.attribution.fr}` };
  if (outage.keys.length > 0) {
    const why = outage.userMessage ?? {
      en: `${NETWORK.source} is not answering right now.`,
      fr: `${NETWORK.source} ne répond pas pour l’instant.`,
    };
    const all = outage.keys.length === createdKeys.length;
    return {
      connected: !all,
      message: {
        en: `${why.en} ${all ? 'Every device shows' : `${outage.keys.length} device(s) show`} 999 until the next good read.${all ? '' : credit.en}`,
        fr: `${why.fr} ${all ? 'Tous les appareils affichent' : `${outage.keys.length} appareil(s) affiche(nt)`} 999 jusqu’à la prochaine bonne lecture.${all ? '' : credit.fr}`,
      },
    };
  }

  // What is left to do comes first, whatever else there is to say.
  if (waiting.length > 0) {
    const what = inventory(waiting.length);
    const but = trackingLost()
      ? { en: ` However, ${UNTRACKED.en}`, fr: ` Mais ${UNTRACKED.fr}` }
      : { en: '', fr: '' };
    return {
      connected: true,
      message: {
        en: `Ready: ${what.en} to add. Open the “Discover” tab of this integration and press “Add”.${but.en}`,
        fr: `Prêt : ${what.fr} à ajouter. Ouvrez l’onglet « Découverte » de cette intégration et cliquez sur « Ajouter ».${but.fr}`,
      },
    };
  }

  if (trackingLost()) {
    return {
      connected: true,
      message: {
        en: `Connected, but ${UNTRACKED.en}`,
        fr: `Connecté, mais ${UNTRACKED.fr}`,
      },
    };
  }

  const what = inventory(discovered.length);
  return {
    connected: true,
    message: {
      en: `Connected. Watching ${what.en}.${credit.en}`,
      fr: `Connecté. Surveille ${what.fr}.${credit.fr}`,
    },
  };
}
