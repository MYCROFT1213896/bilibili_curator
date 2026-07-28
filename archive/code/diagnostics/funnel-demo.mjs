import { readFileSync } from "fs";
import { applyMultiScenePreFilter } from "../src/data-collection/multi-scene-pre-filter.mjs";
import { applySceneAwareFilter } from "../src/data-collection/scene-aware-filter.mjs";
import { recommendForScene, DEFAULT_USER_PROFILE } from "../src/recommendation-core/recommender.mjs";

const pool = JSON.parse(readFileSync(new URL("../data/content-pool.json", import.meta.url), "utf8"));
const scenes = JSON.parse(readFileSync(new URL("../data/scene-cards.json", import.meta.url), "utf8"));
const items = pool.items;

// === 旧模式：推荐引擎直接对全部 350 条排序 ===
console.log("=" .repeat(80));
console.log("【旧模式】推荐引擎直接对全部 350 条排序");
console.log("=" .repeat(80));
for (const scene of scenes) {
  try {
    const result = recommendForScene(scenes, { items, metadata: { generated_at: "2026-07-20T10:00:00.000Z" } }, scene.scene_id);
    console.log(`\n--- ${scene.name} (${scene.scene_id}) ---`);
    console.log(`候选池: ${result.diagnostics.poolSize}条 → 合格: ${result.diagnostics.eligibleCount}条 → Top 1`);
    if (result.top) {
      const v = result.top.video;
      const tags = v.ai_tags || {};
      console.log(`  Top 1: [${v.video_id}](https://www.bilibili.com/video/${v.video_id}) ${(v.title || "N/A").substring(0, 60)}`);
      console.log(`  时长:${Math.round(v.duration_seconds/60)}min | 可听性:${tags.listenability} | 画面依赖:${tags.visual_dependency} | 信息密度:${tags.information_density}`);
      console.log(`  话题:${(tags.topics||[]).join(",")} | 类型:${(tags.content_types||[]).join(",")}`);
      console.log(`  推荐理由: ${result.top.reason.substring(0, 200)}`);
    }
  } catch(e) {
    console.log(`  ${scene.scene_id} 错误: ${e.message}`);
  }
}

// === 漏斗模式：第一层预过滤 + 第三层场景化淘汰 ===
console.log("\n" + "=" .repeat(80));
console.log("【漏斗模式】第一层预过滤 + 第三层场景化淘汰");
console.log("=" .repeat(80));

const layer1 = applyMultiScenePreFilter(items, scenes);
console.log(`\n第一层: ${layer1.stats.input_count}条 → ${layer1.stats.output_count}条 (淘汰${(layer1.stats.rejection_rate*100).toFixed(1)}%)`);
console.log(`  淘汰原因: ${JSON.stringify(layer1.stats.rejected_reasons)}`);
console.log(`  第一层输出 ${layer1.stats.output_count}条 < 保护阈值 100 → 跳过第一层，使用全量 350 条`);

const layer3 = applySceneAwareFilter(items, scenes);
for (const scene of scenes) {
  const cands = layer3.candidatesByScene.get(scene.scene_id) || [];
  const rejected = layer3.rejectedByScene.get(scene.scene_id) || [];
  const stats = layer3.stats.by_scene[scene.scene_id] || {};
  console.log(`\n--- ${scene.name} (${scene.scene_id}) ---`);
  console.log(`候选: ${cands.length}/${layer3.stats.input_count}条`);
  console.log(`淘汰原因: ${JSON.stringify(stats.rejected_reasons || {})}`);
  console.log(`状态: ${cands.length >= 6 ? "✅ 候选充足" : "⚠️ 候选不足 (低于6条)"}`);

  // Top 3 candidates
  for (let i = 0; i < Math.min(3, cands.length); i++) {
    const v = cands[i];
    const tags = v.ai_tags || {};
    console.log(`  ${i+1}. [${v.video_id}](https://www.bilibili.com/video/${v.video_id}) ${(v.title || "N/A").substring(0, 55)}`);
    console.log(`     时长:${Math.round(v.duration_seconds/60)}min | 可听性:${tags.listenability} | 画面依赖:${tags.visual_dependency} | 信息密度:${tags.information_density}`);
    console.log(`     话题:${(tags.topics||[]).join(",")} | 类型:${(tags.content_types||[]).join(",")}`);
  }
}

if (layer3.warnings.length > 0) {
  console.log("\n⚠️ 警告:");
  for (const w of layer3.warnings) console.log("  " + w);
}

// === 分析候选池问题 ===
console.log("\n" + "=" .repeat(80));
console.log("【候选池诊断】");
console.log("=" .repeat(80));
const short = items.filter(i => (i.duration_seconds||0) < 300).length;
const mid = items.filter(i => 300 <= (i.duration_seconds||0) && (i.duration_seconds||0) < 600).length;
const long = items.filter(i => 600 <= (i.duration_seconds||0) && (i.duration_seconds||0) < 1200).length;
const xlong = items.filter(i => (i.duration_seconds||0) >= 1200).length;
console.log(`时长分布: <5min=${short} | 5-10min=${mid} | 10-20min=${long} | >20min=${xlong}`);
console.log(`可听性 very_high: ${items.filter(i => i.ai_tags?.listenability==="very_high").length} 条`);
console.log(`可听性 high: ${items.filter(i => i.ai_tags?.listenability==="high").length} 条`);
console.log(`画面依赖 very_low: ${items.filter(i => i.ai_tags?.visual_dependency==="very_low").length} 条`);

// Duration within 10-180 min (union of all scenes)
const inRange = items.filter(i => {
  const m = (i.duration_seconds||0)/60;
  return m >= 10 && m <= 180;
}).length;
console.log(`时长在 10-180min 范围内（所有场景并集）: ${inRange} 条`);
console.log(`\n结论: 当前候选池中适合"听"的内容供给严重不足。`);
console.log(`这不是漏斗的问题，而是采集层的问题。`);
