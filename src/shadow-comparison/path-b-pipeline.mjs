/**
 * Path B 管线：简化排序 + Hermes 终选
 * 
 * 职责：
 * 1. 硬约束过滤（与 Path A 相同）
 * 2. 简化排序（场景匹配 + 质量 + 新鲜度）
 * 3. 取 Top-10 候选
 * 4. 构造 Hermes 终选提示词
 * 5. Hermes 从 Top-10 中选 Top-1
 * 
 * 设计约束：
 * - 不修改 Path A 代码
 * - 只记录不切换
 * - 异常不影响 Path A
 */

import { readFileSync } from 'fs';

/**
 * 硬约束过滤（与 Path A 相同）
 * 
 * @param {Array} videos - 视频列表
 * @param {Object} scene - 场景卡
 * @param {Object} feedbackState - 反馈状态
 * @returns {Array} - 符合条件的视频
 */
export function applyHardConstraints(videos, scene, feedbackState) {
  return videos.filter(video => {
    const tags = video.ai_tags || {};
    const durationMin = (video.duration_seconds || 0) / 60;
    const topics = tags.topics || [];
    const contentTypes = tags.content_types || [];
    
    // 排除主题
    const excludedTopics = scene.hard_constraints?.excluded_topics || [];
    if (topics.some(t => excludedTopics.includes(t))) {
      return false;
    }
    
    // 排除内容类型
    const excludedTypes = scene.hard_constraints?.excluded_content_types || [];
    if (contentTypes.some(t => excludedTypes.includes(t))) {
      return false;
    }
    
    // 时长检查
    const durationRange = scene.preferences?.duration_minutes || { min: 0, max: 300 };
    if (durationMin < durationRange.min || durationMin > durationRange.max) {
      return false;
    }
    
    // 反馈状态检查（已dislike、skip抑制中）
    const record = feedbackState?.videos?.[video.video_id];
    if (record?.content_feedback === 'dislike') {
      return false;
    }
    if (record?.delivery_status === 'skipped' && (record.skip_remaining || 0) > 0) {
      return false;
    }
    
    return true;
  });
}

/**
 * 简化排序
 * 
 * 权重：场景匹配×0.6 + 质量×0.3 + 新鲜度×0.1
 * 
 * @param {Array} videos - 视频列表
 * @param {Object} scene - 场景卡
 * @returns {Array} - 排序后的视频（含分数）
 */
export function simplifiedSort(videos, scene) {
  const sceneTopics = scene.preferences?.topics || {};
  const sceneTypes = scene.preferences?.content_types || {};
  
  return videos.map(video => {
    const tags = video.ai_tags || {};
    const topics = tags.topics || [];
    const contentTypes = tags.content_types || [];
    
    // 场景匹配分
    const topicMatch = topics.length > 0 
      ? Math.max(...topics.map(t => sceneTopics[t] || 0))
      : 0;
    const typeMatch = contentTypes.length > 0
      ? Math.max(...contentTypes.map(t => sceneTypes[t] || 0))
      : 0;
    const sceneFit = topicMatch * 0.6 + typeMatch * 0.4;
    
    // 质量分
    const quality = video.quality_score || 0.5;
    
    // 新鲜度（简化）
    const freshness = 0.9; // 假设都新鲜
    
    // 简化加权
    const score = sceneFit * 0.6 + quality * 0.3 + freshness * 0.1;
    
    return {
      video,
      score,
      breakdown: {
        sceneFit,
        quality,
        freshness
      }
    };
  }).sort((a, b) => b.score - a.score);
}

/**
 * 构造 Hermes 终选提示词
 * 
 * @param {Array} candidates - Top-10 候选
 * @param {Object} scene - 场景卡
 * @param {string} profileSummary - 画像摘要
 * @returns {string} - Hermes 提示词
 */
export function buildHermesPrompt(candidates, scene, profileSummary) {
  const candidateList = candidates.map((c, i) => {
    const video = c.video;
    const tags = video.ai_tags || {};
    return `${i + 1}. 《${video.title}》| UP主：${video.up_name || 'N/A'} | 时长：${Math.round((video.duration_seconds || 0) / 60)}min | 主题：${(tags.topics || []).join(',')} | 类型：${(tags.content_types || []).join(',')} | 质量分：${(video.quality_score || 0).toFixed(2)}`;
  }).join('\n');
  
  return `你是一个个人 B 站内容推荐助手。请根据用户画像和当前场景，从以下候选视频中选出最适合的 1 个。

【用户画像摘要】
${profileSummary}

【当前场景】
场景：${scene.name}（${scene.short_description || ''}）
注意力：${scene.context?.attention_mode || 'partial'} | 时长偏好：${scene.preferences?.duration_minutes?.min || 0}-${scene.preferences?.duration_minutes?.max || 0}min

【候选视频】（共 ${candidates.length} 条）
${candidateList}

请输出：
- 选择的视频编号（1-${candidates.length}）
- 一句话推荐理由（30字以内）
- 简要说明为什么排除了其他候选`;
}

