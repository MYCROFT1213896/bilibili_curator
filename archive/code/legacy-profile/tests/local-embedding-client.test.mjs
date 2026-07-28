import test from "node:test";
import assert from "node:assert/strict";
import {
  createLocalEmbeddingClient,
  LOCAL_EMBEDDING_DIMENSIONS,
  LOCAL_EMBEDDING_MODEL
} from "../src/user-memory/local-embedding-client.mjs";

test("本地嵌入客户端批量返回归一化向量且空输入不加载模型", async () => {
  let loads = 0;
  const client = createLocalEmbeddingClient({
    disableSharedCache: true,
    pipelineFactory: async (task, model, options) => {
      loads += 1;
      assert.equal(task, "feature-extraction");
      assert.equal(model, LOCAL_EMBEDDING_MODEL);
      assert.equal(options.dtype, "q8");
      return async (inputs, inferenceOptions) => {
        assert.deepEqual(inferenceOptions, { pooling: "mean", normalize: true });
        return { tolist: () => inputs.map((_, index) => [index + 1, index + 2]) };
      };
    }
  });

  assert.deepEqual(await client.embed([]), []);
  assert.equal(loads, 0);
  assert.deepEqual(await client.embed(["标签一", "标签二"]), [[1, 2], [2, 3]]);
  assert.equal(loads, 1);
  assert.equal(client.model, LOCAL_EMBEDDING_MODEL);
  assert.equal(LOCAL_EMBEDDING_DIMENSIONS, 384);
});

test("本地嵌入客户端拒绝数量异常的模型输出", async () => {
  const client = createLocalEmbeddingClient({
    model: "fixture-model",
    dtype: "q4",
    disableSharedCache: true,
    pipelineFactory: async (_task, model, options) => {
      assert.equal(model, "fixture-model");
      assert.equal(options.dtype, "q4");
      return async () => ({ tolist: () => [] });
    }
  });
  await assert.rejects(() => client.embed(["标签"]), /返回数量异常/);
});
