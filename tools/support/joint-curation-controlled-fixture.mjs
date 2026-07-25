export function buildControlledJointCurationInput(options = {}) {
  const now = toIso(options.now ?? new Date());
  const scene = {
    schema_version: "2.0",
    scene_id: "scene_stage6_controlled",
    name: "受控通勤",
    type: "preset",
    short_description: "可以偶尔看屏幕的受控通勤场景。",
    intent: "在移动途中获取有价值的信息。",
    context: {
      attention_mode: "partial",
      screen_availability: "occasional",
      desired_outcome: "informed"
    },
    preferences: {
      topics: { 科技: 1, 商业: 0.9, AI: 0.85, 工作流: 0.8, 科学: 0.7 },
      content_types: { 深度分析: 1, 案例拆解: 0.9, 资讯解读: 0.85, 教程: 0.75, 知识讲解: 0.7 },
      creator_styles: { 严谨理性: 1, 数据驱动: 0.9, 平实叙述: 0.65 },
      duration_minutes: { min: 10, max: 45 },
      information_density: "high",
      minimum_listenability: "medium",
      maximum_visual_dependency: "medium",
      maximum_emotional_intensity: "medium",
      pace: ["steady", "fast"]
    },
    hard_constraints: {
      excluded_topics: ["搞笑"],
      excluded_content_types: ["高能混剪"],
      minimum_quality: 0.55
    },
    ranking_weights: {
      user_profile: 0.3,
      scene_fit: 0.4,
      quality: 0.12,
      freshness: 0.08,
      novelty: 0.1
    }
  };
  const profile = {
    schema_version: "3.0",
    profile_id: "profile_stage6_controlled",
    name: "受控联合召回画像",
    description: "只用于 TASK-012 阶段 6 去标识测试。",
    long_term_weights: {
      topics: { AI: 0.9, 科技: 0.82, 科学: 0.6 },
      content_types: { 深度分析: 0.88, 知识讲解: 0.7 },
      creator_styles: { 严谨理性: 0.86, 数据驱动: 0.78 }
    },
    short_term_weights: {
      topics: { 工作流: 0.95, 商业: 0.72 },
      content_types: { 教程: 0.9, 案例拆解: 0.7 },
      creator_styles: { 平实叙述: 0.65 }
    },
    feedback_adjustments: {
      topics: { 工作流: 0.05 },
      content_types: {},
      creator_styles: {}
    },
    manual_overrides: {
      topics: {},
      content_types: {},
      creator_styles: {}
    },
    interest_weights: {
      topics: { AI: 0.9, 科技: 0.82, 科学: 0.6, 工作流: 0.95, 商业: 0.72 },
      content_types: { 深度分析: 0.88, 知识讲解: 0.7, 教程: 0.9, 案例拆解: 0.7 },
      creator_styles: { 严谨理性: 0.86, 数据驱动: 0.78, 平实叙述: 0.65 }
    },
    taste_profiles: [],
    consumption_preferences: {
      duration_minutes: { min: 10, max: 60 },
      information_density: "high",
      minimum_listenability: "medium",
      maximum_visual_dependency: "medium",
      maximum_emotional_intensity: "medium",
      pace: ["steady", "fast"]
    },
    creator_affinity: {
      "受控偏好作者": 0.95
    },
    avoidance: {
      topics: ["搞笑"],
      content_types: ["高能混剪"],
      creator_styles: [],
      blocked_creators: []
    },
    exploration: {
      novelty_strength: 0.45,
      unfamiliar_creator_bonus: 0.08
    },
    profile_metadata: {
      last_generated_at: now,
      last_feedback_applied_at: null,
      data_sources: ["controlled_stage6"],
      watch_history_count: 0,
      short_term_window_days: 30,
      generation_cost_usd: 0,
      applied_feedback_ids: [],
      feedback_effects: {},
      scene_penalties: {},
      edit_history: [],
      migrated_from: null
    }
  };
  const items = Array.from({ length: 36 }, (_, index) => makeVideo(index, now));
  return {
    request_id: "req_stage6_acceptance",
    now,
    reference_time: now,
    target_size: 24,
    scene_id: scene.scene_id,
    scene_cards: [scene],
    profile,
    feedback_state: {
      schema_version: "3.0",
      profile_id: profile.profile_id,
      recommendation_round: 0,
      last_recommended_by_scene: {},
      applied_harness_event_ids: [],
      videos: {}
    },
    content_pool: {
      schema_version: "4.0",
      pool_id: "pool_stage6_controlled",
      name: "阶段 6 受控内容池",
      generated_at: now,
      item_count: items.length,
      items
    },
    explicit_request: {
      summary: "本轮明确想看商业案例拆解，也可以优先受控明确作者。",
      topics: ["商业"],
      content_types: ["案例拆解"],
      creator_styles: ["数据驱动"],
      creators: ["受控明确作者"]
    }
  };
}

