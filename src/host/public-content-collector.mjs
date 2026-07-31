import { BilibiliApiClient } from "../data-collection/bilibili-api-client.mjs";
import { getAllCategories } from "../data-collection/category-mapping.mjs";
import { isAdvertisement, tagVideo } from "../data-collection/rule-based-tagger.mjs";
import { validateVideoItem } from "../recommendation-core/schema.mjs";
import { hostError } from "./errors.mjs";

export const HOST_PUBLIC_COLLECTION_SCHEMA_VERSION = "host-public-collection.v1";
export const HOST_PUBLIC_COLLECTION_DEFAULT_LIMIT = 350;

const POPULAR_TARGET = 100;
const CATEGORY_PAGE_SIZE = 20;

export class HostPublicContentCollector {
  constructor(options = {}) {
    this.clock = options.clock ?? (() => new Date());
    this.client = options.publicContentClient ?? new BilibiliApiClient(options);
    this.maximumItems = positiveInteger(
      options.publicContentLimit ?? HOST_PUBLIC_COLLECTION_DEFAULT_LIMIT,
      50,
      500,
      "publicContentLimit"
    );
  }

  async collect(input = {}) {
    const generatedAt = toIso(input.now ?? this.clock());
    const raw = [];
    const failures = [];
    for (let page = 1; page <= Math.ceil(POPULAR_TARGET / 50); page += 1) {
      try {
        raw.push(...await this.client.fetchPopularVideos(50, page));
      } catch (error) {
        failures.push({ source: "popular", code: safeFailureCode(error) });
      }
    }
    for (const category of getAllCategories()) {
      try {
        raw.push(...(await this.client.fetchCategoryVideos(
          category.api_tid,
          CATEGORY_PAGE_SIZE,
          1
        )).map((item) => ({ ...item, collection_tid: category.tid })));
      } catch (error) {
        failures.push({ source: `category_${category.tid}`, code: safeFailureCode(error) });
      }
    }

    const items = [];
    const seen = new Set();
    let rejectedCount = 0;
    for (const rawVideo of raw) {
      if (seen.has(rawVideo?.bvid) || isAdvertisement(rawVideo)) {
        rejectedCount += 1;
        continue;
      }
      try {
        const item = tagVideo(rawVideo, { now: generatedAt, sceneCards: [] });
        if (validateVideoItem(item).length > 0) {
          rejectedCount += 1;
          continue;
        }
        seen.add(item.video_id);
        items.push(item);
      } catch {
        rejectedCount += 1;
      }
      if (items.length >= this.maximumItems) break;
    }
    if (items.length === 0) {
      throw hostError("HOST_PUBLIC_COLLECTION_EMPTY", "公开 API 未采集到可安全发布的内容", {
        details: { source_failure_count: failures.length, rejected_count: rejectedCount }
      });
    }
    return {
      schema_version: HOST_PUBLIC_COLLECTION_SCHEMA_VERSION,
      pool_id: `public_${generatedAt.slice(0, 10).replaceAll("-", "")}`,
      source_kind: "public_bilibili_api",
      generated_at: generatedAt,
      items,
      diagnostics: {
        raw_count: raw.length,
        published_count: items.length,
        rejected_count: rejectedCount,
        source_failure_count: failures.length,
        partial: failures.length > 0,
        failures
      }
    };
  }
}

function safeFailureCode(error) {
  const value = String(error?.kind ?? error?.code ?? "COLLECTION_FAILED").toUpperCase();
  return /^[A-Z0-9_]{1,80}$/.test(value) ? value : "COLLECTION_FAILED";
}

function positiveInteger(value, minimum, maximum, field) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < minimum || number > maximum) {
    throw new TypeError(`${field} 必须是 ${minimum}～${maximum} 的整数`);
  }
  return number;
}

function toIso(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw hostError("HOST_TIME_INVALID", "时间格式无效");
  return date.toISOString();
}
