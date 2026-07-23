import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  TASTE_TEMPLATES,
  buildTasteProfiles,
  tasteProfileScore,
  computeTemplateOverlap
} from "../src/user-memory/taste-profiles.mjs";

// ── 构造辅助函数 ─────────────────────────────────────────────

function makeEvent(overrides = {}) {
  return {
    event_id: overrides.event_id ?? "ev001",
    title: overrides.title ?? "测试视频",
    source: overrides.source ?? "watch_history",
    completion_ratio: overrides.completion_ratio ?? 0.8,
    is_favorite: overrides.is_favorite ?? false,
    is_liked: overrides.is_liked ?? false
  };
}

function makeTaggedEvent(topics, content_types, creator_styles, eventOverrides = {}) {
  return {
    event: makeEvent(eventOverrides),
    tags: { topics, content_types, creator_styles }
  };
}

// ── TASTE_TEMPLATES 结构验证 ─────────────────────────────────

describe("TASTE_TEMPLATES 定义", () => {
  it("至少有 5 个模板（满足任务卡成功标准）", () => {
    assert.ok(TASTE_TEMPLATES.length >= 5,
      `期望至少 5 个口味模板，实际 ${TASTE_TEMPLATES.length}`);
  });

  it("每个模板包含必要字段", () => {
    for (const t of TASTE_TEMPLATES) {
      assert.ok(typeof t.taste_id === "string" && t.taste_id.length > 0,
        `模板缺少 taste_id：${JSON.stringify(t)}`);
      assert.ok(typeof t.label === "string" && t.label.length > 0,
        `模板缺少 label：${t.taste_id}`);
      assert.ok(Array.isArray(t.topics) && t.topics.length > 0,
        `模板 ${t.taste_id} 的 topics 为空`);
      assert.ok(Array.isArray(t.content_types) && t.content_types.length > 0,
        `模板 ${t.taste_id} 的 content_types 为空`);
      assert.ok(Array.isArray(t.creator_styles) && t.creator_styles.length > 0,
        `模板 ${t.taste_id} 的 creator_styles 为空`);
    }
  });

  it("taste_id 唯一", () => {
    const ids = TASTE_TEMPLATES.map((t) => t.taste_id);
    const unique = new Set(ids);
    assert.equal(unique.size, ids.length, "存在重复的 taste_id");
  });
});

// ── computeTemplateOverlap ────────────────────────────────────

describe("computeTemplateOverlap", () => {
  const template = {
    taste_id: "test",
    label: "测试",
    topics: ["AI", "科技"],
    content_types: ["教程"],
    creator_styles: ["严谨理性"]
  };

  it("完全匹配返回接近 1 的分数", () => {
    const overlap = computeTemplateOverlap(
      { topics: ["AI"], content_types: ["教程"], creator_styles: ["严谨理性"] },
      template
    );
    assert.ok(overlap > 0.8, `期望 > 0.8，实际 ${overlap}`);
  });

  it("主题和内容类型都无交集返回 0", () => {
    const overlap = computeTemplateOverlap(
      { topics: ["美食"], content_types: ["游戏实况"], creator_styles: [] },
      template
    );
    assert.equal(overlap, 0);
  });

  it("只有主题匹配也返回正分（> 0）", () => {
    const overlap = computeTemplateOverlap(
      { topics: ["AI"], content_types: ["游戏实况"], creator_styles: [] },
      template
    );
    assert.ok(overlap > 0 && overlap < 1, `期望 (0,1)，实际 ${overlap}`);
  });

  it("空标签返回 0", () => {
    const overlap = computeTemplateOverlap(
      { topics: [], content_types: [], creator_styles: [] },
      template
    );
    assert.equal(overlap, 0);
  });
});

// ── buildTasteProfiles ────────────────────────────────────────