function makeVideo(index, now) {
  const group = index % 6;
  const sequence = Math.floor(index / 6) + 1;
  const archetypes = [
    {
      label: "场景匹配",
      topics: ["科技"],
      content_types: ["资讯解读"],
      creator_styles: ["严谨理性"],
      up_name: `受控场景作者${sequence}`
    },
    {
      label: "长期兴趣",
      topics: ["AI"],
      content_types: ["深度分析"],
      creator_styles: ["数据驱动"],
      up_name: `受控长期作者${sequence}`
    },
    {
      label: "近期变化",
      topics: ["工作流"],
      content_types: ["教程"],
      creator_styles: ["平实叙述"],
      up_name: `受控近期作者${sequence}`
    },
    {
      label: "创作者亲和",
      topics: ["科技"],
      content_types: ["知识讲解"],
      creator_styles: ["严谨理性"],
      up_name: "受控偏好作者"
    },
    {
      label: "适度探索",
      topics: ["科学"],
      content_types: ["知识讲解"],
      creator_styles: ["平实叙述"],
      up_name: `受控新作者${sequence}`
    },
    {
      label: "明确要求",
      topics: ["商业"],
      content_types: ["案例拆解"],
      creator_styles: ["数据驱动"],
      up_name: sequence === 1 ? "受控明确作者" : `受控商业作者${sequence}`
    }
  ];
  const archetype = archetypes[group];
  return {
    video_id: `stage6-${group + 1}-${sequence}`,
    title: `${archetype.label}候选 ${sequence}`,
    up_name: archetype.up_name,
    url: `https://example.invalid/stage6/${group + 1}-${sequence}`,
    cover_url: `https://example.invalid/stage6/${group + 1}-${sequence}.jpg`,
    duration_seconds: 900 + sequence * 120,
    source: "controlled_stage6",
    collected_at: now,
    published_at: new Date(Date.parse(now) - sequence * 86_400_000).toISOString(),
    basic_stats: {
      views: 100_000 + sequence * 1000,
      likes: 7000 + sequence * 100,
      favorites: 2500 + sequence * 50
    },
    ai_tags: {
      topics: archetype.topics,
      content_types: archetype.content_types,
      creator_styles: archetype.creator_styles,
      duration_bucket: "medium",
      information_density: "high",
      listenability: "high",
      visual_dependency: "low",
      emotional_intensity: "low",
      pace: "steady",
      suitable_scenes: ["scene_stage6_controlled"],
      taxonomy_version: "4.1"
    },
    summary: `${archetype.label}通道的去标识合成公开摘要。`,
    quality_score: 0.72 + sequence * 0.025,
    availability: "available",
    _mock: {
      fixture_kind: "controlled_stage6",
      archetype_id: `stage6_${group + 1}`
    }
  };
}

function toIso(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError("时间必须是有效日期");
  return date.toISOString();
}
