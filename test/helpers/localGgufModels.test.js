const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { buildGguf, TYPE, LLAMA_3_2_3B_ENTRIES } = require("./harness/ggufFixtures");
const { listImportedModels, stageImportedModel } = require("../../src/helpers/localGgufModels");

const tokenizer = { key: "tokenizer.ggml.model", type: TYPE.STRING, value: "llama" };

function createModel(entries, label) {
  return Buffer.concat([
    buildGguf([...LLAMA_3_2_3B_ENTRIES, tokenizer, ...entries], { tensorCount: 1 }),
    Buffer.alloc(1_000_000, label),
  ]);
}

async function temporaryModelsDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "whisprlocal-gguf-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test("a validated local GGUF becomes selectable and a concurrent attempt cannot replace it", async (t) => {
  const dir = await temporaryModelsDir(t);
  const first = createModel([], 1);
  const second = createModel([], 2);
  const results = await Promise.allSettled([
    stageImportedModel(dir, "talk.gguf", (temp) => fs.writeFile(temp, first, { flag: "wx" })),
    stageImportedModel(dir, "talk.gguf", (temp) => fs.writeFile(temp, second, { flag: "wx" })),
  ]);
  const index = results.findIndex((result) => result.status === "fulfilled");
  assert.ok(index >= 0);
  assert.equal(results[1 - index].reason.code, "ALREADY_INSTALLED");
  const [model] = listImportedModels(dir);
  assert.equal(model.id, results[index].value.model);
  assert.equal(model.name, "talk");
  assert.deepEqual(await fs.readFile(path.join(dir, model.fileName)), [first, second][index]);
  assert.deepEqual(await fs.readdir(path.join(dir, "imported")), ["talk.gguf"]);
});

test("a GGUF with an embedding head or a shard is not installed as a language model", async (t) => {
  const dir = await temporaryModelsDir(t);
  const entries = [
    { key: "llama.pooling_type", type: TYPE.UINT32, value: 1 },
    { key: "split.count", type: TYPE.UINT16, value: 2 },
    { key: "general.type", type: TYPE.STRING, value: "adapter" },
  ];
  for (const entry of entries) {
    await assert.rejects(
      stageImportedModel(dir, "incompatible.gguf", (temp) =>
        fs.writeFile(temp, createModel([entry], 0), { flag: "wx" })
      ),
      { code: "INVALID_MODEL" }
    );
  }
  await assert.rejects(
    stageImportedModel(dir, "split-00001-of-00002.gguf", () => assert.fail("must reject first")),
    { code: "INVALID_MODEL" }
  );
  assert.deepEqual(await fs.readdir(path.join(dir, "imported")), []);
  assert.deepEqual(listImportedModels(dir), []);
});
