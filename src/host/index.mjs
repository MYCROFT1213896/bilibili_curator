import { HostBehaviorStore } from "./behavior-store.mjs";
import { HostFeedbackLedger } from "./feedback-ledger.mjs";
import { HostProfileStore } from "./profile-store.mjs";
import { HostSceneStore } from "./scene-store.mjs";
import { HostSettingsStore } from "./settings-store.mjs";
import { HostStateStore } from "./state-store.mjs";

export {
  HOST_BEHAVIOR_SCHEMA_VERSION,
  HOST_BEHAVIOR_SOURCE_KINDS,
  HostBehaviorStore
} from "./behavior-store.mjs";
export { HostError, hostError, toPublicHostError } from "./errors.mjs";
export {
  HOST_FEEDBACK_ACTIONS,
  HOST_FEEDBACK_SCHEMA_VERSION,
  HostFeedbackLedger
} from "./feedback-ledger.mjs";
export { runHostDoctor } from "./doctor.mjs";
export {
  DELETE_PROFILE_CONFIRMATION,
  HOST_PROFILE_PREPARE_SCHEMA_VERSION,
  HOST_PROFILE_PROMPT_VERSION,
  HOST_PROFILE_PROPOSAL_SCHEMA_VERSION,
  HOST_PROFILE_SCHEMA_VERSION,
  HostProfileStore,
  profileProposalJsonSchema
} from "./profile-store.mjs";
export {
  HOST_PRESET_SCENE_SCHEMA_VERSION,
  HOST_SCENE_PREPARE_SCHEMA_VERSION,
  HOST_SCENE_SELECTION_SCHEMA_VERSION,
  SAVE_PRESET_CONFIRMATION,
  HostSceneStore
} from "./scene-store.mjs";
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
  const behavior = new HostBehaviorStore(stateStore, options);
  const profile = new HostProfileStore(stateStore, behavior, options);
  return {
    stateStore,
    behavior,
    profile,
    scene: new HostSceneStore(stateStore, profile, options),
    settings: new HostSettingsStore(stateStore, options),
    feedback: new HostFeedbackLedger(stateStore, options)
  };
}
