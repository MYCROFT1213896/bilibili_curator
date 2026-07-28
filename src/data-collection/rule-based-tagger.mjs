import { resolveVideoCategory } from "./category-mapping.mjs";

const TAXONOMY_VERSION = "4.0";
const TAGGER_VERSION = "1.0.0";
const ORDINAL_LEVELS = Object.freeze(["very_low", "low", "medium", "high", "very_high"]);
const AD_PATTERN = /(?:商业推广|付费推广|本期赞助|广告合作|商单)/i;
const DECLARED_AMBIENT_AUDIO_PATTERN = /白噪音|环境音|自然声|雨声|海浪|溪流|篝火|壁炉|咖啡馆|氛围音乐|轻音乐|纯音乐|专注音乐/i;
const DECLARED_SPOKEN_AUDIO_PATTERN = /播客|电台|有声书|有声读物|睡前故事|音频版|音频节目/i;
const VISUAL_FORMAT_PATTERN = /视频版|VLOG|现场|MV|演示|教程|图解|纪录片/i;

const TOPIC_KEYWORDS = [
  [/\b(?:AI|AIGC|ChatGPT|LLM|Agent)\b|人工智能|大模型/i, "AI"],
  [/科技|数码|手机|电脑|芯片|编程|代码/i, "科技"],
  [/商业|创业|公司|职场/i, "商业"],
  [/财经|经济|股票|投资|金融/i, "财经"],
  [/历史|古代|王朝|考古/i, "历史"],
  [/人文|哲学|社会|人物/i, "人文"],
  [/读书|书籍|文学|小说/i, "读书"],
  [/旅行|旅游|城市|自驾/i, "旅行"],
  [/美食|烹饪|做饭|菜谱/i, "美食"],
  [/游戏|电竞|通关|实况/i, "游戏"],
  [/电影|影视|电视剧|导演/i, "影视"],
  [/音乐|歌曲|演奏|翻唱/i, "音乐"],
  [/白噪音|雨声|海浪|溪流|篝火|壁炉|咖啡馆|自然声/i, "白噪音"],
  [/环境音|自然声|雨声|海浪|溪流|篝火|壁炉|咖啡馆/i, "环境音"],
  [/氛围音乐|轻音乐|纯音乐|学习音乐|专注音乐/i, "氛围音乐"]
];

const CONTENT_TYPE_KEYWORDS = [
  [/教程|入门|教学|怎么做|指南|攻略/i, "教程"],
  [/深度|解析|分析|复盘|原理/i, "深度分析"],
  [/解说|讲解|科普/i, "知识讲解"],
  [/资讯|新闻|盘点|速报/i, "资讯解读"],
  [/纪录片|纪实/i, "纪录片解说"],
  [/访谈|对谈|采访/i, "访谈"],
  [/播客|电台|闲聊|杂谈/i, "人声杂谈"],
  [/混剪|高燃|高能|名场面/i, "高能混剪"],
  [/实况|通关/i, "游戏实况"],
  [/演奏|翻唱|现场|MV/i, "音乐表演"],
  [/白噪音|环境音|自然声|雨声|海浪|溪流|篝火|壁炉|咖啡馆|氛围音乐|轻音乐|纯音乐|专注音乐/i, "环境音"],
  [/旅行|旅游|自驾/i, "旅行记录"],
  [/故事|传奇|一生/i, "故事叙述"]
];