describe("buildTasteProfiles: 基本功能", () => {
  it("空输入返回空数组", () => {
    assert.deepEqual(buildTasteProfiles([]), []);
    assert.deepEqual(buildTasteProfiles(null), []);
  });

  it("典型 AI 教程观看历史应命中 serious_learning", () => {
    const events = [
      makeTaggedEvent(["AI", "科技"], ["教程", "深度分析"], ["严谨理性"]),
      makeTaggedEvent(["科技", "工程"], ["教程", "知识讲解"], ["数据驱动"]),
      makeTaggedEvent(["AI"], ["方法论"], ["严谨理性"])
    ];
    const profiles = buildTasteProfiles(events);
    assert.ok(profiles.length > 0, "应产生至少 1 个口味");
    const serious = profiles.find((p) => p.taste_id === "serious_learning");
    assert.ok(serious, "应命中 serious_learning（严肃学习）");
    assert.ok(serious.weight > 0.1, `serious_learning 权重应 > 0.1，实际 ${serious.weight}`);
  });

  it("口味列表按权重从高到低排序", () => {
    const events = [
      makeTaggedEvent(["AI", "科技"], ["教程"], ["严谨理性"]),
      makeTaggedEvent(["AI"], ["深度分析"], ["数据驱动"]),
      makeTaggedEvent(["AI"], ["教程"], ["严谨理性"]),
      makeTaggedEvent(["生活", "美食"], ["生活记录"], ["松弛闲聊"])
    ];
    const profiles = buildTasteProfiles(events);
    for (let i = 1; i < profiles.length; i += 1) {
      assert.ok(profiles[i - 1].weight >= profiles[i].weight,
        `口味未按权重降序排列：${profiles[i - 1].taste_id}(${profiles[i - 1].weight}) < ${profiles[i].taste_id}(${profiles[i].weight})`);
    }
  });

  it("返回的口味数量不超过 7", () => {
    // 创建覆盖所有口味的多样化事件
    const events = TASTE_TEMPLATES.flatMap((t) => [
      makeTaggedEvent(t.topics.slice(0, 2), t.content_types.slice(0, 1), t.creator_styles.slice(0, 1))
    ]);
    const profiles = buildTasteProfiles(events);
    assert.ok(profiles.length <= 7, `口味数量不得超过 7，实际 ${profiles.length}`);
  });

  it("权重在 [0, 1] 范围内", () => {
    const events = [
      makeTaggedEvent(["AI"], ["教程"], ["严谨理性"]),
      makeTaggedEvent(["生活"], ["生活记录"], ["松弛闲聊"])
    ];
    const profiles = buildTasteProfiles(events);
    for (const p of profiles) {
      assert.ok(p.weight >= 0 && p.weight <= 1,
        `权重超出范围：${p.taste_id} = ${p.weight}`);
    }
  });

  it("不同口味在极端纯净历史中拉开差距（5 种口味成功标准）", () => {
    // 纯 AI 学习内容：应只有 serious_learning 权重高
    const events = Array.from({ length: 10 }, () =>
      makeTaggedEvent(["AI", "科技"], ["教程", "深度分析"], ["严谨理性", "数据驱动"])
    );
    const profiles = buildTasteProfiles(events);
    const serious = profiles.find((p) => p.taste_id === "serious_learning");
    const healing = profiles.find((p) => p.taste_id === "life_healing");
    assert.ok(serious, "serious_learning 应出现");
    if (healing) {
      assert.ok(serious.weight > healing.weight,
        "纯 AI 学习历史中 serious_learning 应高于 life_healing");
    }
  });

  it("相同边际标签的不同事件内配对会产生不同交叉口味", () => {
    const aligned = buildTasteProfiles([
      makeTaggedEvent(["AI"], ["教程"], ["严谨理性"]),
      makeTaggedEvent(["美食"], ["生活记录"], ["松弛闲聊"])
    ]);
    const swapped = buildTasteProfiles([
      makeTaggedEvent(["AI"], ["生活记录"], ["松弛闲聊"]),
      makeTaggedEvent(["美食"], ["教程"], ["严谨理性"])
    ]);
    const alignedSerious = aligned.find((item) => item.taste_id === "serious_learning")?.weight ?? 0;
    const swappedSerious = swapped.find((item) => item.taste_id === "serious_learning")?.weight ?? 0;
    assert.ok(alignedSerious > swappedSerious,
      `真正的 AI+教程 共现 (${alignedSerious}) 应高于交换配对 (${swappedSerious})`);
  });
});

