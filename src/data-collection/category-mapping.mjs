const CATEGORY_DEFINITIONS = [
  { tid: 188, name: "科技", topics: ["科技", "数码", "AI"], content_types: ["深度分析", "知识讲解"], child_tids: [95, 230, 231, 232, 233] },
  { tid: 36, name: "知识", topics: ["科技", "工作流", "知识科普"], content_types: ["教程", "方法论"], child_tids: [122, 124, 201, 208, 228, 229] },
  { tid: 209, api_tid: 207, name: "财经", topics: ["商业", "财经", "宏观经济", "行业分析"], content_types: ["资讯解读", "深度分析"], child_tids: [207] },
  { tid: 160, name: "生活", topics: ["生活", "治愈", "故事"], content_types: ["生活记录", "人声杂谈", "方法论"], child_tids: [21, 75, 138, 161, 162, 163, 176, 227] },
  { tid: 177, name: "纪录片", topics: ["历史", "人文", "纪录片"], content_types: ["纪录片解说", "故事叙述"], child_tids: [178, 179, 180] },
  { tid: 37, api_tid: 180, name: "旅行", topics: ["旅行", "生活", "人文"], content_types: ["旅行记录", "故事叙述"], child_tids: [185] },
  { tid: 211, name: "美食", topics: ["美食", "生活"], content_types: ["生活记录", "教程"], child_tids: [76, 212, 213, 214, 215] },
  { tid: 1, name: "动画", topics: ["动画", "二次元"], content_types: ["动画剪辑", "故事叙述"], child_tids: [24, 25, 27, 47, 86, 210] },
  {
    tid: 3,
    name: "音乐",
    topics: ["音乐", "创作", "白噪音", "环境音", "氛围音乐"],
    content_types: ["音乐表演", "创作", "环境音"],
    child_tids: [28, 29, 30, 31, 59, 193, 243, 244]
  },
  { tid: 4, name: "游戏", topics: ["游戏", "电竞"], content_types: ["游戏实况", "高能混剪"], child_tids: [17, 19, 65, 121, 136, 171, 172, 173] },
  { tid: 181, name: "影视", topics: ["影视", "娱乐"], content_types: ["影视解说", "高能混剪"], child_tids: [85, 182, 183, 184] },
  { tid: 5, name: "娱乐", topics: ["娱乐", "搞笑"], content_types: ["高能混剪", "幽默吐槽"], child_tids: [71, 137, 241] },
  { tid: 119, name: "鬼畜", topics: ["搞笑", "鬼畜"], content_types: ["高能混剪", "创意"], child_tids: [22, 26, 126, 216] }
];

export const CATEGORIES = Object.freeze(CATEGORY_DEFINITIONS.map(freezeCategory));

const CATEGORY_BY_TID = new Map(CATEGORIES.map((category) => [category.tid, category]));
const CATEGORY_BY_CHILD_TID = new Map(CATEGORIES.flatMap((category) =>
  category.child_tids.map((tid) => [tid, category])
));

export function getAllCategories() {
  return CATEGORIES;
}

export function getCategoryByTid(tid) {
  const normalizedTid = Number(tid);
  return CATEGORY_BY_TID.get(normalizedTid) ?? CATEGORY_BY_CHILD_TID.get(normalizedTid) ?? null;
}

export function resolveVideoCategory(video) {
  if (!video || typeof video !== "object") return null;
  if (video.collection_tid) return getCategoryByTid(video.collection_tid);
  const name = String(video.tname ?? "").trim();
  const byName = categoryFromPlatformName(name);
  return byName ?? getCategoryByTid(video.tid);
}

export function findCategoriesByTopic(topic) {
  if (typeof topic !== "string" || !topic.trim()) return [];
  const normalized = topic.trim().toLocaleLowerCase("zh-CN");
  return CATEGORIES.filter((category) => category.topics.some((value) =>
    value.toLocaleLowerCase("zh-CN") === normalized
  ));
}

export function findCategoriesByContentType(contentType) {
  if (typeof contentType !== "string" || !contentType.trim()) return [];
  const normalized = contentType.trim().toLocaleLowerCase("zh-CN");
  return CATEGORIES.filter((category) => category.content_types.some((value) =>
    value.toLocaleLowerCase("zh-CN") === normalized
  ));
}

function freezeCategory(category) {
  return Object.freeze({
    ...category,
    api_tid: category.api_tid ?? category.tid,
    topics: Object.freeze([...category.topics]),
    content_types: Object.freeze([...category.content_types]),
    child_tids: Object.freeze([...category.child_tids])
  });
}

function categoryFromPlatformName(name) {
  if (!name) return null;
  if (/财经|金融|商业/.test(name)) return CATEGORY_BY_TID.get(209);
  if (/旅行|出行|旅游/.test(name)) return CATEGORY_BY_TID.get(37);
  if (/纪录|人文历史|科学探索|社会.*美食/.test(name)) return CATEGORY_BY_TID.get(177);
  if (/科技|数码|软件|计算机|科工|极客/.test(name)) return CATEGORY_BY_TID.get(188);
  if (/知识|科普|社科|法律|心理|校园学习|职业职场|设计创意|野生技能/.test(name)) return CATEGORY_BY_TID.get(36);
  if (/美食/.test(name)) return CATEGORY_BY_TID.get(211);
  if (/动画|MAD|MMD|手书|特摄|动态漫/.test(name)) return CATEGORY_BY_TID.get(1);
  if (/音乐|原创音乐|翻唱|演奏|VOCALOID|MV|乐评/.test(name)) return CATEGORY_BY_TID.get(3);
  if (/游戏|电竞|桌游|音游|GMV|Mugen/.test(name)) return CATEGORY_BY_TID.get(4);
  if (/影视|电影|电视剧|小剧场|预告/.test(name)) return CATEGORY_BY_TID.get(181);
  if (/鬼畜|音MAD|人力VOCALOID/.test(name)) return CATEGORY_BY_TID.get(119);
  if (/娱乐|综艺|明星/.test(name)) return CATEGORY_BY_TID.get(5);
  if (/生活|日常|搞笑|手工|绘画|运动|汽车|健身|动物/.test(name)) return CATEGORY_BY_TID.get(160);
  return null;
}
