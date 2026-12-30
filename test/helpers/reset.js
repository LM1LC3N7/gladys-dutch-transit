// -----------------------------------------------------------------------------
// Every module-level memory of the integration, forgotten (beforeEach).
// -----------------------------------------------------------------------------

import { resetRealtime } from '../../src/api/realtime.js';
import { clearTransitousCache } from '../../src/api/transitous.js';
import { clearOutages, setOutageListener } from '../../src/devices/outage.js';
import { clearPollSchedule } from '../../src/devices/pollSchedule.js';
import { clearPublishReports } from '../../src/devices/publish.js';
import { clearReadings } from '../../src/devices/readings.js';
import { clearStateCache } from '../../src/devices/stateCache.js';
import { clearTracking, setTrackingListener } from '../../src/devices/tracking.js';
import { clearSuggestions } from '../../src/devices/suggestions.js';
import { clearSceneMemory } from '../../src/scenes/triggers.js';

/** The feed and the timetables read so far, forgotten. */
export function resetSources() {
  resetRealtime();
  clearTransitousCache();
}

export function resetAll() {
  resetSources();
  clearPollSchedule();
  clearStateCache();
  clearPublishReports();
  clearReadings();
  clearSceneMemory();
  clearOutages();
  clearSuggestions();
  setOutageListener(null);
  clearTracking();
  setTrackingListener(null);
}
