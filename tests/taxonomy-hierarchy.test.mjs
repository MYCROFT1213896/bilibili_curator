import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  TOPIC_PARENT_MAP,
  HIERARCHY_INHERIT_FACTOR,
  getParent,
  getAncestors,
  getChildren,
  isDescendant,
  hierarchyAwareTopicMatch,
  groupWeightsByHierarchy
} from "../src/recommendation-core/taxonomy-hierarchy.mjs";
import { TOPICS } from "../src/recommendation-core/taxonomy.mjs";

describe("taxonomy-hierarchy: TOPIC_PARENT_MAP 结构", () => {
  it("所有子节点必须是有效的 TOPICS 值", () => {
    const topicSet = new Set(TOPICS);
    for (const child of Object.keys(TOPIC_PARENT_MAP)) {
      assert.ok(topicSet.has(child), `子节点 "${child}" 不在 TOPICS 中`);
    }
  });

  it("所有父节点必须是有效的 TOPICS 值", () => {
    const topicSet = new Set(TOPICS);
    for (const parent of Object.values(TOPIC_PARENT_MAP)) {
      assert.ok(topicSet.has(parent), `父节点 "${parent}" 不在 TOPICS 中`);
    }
  });

  it("不存在自引用（父子相同）", () => {
    for (const [child, parent] of Object.entries(TOPIC_PARENT_MAP)) {
      assert.notEqual(child, parent, `"${child}" 不能是自己的父节点`);
    }
  });

  it("至少有 20 个父子关系（保证层级覆盖度）", () => {
    assert.ok(Object.keys(TOPIC_PARENT_MAP).length >= 20,
      `期望至少 20 条父子关系，实际 ${Object.keys(TOPIC_PARENT_MAP).length}`);
  });
});

describe("getParent", () => {
  it("AI 的父节点是科技", () => {
    assert.equal(getParent("topics", "AI"), "科技");
  });

  it("电竞的父节点是游戏", () => {
    assert.equal(getParent("topics", "电竞"), "游戏");
  });

  it("顶层节点无父节点", () => {
    assert.equal(getParent("topics", "科技"), null);
    assert.equal(getParent("topics", "生活"), null);
  });

  it("非 topics 维度始终返回 null", () => {
    assert.equal(getParent("content_types", "教程"), null);
    assert.equal(getParent("creator_styles", "严谨理性"), null);
  });

  it("未知标签返回 null", () => {
    assert.equal(getParent("topics", "不存在的标签"), null);
  });
});

describe("getAncestors", () => {
  it("AI 的祖先列表包含科技", () => {
    const ancestors = getAncestors("topics", "AI");
    assert.deepEqual(ancestors, ["科技"]);
  });

  it("顶层节点无祖先", () => {
    assert.deepEqual(getAncestors("topics", "科技"), []);
  });

  it("非 topics 维度返回空数组", () => {
    assert.deepEqual(getAncestors("content_types", "教程"), []);
  });
});

describe("getChildren", () => {
  it("科技的子节点包含 AI、数码、工程、工作流", () => {
    const children = getChildren("topics", "科技");
    assert.ok(children.includes("AI"), "科技应包含 AI");
    assert.ok(children.includes("数码"), "科技应包含数码");
    assert.ok(children.includes("工程"), "科技应包含工程");
    assert.ok(children.includes("工作流"), "科技应包含工作流");
  });

  it("叶子节点无子节点", () => {
    assert.deepEqual(getChildren("topics", "AI"), []);
    assert.deepEqual(getChildren("topics", "电竞"), []);
  });

  it("非 topics 维度返回空数组", () => {
    assert.deepEqual(getChildren("content_types", "教程"), []);
  });
});

describe("isDescendant", () => {
  it("AI 是科技的后代", () => {
    assert.ok(isDescendant("topics", "AI", "科技"));
  });

  it("电竞是游戏的后代", () => {
    assert.ok(isDescendant("topics", "电竞", "游戏"));
  });

  it("科技不是 AI 的后代（方向相反）", () => {
    assert.ok(!isDescendant("topics", "科技", "AI"));
  });

  it("同级标签不是后代关系", () => {
    assert.ok(!isDescendant("topics", "AI", "数码"));
  });
});

describe("hierarchyAwareTopicMatch: 直接匹配", () => {
  it("视频有 AI 且用户有 AI 权重，直接匹配", () => {
    const result = hierarchyAwareTopicMatch(["AI"], { "AI": 0.8 });
    assert.ok(result.score > 0.7, `期望分数 > 0.7，实际 ${result.score}`);
    assert.ok(result.matches.includes("AI"), "直接匹配应包含 AI");
    assert.deepEqual(result.inheritedMatches, []);
  });

  it("视频无相关标签时分数为 0", () => {
    const result = hierarchyAwareTopicMatch(["历史"], { "AI": 0.9 });
    assert.equal(result.score, 0);
    assert.deepEqual(result.matches, []);
    assert.deepEqual(result.inheritedMatches, []);
  });
});

describe("hierarchyAwareTopicMatch: 层级继承", () => {
  it("视频有 AI，用户只有科技（父类）权重时，提供降级信号", () => {
    const result = hierarchyAwareTopicMatch(["AI"], { "科技": 0.8 });
    const expectedMin = 0.8 * HIERARCHY_INHERIT_FACTOR * 0.75;
    assert.ok(result.score >= expectedMin,
      `期望分数 >= ${expectedMin}，实际 ${result.score}`);
    assert.ok(result.score > 0, "父类命中应给正分");
    assert.ok(result.inheritedMatches.includes("AI"), "继承匹配应包含 AI");
  });

  it("继承分低于直接子类分", () => {
    const directResult = hierarchyAwareTopicMatch(["AI"], { "AI": 0.8 });
    const inheritedResult = hierarchyAwareTopicMatch(["AI"], { "科技": 0.8 });
    assert.ok(directResult.score > inheritedResult.score,
      "直接子类分应高于继承分");
  });

  it("视频有直接匹配时，父类继承不降低分数", () => {
    const directOnly = hierarchyAwareTopicMatch(["AI"], { "AI": 0.8 });
    const withParent = hierarchyAwareTopicMatch(["AI"], { "AI": 0.8, "科技": 0.5 });
    assert.ok(withParent.score >= directOnly.score,
      "有父类权重时分数不应低于只有子类权重");
  });

  it("用户权重为空时分数为 0", () => {
    const result = hierarchyAwareTopicMatch(["AI", "数码"], {});
    assert.equal(result.score, 0);
  });
});

describe("groupWeightsByHierarchy", () => {
  it("AI 和数码应被分入科技大类组", () => {
    const { groups } = groupWeightsByHierarchy({
      "AI": 0.9, "数码": 0.6, "科技": 0.7, "历史": 0.5
    });
    const techGroup = groups.find((g) => g.parent === "科技");
    assert.ok(techGroup, "应存在科技大类组");
    const childTags = techGroup.children.map((c) => c.tag);
    assert.ok(childTags.includes("AI"), "科技组应含 AI");
    assert.ok(childTags.includes("数码"), "科技组应含数码");
  });

  it("无父节点的标签归入 orphans", () => {
    const { orphans } = groupWeightsByHierarchy({
      "人物": 0.4, "兴趣探索": 0.3
    });
    const orphanTags = orphans.map((o) => o.tag);
    assert.ok(orphanTags.includes("人物"), "人物应在 orphans 中");
  });

  it("空权重对象返回空结果", () => {
    const { groups, orphans } = groupWeightsByHierarchy({});
    assert.deepEqual(groups, []);
    assert.deepEqual(orphans, []);
  });
});
