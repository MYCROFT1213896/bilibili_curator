import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ProfilePreviewStore,
  ProfileSettingsStore,
  applyReadyInsightOverlay
} from "../src/data-readiness/index.mjs";
import {
  countCharacters,
  generateProfileSummary,
  PROFILE_SUMMARY_MAX_CHARS
} from "../src/harness/profile-summary.mjs";
import { createBootstrapProfile } from "../src/profile-curator/index.mjs";
import { ProductionRuntime } from "../src/production-runtime/runtime.mjs";
import { createProfileSettingsServer } from "../tools/profile-settings-server.mjs";

const NOW = "2026-07-26T08:00:00.000Z";
const PROFILE_ID = "profile_settings_test";

test("自定义自然语言偏好私密保存并进入 Hermes 摘要，不转换为数字权重", async () => {
  const directory = await mkdtemp(join(tmpdir(), "task014-settings-"));
  const store = new ProfileSettingsStore(directory);
  const settings = await store.writeManualPreferences(
    PROFILE_ID,
    ["偏好 AI 影像创作的幕后工作流", "偏好 AI 影像创作的幕后工作流", "避免纯标题党"],
    { now: NOW }
  );
  assert.deepEqual(settings.manual_preferences, [
    "偏好 AI 影像创作的幕后工作流",
    "避免纯标题党"
  ]);
  assert.equal((await stat(store.pathFor(PROFILE_ID))).mode & 0o777, 0o600);

  const profile = applyReadyInsightOverlay(
    createBootstrapProfile(PROFILE_ID, { now: NOW }),
    readyPreview(),
    settings,
    { now: NOW }
  );
  const summary = generateProfileSummary(profile);
  assert.match(summary, /偏好 AI 影像创作的幕后工作流/);
  assert.match(summary, /这些原话优先于自动推断/);
  assert.match(summary, /不要据此推荐/);
  assert.match(summary, /数据边界/);
  assert.deepEqual(profile.long_term_weights.topics, {});
  assert.deepEqual(profile.short_term_weights.topics, {});
  assert.deepEqual(profile.manual_overrides.topics, {});
});

test("推荐型 overall_summary 优先装配，超过 400 字仍保留排除段和数据边界", () => {
  const preview = readyPreview();
  preview.insight.overall_summary = [
    `优先推荐：${"可信的深度工程实践、".repeat(9)}并优先选择结构清晰的案例复盘。`,
    `近期可试：${"相邻的创作幕后与工具更新、".repeat(7)}但不把时效热点升级为长期偏好。`,
    `不要据此推荐：${"短期刷屏、疑似自动播放、一次性问题或单一事件涉及的主题和创作者；".repeat(4)}`,
    `数据边界：${"当前没有直接场景事实，观察窗口只能说明窗口内偏好，不能证明终身兴趣；".repeat(3)}`
  ].join("");
  const profile = applyReadyInsightOverlay(
    createBootstrapProfile(PROFILE_ID, { now: NOW }),
    preview,
    null,
    { now: NOW }
  );
  const summary = generateProfileSummary(profile);
  assert.ok(countCharacters(summary) > 400);
  assert.ok(countCharacters(summary) <= PROFILE_SUMMARY_MAX_CHARS);
  assert.match(summary, /不要据此推荐/);
  assert.match(summary, /数据边界/);
  assert.match(summary, /[。！？!?；;]$/u, "摘要必须在完整句边界结束");
  assert.doesNotMatch(summary, /稳定兴趣兜底/, "overall_summary 存在时不应再重复拼接维度");
});

test("生产运行时可在内存挂载最新 ready 画像，正式画像文件保持不变", async () => {
  const root = await mkdtemp(join(tmpdir(), "task014-runtime-ready-"));
  const dataDirectory = join(root, "data");
  const stateDirectory = join(root, ".runtime", "production");
  await mkdir(dataDirectory, { recursive: true });
  const profilePath = join(dataDirectory, "user-profiles.json");
  const scenePath = join(dataDirectory, "scene-cards.json");
  const poolPath = join(dataDirectory, "content-pool.json");
  await writeFile(profilePath, "[]\n", "utf8");
  await writeFile(scenePath, "[]\n", "utf8");
  await writeFile(poolPath, `${JSON.stringify({
    schema_version: "1.0",
    generated_at: NOW,
    items: []
  })}\n`, "utf8");

  const previewStore = new ProfilePreviewStore(join(stateDirectory, "profile-previews"));
  const settingsStore = new ProfileSettingsStore(join(stateDirectory, "profile-settings"));
  await previewStore.write(readyPreview());
  await settingsStore.writeManualPreferences(PROFILE_ID, ["只在有把握时推荐"], { now: NOW });
  const runtime = new ProductionRuntime({
    rootDirectory: root,
    dataDirectory,
    stateDirectory,
    profilePath,
    scenePath,
    poolPath,
    profilePreviewStore: previewStore,
    profileSettingsStore: settingsStore,
    clock: () => new Date(NOW)
  });

  const context = await runtime.loadSourceContext(PROFILE_ID);
  assert.equal(context.formalProfile.profile_id, PROFILE_ID);
  assert.equal(context.profile.profile_metadata.active_insight_source, "ready_preview");
  assert.equal(context.profile.profile_metadata.initial_insight_dossier.batch_id, "behavior_ready_test");
  assert.deepEqual(context.profile.profile_metadata.manual_preferences, ["只在有把握时推荐"]);
  assert.equal(await readFile(profilePath, "utf8"), "[]\n");
});