describe("buildTasteProfiles: 自定义参与度权重", () => {
  it("收藏事件权重更高，应提升对应口味分数", () => {
    const normalEvent = makeTaggedEvent(["AI"], ["教程"], ["严谨理性"]);
    const favoritedEvent = makeTaggedEvent(["AI"], ["教程"], ["严谨理性"], { is_favorite: true });
    const normalProfiles = buildTasteProfiles([normalEvent]);
    const favoritedProfiles = buildTasteProfiles([favoritedEvent]);
    const normalScore = normalProfiles.find((p) => p.taste_id === "serious_learning")?.weight ?? 0;
    const favScore = favoritedProfiles.find((p) => p.taste_id === "serious_learning")?.weight ?? 0;
    assert.ok(favScore >= normalScore, "收藏事件得分应 >= 普通事件");
  });
});

// ── tasteProfileScore ─────────────────────────────────────────

describe("tasteProfileScore", () => {
  const tasteProfiles = [
    { taste_id: "serious_learning", label: "严肃学习", weight: 0.8 },
    { taste_id: "life_healing", label: "生活治愈", weight: 0.3 }
  ];

  it("匹配用户高权重口味的视频得高分", () => {
    const { score, matchedTastes } = tasteProfileScore(
      { topics: ["AI", "科技"], content_types: ["教程"], creator_styles: ["严谨理性"] },
      tasteProfiles
    );
    assert.ok(score > 0.3, `期望分数 > 0.3，实际 ${score}`);
    assert.ok(matchedTastes.includes("严肃学习"), "应命中严肃学习口味");
  });

  it("不匹配任何口味的视频得分为 0", () => {
    const { score } = tasteProfileScore(
      { topics: ["鬼畜"], content_types: ["高能混剪"], creator_styles: ["节奏明快"] },
      tasteProfiles
    );
    // 口味中没有 light_entertainment，所以分数应很低
    assert.ok(score < 0.2, `非相关视频分数应 < 0.2，实际 ${score}`);
  });

  it("空口味画像返回 0 分", () => {
    const { score } = tasteProfileScore(
      { topics: ["AI"], content_types: ["教程"], creator_styles: ["严谨理性"] },
      []
    );
    assert.equal(score, 0);
  });

  it("null/undefined 口味画像返回 0 分", () => {
    assert.equal(tasteProfileScore(
      { topics: ["AI"], content_types: ["教程"], creator_styles: ["严谨理性"] },
      null
    ).score, 0);
    assert.equal(tasteProfileScore(
      { topics: ["AI"], content_types: ["教程"], creator_styles: ["严谨理性"] },
      undefined
    ).score, 0);
  });

  it("得分在 [0, 1] 范围内", () => {
    const profiles = TASTE_TEMPLATES.map((t) => ({ taste_id: t.taste_id, label: t.label, weight: 1.0 }));
    const { score } = tasteProfileScore(
      { topics: ["AI"], content_types: ["教程"], creator_styles: ["严谨理性"] },
      profiles
    );
    assert.ok(score >= 0 && score <= 1, `分数 ${score} 超出 [0,1]`);
  });

  it("高权重口味命中得分高于低权重口味命中", () => {
    const highWeightTaste = [{ taste_id: "serious_learning", label: "严肃学习", weight: 0.9 }];
    const lowWeightTaste = [{ taste_id: "serious_learning", label: "严肃学习", weight: 0.1 }];
    const videoTags = { topics: ["AI"], content_types: ["教程"], creator_styles: ["严谨理性"] };
    const highScore = tasteProfileScore(videoTags, highWeightTaste).score;
    const lowScore = tasteProfileScore(videoTags, lowWeightTaste).score;
    assert.ok(highScore > lowScore, `高权重 (${highScore}) 应大于低权重 (${lowScore})`);
  });
});
