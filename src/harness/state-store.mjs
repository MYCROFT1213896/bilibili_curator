import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { createEmptyFeedbackState, normalizeFeedbackState } from "../recommendation-core/recommender.mjs";
import { applyFeedbackToProfile } from "../user-memory/feedback-applier.mjs";
import { updateProfile } from "../user-memory/profile-store.mjs";

export async function loadFeedbackState(path, profileId) {
  try {
    return {
      state: normalizeFeedbackState(JSON.parse(await readFile(path, "utf8")), profileId),
      degraded: false,
      warning: null
    };
  } catch (error) {
    if (error.code === "ENOENT") return { state: createEmptyFeedbackState(profileId), degraded: false, warning: null };
    return {
      state: createEmptyFeedbackState(profileId),
      degraded: true,
      warning: `反馈状态不可用，已降级为空状态：${error.message}`
    };
  }
}

export async function saveFeedbackState(path, state) {
  const temporaryPath = `${path}.${process.pid}.tmp`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    await writeFile(temporaryPath, `${JSON.stringify(normalizeFeedbackState(state), null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temporaryPath, path);
  } catch (error) {
    await unlink(temporaryPath).catch(() => {});
    throw error;
  }
}

export async function syncFeedbackToProfile(profilePath, profileId, feedbackState, options = {}) {
  return updateProfile(profilePath, profileId, (profile) => applyFeedbackToProfile(profile, feedbackState, options).profile);
}

export function applyHarnessStateEventOnce(state, eventId, updater) {
  const normalized = normalizeFeedbackState(state);
  if (normalized.applied_harness_event_ids.includes(eventId)) {
    return { state: normalized, applied: false };
  }
  const next = normalizeFeedbackState(updater(normalized));
  next.applied_harness_event_ids = [...new Set([...next.applied_harness_event_ids, eventId])].slice(-5000);
  return { state: next, applied: true };
}
