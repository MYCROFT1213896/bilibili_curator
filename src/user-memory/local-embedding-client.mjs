import { env, pipeline } from "@huggingface/transformers";

export const LOCAL_EMBEDDING_MODEL = "Xenova/multilingual-e5-small";
export const LOCAL_EMBEDDING_DIMENSIONS = 384;

let extractorPromise;

export function createLocalEmbeddingClient(options = {}) {
  return {
    model: options.model ?? LOCAL_EMBEDDING_MODEL,
    async embed(inputs) {
      const values = Array.isArray(inputs) ? inputs : [inputs];
      if (values.length === 0) return [];
      const extractor = await loadExtractor(options);
      const output = await extractor(values.map(String), { pooling: "mean", normalize: true });
      const vectors = output.tolist();
      if (!Array.isArray(vectors) || vectors.length !== values.length) {
        throw new TypeError("本地嵌入模型返回数量异常");
      }
      return vectors;
    }
  };
}

function loadExtractor(options) {
  if (!extractorPromise || options.disableSharedCache === true) {
    const remoteHost = options.remoteHost ?? process.env.HF_ENDPOINT;
    if (remoteHost) env.remoteHost = `${String(remoteHost).replace(/\/$/, "")}/`;
    const pipelineFactory = options.pipelineFactory ?? pipeline;
    const loading = pipelineFactory("feature-extraction", options.model ?? LOCAL_EMBEDDING_MODEL, {
      dtype: options.dtype ?? "q8"
    });
    if (options.disableSharedCache === true) return loading;
    extractorPromise = loading.catch((error) => {
      extractorPromise = undefined;
      throw error;
    });
  }
  return extractorPromise;
}