export function tagVideo(rawVideo, options = {}) {
  assertRawVideo(rawVideo);
  const collectedAt = toIso(options.collectedAt ?? options.now ?? new Date());
  const categoryTid = Number(rawVideo.collection_tid ?? rawVideo.tid) || null;
  const category = resolveVideoCategory(rawVideo);
  const tags = createAiTags(rawVideo, category, options.sceneCards ?? []);
  const stats = rawVideo.stat ?? {};
  const publishedAt = rawVideo.pubdate ? new Date(rawVideo.pubdate * 1000).toISOString() : collectedAt;
  const strictSupply = rawVideo.source === "strict_supply";
  const sourceName = rawVideo.source === "popular"
    ? "bilibili_popular"
    : strictSupply
      ? "bilibili_strict_supply"
      : `bilibili_category_${categoryTid ?? "unknown"}`;
  const sourceToken = rawVideo.source === "popular"
    ? "popular"
    : strictSupply
      ? `strict_supply:${rawVideo.supply_scene_id ?? "unknown"}`
      : `category:${categoryTid ?? "unknown"}`;
  return {
    video_id: rawVideo.bvid,
    title: rawVideo.title.trim(),
    description: cleanDescription(rawVideo.description),
    up_name: rawVideo.owner.name.trim(),
    url: `https://www.bilibili.com/video/${rawVideo.bvid}`,
    cover_url: rawVideo.pic || null,
    duration_seconds: rawVideo.duration,
    source: sourceName,
    origin: "bilibili",
    content_kind: "video",
    is_ad: isAdvertisement(rawVideo),
    collection_sources: [sourceToken],
    first_collected_at: collectedAt,
    last_collected_at: collectedAt,
    collected_at: collectedAt,
    published_at: publishedAt,
    basic_stats: {
      views: nonNegative(stats.views),
      likes: nonNegative(stats.likes),
      favorites: nonNegative(stats.favorites),
      coins: nonNegative(stats.coins),
      replies: nonNegative(stats.replies),
      shares: nonNegative(stats.shares)
    },
    ai_tags: tags,
    summary: createSummary(rawVideo.title, tags),
    quality_score: calculateQualityScore(stats),
    availability: "available",
    capture_metadata: {
      source: strictSupply ? "bilibili-public-search-api" : "bilibili-public-api",
      platform_tid: rawVideo.tid,
      platform_category: rawVideo.tname || null,
      ...(strictSupply ? {
        supply_scene_id: rawVideo.supply_scene_id ?? null,
        supply_keyword: rawVideo.supply_keyword ?? null
      } : {}),
      field_confidence: { title: "known", up_name: "known", duration: "known" }
    }
  };
}

export function createAiTags(rawVideo, category = resolveVideoCategory(rawVideo), sceneCards = []) {
  const text = `${rawVideo.title ?? ""} ${rawVideo.description ?? ""}`;
  const topics = unique([
    ...(category?.topics ?? ["综合", "兴趣探索"]),
    ...matchKeywords(text, TOPIC_KEYWORDS)
  ]).slice(0, 6);
  const contentTypes = unique([
    ...matchKeywords(text, CONTENT_TYPE_KEYWORDS),
    ...(category?.content_types?.slice(0, 1) ?? ["内容分享"])
  ]).slice(0, 4);
  const creatorStyles = inferCreatorStyles(text, contentTypes);
  const duration = rawVideo.duration;
  const views = nonNegative(rawVideo.stat?.views);
  const isPopular = views > 1_000_000;
  const profile = categoryTagProfile(category?.tid);
  const ambient = contentTypes.includes("环境音");
  const titleText = String(rawVideo.title ?? "");
  const declaredAmbientAudio = DECLARED_AMBIENT_AUDIO_PATTERN.test(titleText);
  const declaredSpokenAudio = duration >= 18 * 60
    && DECLARED_SPOKEN_AUDIO_PATTERN.test(titleText)
    && !VISUAL_FORMAT_PATTERN.test(titleText);
  const declaredAudio = declaredAmbientAudio || declaredSpokenAudio;
  const audioLike = ambient || declaredSpokenAudio;
  const fieldConfidence = {
    topics: isPopular ? "known" : "low_confidence",
    content_types: matchKeywords(text, CONTENT_TYPE_KEYWORDS).length ? "known" : "low_confidence",
    creator_styles: "low_confidence",
    duration_bucket: "known",
    information_density: "low_confidence",
    listenability: declaredAudio ? "known" : "low_confidence",
    visual_dependency: declaredAudio ? "known" : "low_confidence",
    emotional_intensity: "low_confidence",
    pace: "low_confidence",
    suitable_scenes: "low_confidence"
  };
  const aiTags = {
    taxonomy_version: TAXONOMY_VERSION,
    topics,
    content_types: contentTypes,
    creator_styles: creatorStyles,
    duration_bucket: durationBucket(duration),
    information_density: informationDensity(duration, contentTypes),
    listenability: audioLike ? "very_high" : profile.listenability,
    listenability_score: ordinalScore(audioLike ? "very_high" : profile.listenability),
    visual_dependency: audioLike ? "very_low" : profile.visualDependency,
    emotional_intensity: ambient ? "low" : profile.emotionalIntensity,
    pace: inferPace(duration, text),
    suitable_scenes: [],
    tag_confidence: isPopular ? 0.78 : 0.6,
    tagging_metadata: {
      source: "rule-v1",
      version: TAGGER_VERSION,
      confidence: isPopular ? 0.78 : 0.6,
      needs_llm_enrichment: true,
      ...(declaredAudio ? {
        critical_evidence: {
          policy: "public-metadata-declared-audio-v1",
          fields: ["listenability", "visual_dependency"],
          basis: declaredAmbientAudio ? "explicit_ambient_audio" : "explicit_spoken_audio"
        }
      } : {}),
      field_confidence: fieldConfidence
    }
  };
  aiTags.suitable_scenes = inferScenes(aiTags, duration, sceneCards);
  return aiTags;
}

