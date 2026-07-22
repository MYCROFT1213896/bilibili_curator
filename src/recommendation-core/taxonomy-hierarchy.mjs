/**
 * 标签层级关系定义（TASK-006）
 *
 * 仅使用 taxonomy.mjs 中已有的标签作为父节点和子节点，保持向后兼容。
 * 层级用于推荐引擎的"大类召回+子类精排"，以及画像面板的树状显示。
 *
 * 设计原则：
 * - 子节点权重优先，父节点权重作为降级信号（× HIERARCHY_INHERIT_FACTOR）
 * - 最多 2 层（叶 → 父），不做三级展开，避免过度泛化
 * - 层级匹配仅在推荐侧做加分，不修改画像存储的扁平权重结构
 */

/** 子标签 → 父标签（仅 topics 维度有层级，content_types/creator_styles 扁平） */
export const TOPIC_PARENT_MAP = Object.freeze({
  // 科技大类
  "AI": "科技",
  "数码": "科技",
  "工程": "科技",
  "工作流": "科技",
  // 知识科普大类
  "科学": "知识科普",
  "历史": "知识科普",
  "人文": "知识科普",
  "读书": "知识科普",
  // 财经大类
  "商业": "财经",
  "宏观经济": "财经",
  "行业分析": "财经",
  // 生活大类
  "美食": "生活",
  "旅行": "生活",
  "治愈": "生活",
  "杂谈": "生活",
  // 娱乐大类
  "搞笑": "娱乐",
  "鬼畜": "娱乐",
  "综合": "娱乐",
  // 游戏大类
  "电竞": "游戏",
  // 影视大类
  "动画": "影视",
  "二次元": "影视",
  "纪录片": "影视",
  // 音乐大类
  "白噪音": "音乐",
  "环境音": "音乐",
  "氛围音乐": "音乐"
});

/**
 * 父标签继承系数：当视频标签命中子类但用户画像只有父类权重时，
 * 给予部分信任分。0.55 表示父类匹配价值是子类直接匹配的 55%。
 */
export const HIERARCHY_INHERIT_FACTOR = 0.55;

/**
 * 返回 topics 标签的直接父标签，不存在返回 null。
 * group 参数预留给未来扩展，当前只有 topics 有层级。
 */
export function getParent(group, tag) {
  if (group !== "topics") return null;
  return TOPIC_PARENT_MAP[tag] ?? null;
}

/**
 * 返回 topics 标签的所有祖先（当前最多 1 层），从近到远排列。
 */
export function getAncestors(group, tag) {
  const parent = getParent(group, tag);
  return parent ? [parent] : [];
}

/**
 * 返回某父标签的直接子标签列表（topics 维度）。
 */
export function getChildren(group, parentTag) {
  if (group !== "topics") return [];
  return Object.entries(TOPIC_PARENT_MAP)
    .filter(([, parent]) => parent === parentTag)
    .map(([child]) => child);
}

/**
 * 判断 tag 是否是 ancestor 的后代（topics 维度）。
 */
export function isDescendant(group, tag, ancestor) {
  let current = tag;
  while (current) {
    const parent = getParent(group, current);
    if (parent === ancestor) return true;
    current = parent;
  }
  return false;
}

/**
 * 层级感知的标签匹配分。
 *
 * 规则：
 * 1. 视频标签在用户 weights 中有直接记录 → 使用直接权重
 * 2. 视频标签无直接记录，但其父标签在 weights 中 → 使用 父权重 × HIERARCHY_INHERIT_FACTOR
 * 3. 两者都有 → 取两者中更高的分（直接子类和父类有时都有权重）
 *
 * @param {string[]} videoTags  视频的 topics 标签数组
 * @param {Object}   weights    用户 topics 权重对象 { tag: weight }
 * @returns {{ score: number, matches: string[], inheritedMatches: string[] }}
 */
export function hierarchyAwareTopicMatch(videoTags, weights) {
  const directMatches = [];
  const inheritedMatches = [];
  let maxScore = 0;
  let sumScore = 0;
  let count = 0;

  for (const tag of videoTags) {
    const directWeight = weights[tag] ?? 0;
    const parent = TOPIC_PARENT_MAP[tag] ?? null;
    const parentWeight = parent ? (weights[parent] ?? 0) : 0;
    const inheritedWeight = parentWeight * HIERARCHY_INHERIT_FACTOR;

    const effective = Math.max(directWeight, inheritedWeight);
    if (effective <= 0) continue;

    if (directWeight >= inheritedWeight && directWeight > 0) {
      directMatches.push(tag);
    } else {
      inheritedMatches.push(tag);
    }
    maxScore = Math.max(maxScore, effective);
    sumScore += effective;
    count += 1;
  }

  const score = count > 0
    ? clamp01(maxScore * 0.75 + (sumScore / count) * 0.25)
    : 0;

  return { score, matches: directMatches, inheritedMatches };
}

/**
 * 将扁平权重对象按父子层级分组，用于可视化展示。
 * 返回 [{ parent, parentWeight, children: [{ tag, weight }] }]
 * 以及 orphans（无父的顶层标签）。
 */
export function groupWeightsByHierarchy(topicsWeights) {
  const parentGroups = new Map();
  const orphans = [];

  for (const [tag, weight] of Object.entries(topicsWeights)) {
    const parent = TOPIC_PARENT_MAP[tag];
    if (parent) {
      if (!parentGroups.has(parent)) parentGroups.set(parent, []);
      parentGroups.get(parent).push({ tag, weight });
    } else {
      orphans.push({ tag, weight });
    }
  }

  // 合并父标签自身的权重（父标签本身也可能在 weights 中）
  const groups = [];
  for (const [parent, children] of parentGroups) {
    const parentWeight = topicsWeights[parent] ?? null;
    children.sort((a, b) => b.weight - a.weight);
    groups.push({ parent, parentWeight, children });
  }
  // 自身是父标签（出现在 parentGroups）的，从 orphans 中移除
  const parentSet = new Set(parentGroups.keys());
  const trueOrphans = orphans.filter(({ tag }) => !parentSet.has(tag));
  // 父标签本身没有子女权重时（子标签都不在 weights），仍作为 orphan
  for (const { tag, weight } of orphans) {
    if (parentSet.has(tag) && !parentGroups.has(tag)) {
      groups.push({ parent: tag, parentWeight: weight, children: [] });
    }
  }
  groups.sort((a, b) => {
    const aMax = Math.max(a.parentWeight ?? 0, ...a.children.map((c) => c.weight));
    const bMax = Math.max(b.parentWeight ?? 0, ...b.children.map((c) => c.weight));
    return bMax - aMax;
  });
  trueOrphans.sort((a, b) => b.weight - a.weight);

  return { groups, orphans: trueOrphans };
}

function clamp01(v) { return Math.min(1, Math.max(0, v)); }
