import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { dirname, join } from 'path';

/**
 * 影子对比日志框架
 * 
 * 职责：记录每次推荐的 Path A 和 Path B 结果，支持统计报告生成
 * 
 * 设计约束：
 * - 日志格式为 JSON，每次推荐一条记录
 * - 文件命名：shadow-{YYYY-MM-DD}-{HH:mm:ss}-{sceneId}.json
 * - 存储位置：data/shadow-comparison/
 * - 文件权限：0600（gitignored）
 * - 不存储用户真实身份信息
 */

const SHADOW_DIR = 'data/shadow-comparison';

/**
 * 确保影子对比目录存在
 */
function ensureShadowDir() {
  if (!existsSync(SHADOW_DIR)) {
    mkdirSync(SHADOW_DIR, { recursive: true });
  }
}

/**
 * 生成影子日志文件名
 */
function generateShadowFileName(sceneId) {
  const now = new Date();
  const dateStr = now.toISOString().split('T')[0];
  const timeStr = now.toTimeString().split(' ')[0];
  return `shadow-${dateStr}-${timeStr}-${sceneId}.json`;
}

/**
 * 写入影子日志
 * 
 * @param {Object} logEntry - 影子日志条目
 * @param {string} sceneId - 场景ID
 * @returns {string} - 写入的文件路径
 */
export function writeShadowLog(logEntry, sceneId) {
  ensureShadowDir();
  
  const fileName = generateShadowFileName(sceneId);
  const filePath = join(SHADOW_DIR, fileName);
  
  const logData = {
    schema_version: "1.0",
    timestamp: new Date().toISOString(),
    ...logEntry
  };
  
  writeFileSync(filePath, JSON.stringify(logData, null, 2), { mode: 0o600 });
  
  return filePath;
}

/**
 * 读取所有影子日志
 * 
 * @returns {Array} - 影子日志条目数组
 */
export async function readAllShadowLogs() {
  if (!existsSync(SHADOW_DIR)) {
    return [];
  }
  
  const { readdirSync } = await import('fs');
  const files = readdirSync(SHADOW_DIR)
    .filter(f => f.startsWith('shadow-') && f.endsWith('.json'))
    .sort();
  
  return files.map(file => {
    const content = readFileSync(join(SHADOW_DIR, file), 'utf8');
    return JSON.parse(content);
  });
}

/**
 * 生成影子对比统计报告
 * 
 * @param {Array} logs - 影子日志条目数组
 * @returns {Object} - 统计报告
 */
export function generateShadowReport(logs) {
  if (!logs || logs.length === 0) {
    return { message: "无影子日志数据" };
  }
  
  const total = logs.length;
  
  // Path A 接受率（假设user_outcome中有记录）
  const acceptedCount = logs.filter(l => l.user_outcome?.action === 'accepted').length;
  const pathAAcceptanceRate = total > 0 ? (acceptedCount / total) : 0;
  
  // Path B 一致率（Top-1 是否相同）
  const sameTop1Count = logs.filter(l => l.comparison?.same_top1).length;
  const pathBConsistencyRate = total > 0 ? (sameTop1Count / total) : 0;
  
  // Path B 命中率（Path B 的 Top-1 在 Path A 的 Top-5 中）
  const hitCount = logs.filter(l => l.comparison?.path_b_pick_in_path_a_top5).length;
  const pathBHitRate = total > 0 ? (hitCount / total) : 0;
  
  // Hermes 超时率
  const timeoutCount = logs.filter(l => !l.path_b?.hermes_valid).length;
  const hermesTimeoutRate = total > 0 ? (timeoutCount / total) : 0;
  
  // 平均响应时间
  const avgPathALatency = logs.reduce((sum, l) => sum + (l.path_a?.latency_ms || 0), 0) / total;
  const avgPathBLatency = logs.reduce((sum, l) => sum + (l.path_b?.latency_ms || 0), 0) / total;
  
  return {
    total_recommendations: total,
    path_a_acceptance_rate: pathAAcceptanceRate,
    path_b_consistency_rate: pathBConsistencyRate,
    path_b_hit_rate: pathBHitRate,
    hermes_timeout_rate: hermesTimeoutRate,
    avg_path_a_latency_ms: avgPathALatency,
    avg_path_b_latency_ms: avgPathBLatency,
    // 详细数据
    logs: logs.map(l => ({
      timestamp: l.timestamp,
      scene_id: l.scene_id,
      same_top1: l.comparison?.same_top1,
      path_a_video: l.path_a?.top1_title?.substring(0, 50),
      path_b_video: l.path_b?.hermes_pick?.title?.substring(0, 50),
    }))
  };
}

/**
 * 构建影子日志条目
 * 
 * @param {Object} params - 参数
 * @returns {Object} - 影子日志条目
 */
export function buildShadowLogEntry({
  sceneId,
  profileId,
  recommendationRound,
  poolSize,
  eligibleCount,
  profileSummary,
  pathA,
  pathB,
  comparison
}) {
  return {
    schema_version: "1.0",
    timestamp: new Date().toISOString(),
    scene_id: sceneId,
    profile_id: profileId,
    recommendation_round: recommendationRound,
    input_snapshot: {
      pool_size: poolSize,
      eligible_count: eligibleCount,
      profile_summary: profileSummary
    },
    path_a: pathA,
    path_b: pathB,
    comparison: comparison,
    user_outcome: null // 异步补录
  };
}