/**
 * 解析 Hermes 输出
 * 
 * @param {string} hermesOutput - Hermes 的原始输出
 * @param {number} candidateCount - 候选数量
 * @returns {Object} - 解析结果
 */
export function parseHermesOutput(hermesOutput, candidateCount) {
  if (!hermesOutput || hermesOutput.trim().length === 0) {
    return { valid: false, reason: '空输出' };
  }
  
  // 提取编号
  const numberMatch = hermesOutput.match(/(\d+)/);
  if (!numberMatch) {
    return { valid: false, reason: '无法解析编号' };
  }
  
  const pick = parseInt(numberMatch[1], 10);
  if (pick < 1 || pick > candidateCount) {
    return { valid: false, reason: `编号${pick}超出范围1-${candidateCount}` };
  }
  
  // 提取理由（简单实现：取第一行非编号文本）
  const lines = hermesOutput.split('\n').filter(l => l.trim().length > 0);
  const reasonLine = lines.find(l => !l.match(/^\d+/) && l.length > 5);
  const reason = reasonLine ? reasonLine.trim().substring(0, 30) : '未提供理由';
  
  return {
    valid: true,
    pick,
    reason
  };
}

/**
 * Path B 主函数：简化排序 + Hermes 终选
 * 
 * @param {Array} videos - 视频列表
 * @param {Object} scene - 场景卡
 * @param {Object} feedbackState - 反馈状态
 * @param {string} profileSummary - 画像摘要
 * @returns {Object} - Path B 结果
 */
export async function shadowPathB(videos, scene, feedbackState, profileSummary) {
  const startTime = Date.now();
  
  try {
    // 1. 硬约束过滤
    const eligible = applyHardConstraints(videos, scene, feedbackState);
    
    // 2. 简化排序
    const sorted = simplifiedSort(eligible, scene);
    
    // 3. 取 Top-10
    const top10 = sorted.slice(0, 10);
    
    // 4. 构造 Hermes 提示词
    const prompt = buildHermesPrompt(top10, scene, profileSummary);
    
    // 5. 调用 Hermes 终选（模拟）
    // 注意：实际运行时需要通过 LLM 调用，这里返回模拟结果
    const hermesOutput = await callHermesForSelection(prompt);
    
    // 6. 解析 Hermes 输出
    const hermesResult = parseHermesOutput(hermesOutput, top10.length);
    
    const latency = Date.now() - startTime;
    
    return {
      candidates_count: top10.length,
      candidates: top10.map((c, i) => ({
        rank: i + 1,
        video_id: c.video.video_id,
        title: c.video.title,
        simple_score: c.score,
        topics: c.video.ai_tags?.topics || [],
        duration_min: Math.round((c.video.duration_seconds || 0) / 60)
      })),
      hermes_pick: hermesResult.valid ? {
        rank: hermesResult.pick,
        video_id: top10[hermesResult.pick - 1]?.video.video_id,
        title: top10[hermesResult.pick - 1]?.video.title,
        reason: hermesResult.reason
      } : null,
      hermes_valid: hermesResult.valid,
      hermes_raw_output: hermesOutput,
      latency_ms: latency
    };
  } catch (error) {
    return {
      candidates_count: 0,
      candidates: [],
      hermes_pick: null,
      hermes_valid: false,
      error: error.message,
      latency_ms: Date.now() - startTime
    };
  }
}

/**
 * 模拟 Hermes 终选调用
 * 
 * 实际实现时，这里应该调用 LLM API（如 OpenAI、DeepSeek 等）
 * 
 * @param {string} prompt - Hermes 提示词
 * @returns {string} - Hermes 的输出
 */
async function callHermesForSelection(prompt) {
  // 模拟：返回一个合理的编号
  // 实际实现时，这里应该调用 LLM API
  console.log('[Shadow PathB] Hermes prompt length:', prompt.length);
  
  // 模拟返回：选择第1个（简化实现）
  return `1
这个视频最符合用户画像和当前场景。
其他候选要么主题不匹配，要么时长不合适。`;
}
