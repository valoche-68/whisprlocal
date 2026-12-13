const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");

const ParakeetManager = require("../../src/helpers/parakeet");

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wl-parakeet-delete-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const modelDir = path.join(root, "parakeet-tdt-0.6b-v3");
  const cohereDir = path.join(root, "cohere-transcribe-03-2026");
  await fs.mkdir(modelDir, { recursive: true });
  await fs.mkdir(cohereDir, { recursive: true });
  await fs.writeFile(path.join(modelDir, "encoder.int8.onnx"), Buffer.alloc(1024));
  await fs.writeFile(path.join(cohereDir, "encoder.int8.onnx.data"), Buffer.alloc(2048));

  const manager = Object.create(ParakeetManager.prototype);
  manager.currentDownloadProcess = null;
  manager.getModelsDir = () => root;
  manager.serverManager = {
    wsServer: {
      process: {},
      ready: true,
      modelName: "parakeet-tdt-0.6b-v3",
      starting: null,
      startupPromise: null,
      activeTranscriptions: new Set(),
    },
  };
  manager.stopCalls = 0;
  manager.stopServer = async () => {
    await fs.access(modelDir);
    manager.stopCalls += 1;
    manager.serverManager.wsServer.process = null;
    manager.serverManager.wsServer.ready = false;
    manager.serverManager.wsServer.modelName = null;
  };
  return { manager, root, modelDir, cohereDir };
}

test("deleteAllParakeetModels refuses active downloads and busy transcriptions without deleting files", async (t) => {
  const { manager, modelDir, cohereDir } = await fixture(t);

  manager.currentDownloadProcess = { model: "parakeet-tdt-0.6b-v3" };
  let result = await manager.deleteAllParakeetModels();
  assert.equal(result.success, false);
  assert.match(result.error, /download/i);
  assert.equal(manager.stopCalls, 0);
  await fs.access(modelDir);
  manager.currentDownloadProcess = null;

  manager.serverManager.wsServer.activeTranscriptions.add(() => {});
  result = await manager.deleteAllParakeetModels();
  assert.equal(result.success, false);
  assert.match(result.error, /active transcription/i);
  assert.equal(manager.stopCalls, 0);
  await fs.access(modelDir);
  manager.serverManager.wsServer.activeTranscriptions.clear();

  manager.serverManager.wsServer.startupPromise = Promise.resolve();
  result = await manager.deleteAllParakeetModels();
  assert.equal(result.success, false);
  assert.match(result.error, /active transcription/i);
  assert.equal(manager.stopCalls, 0);
  await fs.access(cohereDir);
  manager.serverManager.wsServer.startupPromise = null;
});

test("deleteAllParakeetModels stops an idle parakeet-ws-server before removing model directories", async (t) => {
  const { manager, modelDir, cohereDir } = await fixture(t);

  const result = await manager.deleteAllParakeetModels();
  assert.equal(result.success, true);
  assert.equal(result.deleted_count, 2);
  assert.equal(result.freed_bytes, 3072);
  assert.equal(manager.stopCalls, 1);
  await assert.rejects(fs.access(modelDir), { code: "ENOENT" });
  await assert.rejects(fs.access(cohereDir), { code: "ENOENT" });
});