test("画像设置页只监听本机并要求随机会话令牌，裁决默认折叠为高级入口", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "task014-settings-server-"));
  const previewStore = new ProfilePreviewStore(join(directory, "previews"));
  const settingsStore = new ProfileSettingsStore(join(directory, "settings"));
  await previewStore.write(readyPreview());
  let running;
  try {
    running = await createProfileSettingsServer({
      profileId: PROFILE_ID,
      runtimeDirectory: directory,
      previewStore,
      settingsStore,
      token: "test-session-token"
    });
  } catch (error) {
    if (error.code === "EPERM") {
      context.skip("当前测试沙箱禁止监听回环端口；非沙箱验收会运行完整访问保护测试");
      return;
    }
    throw error;
  }
  try {
    assert.equal(running.server.address().address, "127.0.0.1");
    const base = `http://127.0.0.1:${running.server.address().port}`;
    assert.equal((await fetch(`${base}/api/state`)).status, 403);

    const page = await fetch(`${base}/?token=test-session-token`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /画像已自动启用，无需审核/);
    assert.match(html, /<details class="card" id="advanced">/);

    const state = await fetch(`${base}/api/state`, {
      headers: { "x-profile-settings-token": "test-session-token" }
    });
    assert.equal(state.status, 200);
    const stateJson = await state.json();
    assert.equal(stateJson.preview.status, "ready");
    assert.equal(stateJson.review.claims.length, 1);
    assert.match(stateJson.privacy_notice, /精确到秒发送给 Hermes/);

    const saved = await fetch(`${base}/api/preferences`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-profile-settings-token": "test-session-token",
        origin: base
      },
      body: JSON.stringify({ manual_preferences: ["更想看制作过程"] })
    });
    assert.equal(saved.status, 200);
    assert.deepEqual(
      (await settingsStore.read(PROFILE_ID)).manual_preferences,
      ["更想看制作过程"]
    );

    const wrongOrigin = await fetch(`${base}/api/state`, {
      headers: {
        "x-profile-settings-token": "test-session-token",
        origin: "https://example.com"
      }
    });
    assert.equal(wrongOrigin.status, 403);
  } finally {
    await new Promise((resolve) => running.server.close(resolve));
  }
});

function readyPreview() {
  const claim = {
    label: "AI 影像创作工作流",
    confidence: 0.72,
    basis: "observed",
    strength: "moderate",
    temporal_scope: "stable",
    explanation: "相关主题跨多个月分散复现。",
    supporting_refs: [{ type: "evidence", index: 0, evidence_id: "evidence_test" }]
  };
  return {
    schema_version: "3.0",
    profile_id: PROFILE_ID,
    batch_id: "behavior_ready_test",
    generated_at: NOW,
    status: "ready",
    writes_formal_profile: false,
    validation_errors: [],
    product_review: { required: false, decision: null, reasons: [] },
    insight: {
      schema_version: "3.0",
      profile_id: PROFILE_ID,
      batch_id: "behavior_ready_test",
      generated_at: NOW,
      generated_by: {
        runtime: "hermes",
        role: "profile_curator",
        prompt_version: "task-014-initial-profile-insight-v8"
      },
      coverage: { limitations: [] },
      dimensions: {
        stable_interests: [claim],
        emerging_interests: [],
        content_form_preferences: [],
        scene_preferences: [],
        exploration_tendencies: [],
        creator_observations: []
      },
      overall_summary: "优先推荐：AI 影像创作工作流。近期可试：相邻的制作幕后内容。不要据此推荐：短期集中或疑似自动播放内容。数据边界：当前没有直接场景事实。",
      uncertainty_notes: []
    }
  };
}
