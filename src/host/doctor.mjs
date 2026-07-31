import {
  buildMinimalProfileFacts,
  minimalProfileJsonSchema
} from "../profile-minimal/index.mjs";
import {
  ELIGIBILITY_MODES,
  evaluateEligibility
} from "../recommendation-core/eligibility.mjs";
import { HOST_STATE_VERSION } from "./state-store.mjs";

export async function runHostDoctor(foundation) {
  const initialized = await foundation.stateStore.initialize();
  const permissions = await foundation.stateStore.inspectPermissions();
  const settings = await foundation.settings.inspect();
  const feedback = await foundation.feedback.inspect();
  const profileSchema = minimalProfileJsonSchema();
  const capabilities = {
    minimal_profile: typeof buildMinimalProfileFacts === "function"
      && profileSchema?.properties?.schema_version?.const === "minimal-profile.v1",
    eligibility_core: typeof evaluateEligibility === "function"
      && ELIGIBILITY_MODES.REALTIME_HARD === "realtime-hard-v2",
    behavior_store: typeof foundation.behavior.importIncrement === "function",
    profile_lifecycle: typeof foundation.profile.prepare === "function"
      && typeof foundation.profile.resolve === "function",
    scene_lifecycle: typeof foundation.scene.prepare === "function"
      && typeof foundation.scene.resolve === "function",
    content_lifecycle: typeof foundation.content.refresh === "function"
      && typeof foundation.content.getActiveRecord === "function",
    realtime_selection: typeof foundation.recommend.prepare === "function"
      && typeof foundation.recommend.resolve === "function",
    daily_queue: typeof foundation.queue.prepare === "function"
      && typeof foundation.queue.resolve === "function"
      && typeof foundation.queue.publish === "function"
      && typeof foundation.queue.claim === "function",
    daily_maintenance: typeof foundation.maintenance.daily === "function",
    settings_ledger: typeof foundation.settings.update === "function",
    feedback_ledger: typeof foundation.feedback.record === "function"
  };
  const passed = permissions.passed && Object.values(capabilities).every(Boolean);
  return {
    schema_version: "host-doctor.v1",
    status: passed ? "ready_022e" : "degraded",
    state_version: HOST_STATE_VERSION,
    state_created: initialized.created,
    permissions,
    capabilities,
    settings,
    feedback,
    queue: await foundation.queue.inspect(),
    maintenance: await foundation.maintenance.inspect()
  };
}