export function durationBucket(duration) {
  if (!Number.isFinite(duration) || duration <= 0) return "unknown";
  if (duration < 300) return "short";
  if (duration < 900) return "medium";
  if (duration < 3600) return "long";
  return "extra_long";
}

export function calculateQualityScore(stat = {}) {
  const views = nonNegative(stat.views);
  const likes = nonNegative(stat.likes);
  const favorites = nonNegative(stat.favorites);
  const viewScore = Math.min(1, Math.log10(views + 1) / 7);
  const likeRatio = views > 0 ? Math.min(0.1, likes / views) / 0.1 : 0;
  const favoriteRatio = views > 0 ? Math.min(0.05, favorites / views) / 0.05 : 0;
  return round(viewScore * 0.6 + likeRatio * 0.25 + favoriteRatio * 0.15);
}

export function isAdvertisement(rawVideo) {
  return rawVideo.is_ad === true || AD_PATTERN.test(`${rawVideo.title ?? ""} ${rawVideo.description ?? ""}`);
}

function categoryTagProfile(tid) {
  if ([36, 188, 209].includes(tid)) return levels("high", "low", "medium");
  if ([160, 177].includes(tid)) return levels("high", "medium", "low");
  if ([3, 4, 1, 181].includes(tid)) return levels("medium", "high", "high");
  if ([5, 119].includes(tid)) return levels("low", "very_high", "very_high");
  if ([37, 211].includes(tid)) return levels("medium", "high", "medium");
  return levels("medium", "medium", "medium");
}

function levels(listenability, visualDependency, emotionalIntensity) {
  return { listenability, visualDependency, emotionalIntensity };
}

function informationDensity(duration, contentTypes) {
  if (contentTypes.includes("环境音")) return "very_low";
  if (contentTypes.some((type) => ["深度分析", "知识讲解", "教程", "资讯解读"].includes(type))) {
    return duration >= 900 ? "high" : "medium";
  }
  if (duration < 300) return "low";
  if (duration < 900) return "medium";
  return "high";
}

function inferCreatorStyles(text, contentTypes) {
  const styles = [];
  if (/数据|实验|研究|原理|报告/i.test(text)) styles.push("数据驱动", "严谨理性");
  if (/治愈|睡前|温柔|陪伴/i.test(text)) styles.push("温和陪伴");
  if (/白噪音|环境音|自然声|雨声|海浪|溪流|篝火|壁炉|咖啡馆|氛围音乐|轻音乐|纯音乐|专注音乐/i.test(text)) styles.push("温和陪伴");
  if (/搞笑|吐槽|离谱|笑死/i.test(text)) styles.push("幽默吐槽");
  if (/故事|纪录片|历史|一生/i.test(text)) styles.push("叙事沉浸");
  if (contentTypes.includes("高能混剪")) styles.push("节奏明快", "视觉表达");
  return unique(styles.length ? styles : ["平实叙述"]);
}

