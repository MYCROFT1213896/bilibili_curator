import { HostBehaviorStore } from "./behavior-store.mjs";
import { HostContentStore } from "./content-store.mjs";
import { HostFeedbackLedger } from "./feedback-ledger.mjs";
import { HostMaintenanceStore } from "./maintenance-store.mjs";
import { HostProfileStore } from "./profile-store.mjs";
import { HostPublicContentCollector } from "./public-content-collector.mjs";
import { HostQueueStore } from "./queue-store.mjs";
import { HostRecommendStore } from "./recommend-store.mjs";
import { HostSceneStore } from "./scene-store.mjs";
import { HostSettingsStore } from "./settings-store.mjs";
import { HostStateStore } from "./state-store.mjs";

export {
  HOST_CONTENT_POOL_SCHEMA_VERSION,
  HOST_CONTENT_SOURCE_KINDS,
  HOST_CONTENT_STAGING_SCHEMA_VERSION,
  HostContentStore
} from "./content-store.mjs";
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
  HOST_MAINTENANCE_MAX_ATTEMPTS,
  HOST_MAINTENANCE_SCHEMA_VERSION,
  HostMaintenanceStore
} from "./maintenance-store.mjs";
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
  HOST_CANDIDATE_LIMIT,
  HOST_CANDIDATE_SNAPSHOT_SCHEMA_VERSION,
  HOST_FINAL_SELECTION_PROMPT_VERSION,
  HOST_RECOMMEND_ATTEMPTS_SCHEMA_VERSION,
  HOST_RECOMMEND_MAX_ATTEMPTS,
  HOST_RECOMMEND_PENDING_SCHEMA_VERSION,
  HOST_RECOMMEND_RESOLUTION_SCHEMA_VERSION,
  HostRecommendStore
} from "./recommend-store.mjs";
export {
  HOST_QUEUE_ACTIVE_SCHEMA_VERSION,
  HOST_QUEUE_CLAIM_JOURNAL_SCHEMA_VERSION,
  HOST_QUEUE_CLAIM_SCHEMA_VERSION,
  HOST_QUEUE_DEFAULT_DEPTH,
  HOST_QUEUE_DRAFT_SCHEMA_VERSION,
  HOST_QUEUE_GENERATION_SCHEMA_VERSION,
  HOST_QUEUE_MAX_DEPTH,
  HOST_QUEUE_MIN_DEPTH,
  HOST_QUEUE_PREPARE_SCHEMA_VERSION,
  HOST_QUEUE_PROMPT_VERSION,
  HOST_QUEUE_SELECTION_SCHEMA_VERSION,
  HOST_QUEUE_TOMBSTONE_SCHEMA_VERSION,
  QUEUE_SELECTION_SCHEMA,
  HostQueueStore
} from "./queue-store.mjs";
export {
  HOST_PUBLIC_COLLECTION_DEFAULT_LIMIT,
  HOST_PUBLIC_COLLECTION_SCHEMA_VERSION,
  HostPublicContentCollector
} from "./public-content-collector.mjs";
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
  const scene = new HostSceneStore(stateStore, profile, options);
  const settings = new HostSettingsStore(stateStore, options);
  const feedback = new HostFeedbackLedger(stateStore, options);
  const content = new HostContentStore(stateStore, options);
  const recommend = new HostRecommendStore({
    stateStore,
    profileStore: profile,
    sceneStore: scene,
    contentStore: content,
    settingsStore: settings,
    feedbackLedger: feedback
  }, options);
  const queue = new HostQueueStore({
    stateStore,
    profileStore: profile,
    sceneStore: scene,
    contentStore: content,
    settingsStore: settings,
    feedbackLedger: feedback,
    recommendStore: recommend
  }, options);
  const publicContentCollector = options.publicContentCollector
    ?? new HostPublicContentCollector(options);
  const maintenance = new HostMaintenanceStore({
    stateStore,
    behaviorStore: behavior,
    profileStore: profile,
    sceneStore: scene,
    contentStore: content,
    queueStore: queue,
    contentCollector: publicContentCollector
  }, options);
  return {
    stateStore,
    behavior,
    profile,
    scene,
    content,
    settings,
    feedback,
    recommend,
    queue,
    maintenance
  };
}
