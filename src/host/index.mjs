import { HostFeedbackLedger } from "./feedback-ledger.mjs";
import { HostSettingsStore } from "./settings-store.mjs";
import { HostStateStore } from "./state-store.mjs";

export { HostError, hostError, toPublicHostError } from "./errors.mjs";
export {
  HOST_FEEDBACK_ACTIONS,
  HOST_FEEDBACK_SCHEMA_VERSION,
  HostFeedbackLedger
} from "./feedback-ledger.mjs";
export { runHostDoctor } from "./doctor.mjs";
export {
  DELETE_SETTINGS_CONFIRMATION,
  HOST_SETTINGS_SCHEMA_VERSION,
  HostSettingsStore
} from "./settings-store.mjs";
export {
  HOST_RECORD_SCHEMA_VERSION,
  HOST_STATE_DIRECTORIES,
  HOST_STATE_VERSION,
  HostStateStore,
  checksumValue,
  stableStringify
} from "./state-store.mjs";

export function createHostFoundation(rootDirectory, options = {}) {
  const stateStore = new HostStateStore(rootDirectory, options);
  return {
    stateStore,
    settings: new HostSettingsStore(stateStore, options),
    feedback: new HostFeedbackLedger(stateStore, options)
  };
}
