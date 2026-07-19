export class FakeBilibiliClient {
  constructor(options = {}) {
    this.options = options;
    this.calls = [];
  }

  async fetchPopularVideos(pageSize, pageNum) {
    this.calls.push({ type: "popular", pageSize, pageNum });
    if (this.options.failPopular) throw new Error("popular unavailable");
    return makeRawVideos(pageSize, pageNum * 100_000, { source: "popular", tid: 188 });
  }

  async fetchCategoryVideos(tid, pageSize, pageNum = 1) {
    this.calls.push({ type: "category", tid, pageSize, pageNum });
    if (this.options.failAllCategories || this.options.failedTids?.includes(tid)) throw new Error(`category ${tid} unavailable`);
    return makeRawVideos(pageSize, tid * 10_000 + pageNum * 1_000, { source: "category", tid, collection_tid: tid });
  }
}

export function makeRawVideos(count, start = 0, overrides = {}) {
  return Array.from({ length: count }, (_, offset) => makeRawVideo(start + offset, overrides));
}

export function makeRawVideo(index = 1, overrides = {}) {
  const bvid = `BV${String(index).padStart(10, "0").slice(-10)}`;
  return {
    bvid,
    title: `测试视频 ${index}`,
    description: "公开测试简介",
    owner: { mid: index, name: `测试UP ${index}` },
    pic: `https://i0.hdslb.com/${index}.jpg`,
    duration: 600,
    tid: 188,
    collection_tid: 188,
    pubdate: 1_784_390_400,
    stat: { views: 100_000 + index, likes: 8_000, favorites: 2_000 },
    source: "category",
    ...overrides
  };
}