function inferPace(duration, text) {
  if (/高能|速看|一分钟|混剪|燃/i.test(text) || duration < 300) return "fast";
  if (/睡前|治愈|慢|闲聊|播客|白噪音|环境音|自然声|雨声|海浪|氛围音乐|轻音乐|纯音乐|专注音乐/i.test(text) || duration >= 3600) return "relaxed";
  return "steady";
}

function inferScenes(tags, durationSeconds, sceneCards) {
  if (!Array.isArray(sceneCards) || sceneCards.length === 0) return [];
  return unique(sceneCards.filter((scene) => sceneMatchesTags(scene, tags, durationSeconds))
    .map((scene) => scene.scene_id)
    .filter(Boolean));
}

function sceneMatchesTags(scene, tags, durationSeconds) {
  const preferences = scene?.preferences ?? {};
  const constraints = scene?.hard_constraints ?? {};
  const durationMinutes = durationSeconds / 60;
  const duration = preferences.duration_minutes ?? {};
  if (Number.isFinite(duration.min) && durationMinutes < duration.min) return false;
  if (Number.isFinite(duration.max) && durationMinutes > duration.max) return false;
  if (below(tags.listenability, preferences.minimum_listenability)) return false;
  if (above(tags.visual_dependency, preferences.maximum_visual_dependency)) return false;
  if (above(tags.emotional_intensity, preferences.maximum_emotional_intensity)) return false;
  if (hasOverlap(tags.topics, constraints.excluded_topics)) return false;
  if (hasOverlap(tags.content_types, constraints.excluded_content_types)) return false;
  const preferredTopics = positiveKeys(preferences.topics);
  const preferredContentTypes = positiveKeys(preferences.content_types);
  return hasOverlap(tags.topics, preferredTopics) || hasOverlap(tags.content_types, preferredContentTypes);
}

function below(actual, minimum) {
  if (!minimum) return false;
  return ORDINAL_LEVELS.indexOf(actual) < ORDINAL_LEVELS.indexOf(minimum);
}

function above(actual, maximum) {
  if (!maximum) return false;
  return ORDINAL_LEVELS.indexOf(actual) > ORDINAL_LEVELS.indexOf(maximum);
}

function positiveKeys(weights = {}) {
  return Object.entries(weights).filter(([, weight]) => Number(weight) > 0).map(([value]) => value);
}

function hasOverlap(left = [], right = []) {
  const values = new Set(right);
  return left.some((value) => values.has(value));
}

function createSummary(title, tags) {
  return `${title}；规则识别主题：${tags.topics.slice(0, 3).join("、")}，形式：${tags.content_types.slice(0, 2).join("、")}。`;
}

function assertRawVideo(video) {
  if (!video || typeof video !== "object") throw new TypeError("视频数据必须是对象");
  if (!/^BV[0-9A-Za-z]{10}$/.test(video.bvid ?? "")) throw new TypeError("视频缺少有效 BVID");
  if (typeof video.title !== "string" || !video.title.trim()) throw new TypeError("视频缺少标题");
  if (typeof video.owner?.name !== "string" || !video.owner.name.trim()) throw new TypeError("视频缺少 UP 主");
  if (!Number.isFinite(video.duration) || video.duration <= 0) throw new TypeError("视频缺少有效时长");
}

function matchKeywords(text, rules) {
  return rules.filter(([pattern]) => pattern.test(text)).map(([, value]) => value);
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function nonNegative(value) {
  return Math.max(0, Number(value) || 0);
}

function cleanDescription(value) {
  const cleaned = String(value ?? "").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
  return cleaned ? cleaned.slice(0, 2000) : null;
}

function ordinalScore(value) {
  return { very_low: 0.1, low: 0.3, medium: 0.5, high: 0.75, very_high: 0.95 }[value] ?? 0.5;
}

function toIso(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError("采集时间无效");
  return date.toISOString();
}

function round(value) {
  return Math.round(Math.max(0, Math.min(1, value)) * 1000) / 1000;
}
