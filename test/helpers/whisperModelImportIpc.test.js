const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dialogCalls = [];
let nextDialogResult = { canceled: true, filePaths: [] };
let userDataDir = os.tmpdir();

const controlPanelMainFrame = { id: "cp-main-frame" };
const controlPanelWebContents = { mainFrame: controlPanelMainFrame };
const controlPanelWindow = {
  isDestroyed: () => false,
  webContents: controlPanelWebContents,
};
const trustedEvent = {
  sender: controlPanelWebContents,
  senderFrame: controlPanelMainFrame,
};

require.cache[require.resolve("electron")] = {
  exports: {
    app: {
      getPath: (name) => (name === "userData" ? userDataDir : os.tmpdir()),
      getVersion: () => "1.0.0",
    },
    dialog: {
      showOpenDialog: async (...args) => {
        dialogCalls.push(args);
        return typeof nextDialogResult === "function"
          ? nextDialogResult(...args)
          : nextDialogResult;
      },
    },
    BrowserWindow: {
      fromWebContents: (wc) => (wc === controlPanelWebContents ? controlPanelWindow : null),
      getAllWindows: () => [],
    },
    ipcMain: {
      handle: () => {},
    },
  },
};

const IPCHandlers = require("../../src/helpers/ipcHandlers");
const WhisperManager = require("../../src/helpers/whisper");
const { configureInstalledModels } = require("../../src/helpers/installedModels");
const { registryData } = require("../../src/models/registryData.js");

function makeTmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wl-whisper-import-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeModelFixture(filePath, { magic, sizeBytes }) {
  const fd = fs.openSync(filePath, "w");
  try {
    const header = Buffer.alloc(4);
    if (typeof magic === "number") {
      header.writeUInt32LE(magic, 0);
    } else {
      header.write(magic, 0, 4, "ascii");
    }
    fs.writeSync(fd, header, 0, 4, 0);
    if (sizeBytes > 4) {
      fs.ftruncateSync(fd, sizeBytes);
    }
  } finally {
    fs.closeSync(fd);
  }
  return filePath;
}

function setup(t) {
  dialogCalls.length = 0;
  nextDialogResult = { canceled: true, filePaths: [] };

  const root = makeTmpDir(t);
  userDataDir = path.join(root, "userData");
  const modelsDir = path.join(root, "whisper-models");
  const srcDir = path.join(root, "src");
  const installedRecordPath = path.join(userDataDir, "installed-models.json");
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(modelsDir, { recursive: true });
  fs.mkdirSync(srcDir, { recursive: true });

  configureInstalledModels(installedRecordPath);
  t.after(() => configureInstalledModels(null));

  const whisperManager = new WhisperManager();
  whisperManager.getModelsDir = () => modelsDir;

  const activeDownloads = new Set();
  const handlers = Object.assign(Object.create(IPCHandlers.prototype), {
    whisperManager,
    windowManager: { controlPanelWindow },
    localModelDownloadStatus: {
      has: (type, model) => type === "whisper" && activeDownloads.has(model),
    },
    _whisperImportsInFlight: new Set(),
  });

  return {
    root,
    modelsDir,
    srcDir,
    installedRecordPath,
    whisperManager,
    handlers,
    activeDownloads,
  };
}

test("rejects import calls from untrusted windows before opening the native picker", async (t) => {
  const { handlers } = setup(t);

  const result = await handlers._importWhisperModel({ sender: {}, senderFrame: {} }, "tiny");

  assert.equal(result.success, false);
  assert.equal(result.code, "UNAUTHORIZED_WINDOW");
  assert.equal(dialogCalls.length, 0);
});

test("rejects unregistered Whisper model sizes before opening the native picker", async (t) => {
  const { handlers } = setup(t);

  const result = await handlers._importWhisperModel(trustedEvent, "custom-engine");

  assert.equal(result.success, false);
  assert.equal(result.code, "UNKNOWN_WHISPER_SIZE");
  assert.ok(Array.isArray(result.supportedSizes));
  assert.ok(result.supportedSizes.includes("tiny"));
  assert.equal(dialogCalls.length, 0);
});

test("imports a valid GGML .bin by standard filename, remembers it, and exposes it immediately", async (t) => {
  const { modelsDir, srcDir, installedRecordPath, whisperManager, handlers } = setup(t);
  const expectedTiny = registryData.whisperModels.tiny.expectedSizeBytes;
  const sourceFile = writeModelFixture(path.join(srcDir, "ggml-tiny.bin"), {
    magic: 0x67676d6c,
    sizeBytes: expectedTiny,
  });
  nextDialogResult = { canceled: false, filePaths: [sourceFile] };

  const result = await handlers._importWhisperModel(trustedEvent);

  assert.equal(result.success, true, result.error);
  assert.equal(result.model, "tiny");
  assert.equal(result.fileName, "ggml-tiny.bin");
  assert.equal(result.path, path.join(modelsDir, "ggml-tiny.bin"));
  assert.equal(fs.statSync(result.path).mode & 0o777, 0o600);
  assert.deepEqual(
    fs.readdirSync(modelsDir).filter((f) => f.endsWith(".part")),
    []
  );

  // Native file picker was parented to controlPanelWindow and filtered to .bin
  assert.equal(dialogCalls.length, 1);
  assert.equal(dialogCalls[0][0], controlPanelWindow);
  assert.deepEqual(dialogCalls[0][1].filters, [
    { name: "Whisper GGML (.bin)", extensions: ["bin"] },
  ]);

  // Immediately visible to WhisperManager for dictation/uploads
  const listed = await whisperManager.listWhisperModels();
  assert.equal(listed.models.find((m) => m.model === "tiny")?.downloaded, true);

  // Recorded via rememberInstalledModel
  const record = JSON.parse(fs.readFileSync(installedRecordPath, "utf8"));
  assert.ok(record[JSON.stringify(["whisperModels", "", "tiny"])]);
});

test("imports a valid GGML .bin with custom filename when an explicit registered size is selected", async (t) => {
  const { modelsDir, srcDir, handlers } = setup(t);
  const expectedTiny = registryData.whisperModels.tiny.expectedSizeBytes;
  const sourceFile = writeModelFixture(path.join(srcDir, "my-custom-whisper.bin"), {
    magic: 0x67676d6c,
    sizeBytes: expectedTiny,
  });
  nextDialogResult = { canceled: false, filePaths: [sourceFile] };

  const result = await handlers._importWhisperModel(trustedEvent, "tiny");

  assert.equal(result.success, true, result.error);
  assert.equal(result.model, "tiny");
  assert.equal(result.fileName, "ggml-tiny.bin");
  assert.equal(fs.existsSync(path.join(modelsDir, "ggml-tiny.bin")), true);
});

test("prevents overwriting an already-installed model for both explicit size and auto-detect", async (t) => {
  const { modelsDir, srcDir, handlers } = setup(t);
  const expectedTiny = registryData.whisperModels.tiny.expectedSizeBytes;
  const existingPath = path.join(modelsDir, "ggml-tiny.bin");
  fs.writeFileSync(existingPath, Buffer.from("ORIGINAL_MODEL_BYTES"));

  const explicitAttempt = await handlers._importWhisperModel(trustedEvent, "tiny");
  assert.equal(explicitAttempt.success, false);
  assert.equal(explicitAttempt.code, "ALREADY_INSTALLED");
  assert.equal(dialogCalls.length, 0);

  const sourceFile = writeModelFixture(path.join(srcDir, "ggml-tiny.bin"), {
    magic: 0x67676d6c,
    sizeBytes: expectedTiny,
  });
  nextDialogResult = { canceled: false, filePaths: [sourceFile] };

  const autoAttempt = await handlers._importWhisperModel(trustedEvent);
  assert.equal(autoAttempt.success, false);
  assert.equal(autoAttempt.code, "ALREADY_INSTALLED");
  assert.equal(fs.readFileSync(existingPath, "utf8"), "ORIGINAL_MODEL_BYTES");
});

test("rejects GGUF files (by extension and by magic bytes) with GGUF_UNSUPPORTED and no partial files", async (t) => {
  const { modelsDir, srcDir, handlers } = setup(t);
  const expectedTiny = registryData.whisperModels.tiny.expectedSizeBytes;

  const ggufExt = writeModelFixture(path.join(srcDir, "qwen3.5-4b.gguf"), {
    magic: "GGUF",
    sizeBytes: 4096,
  });
  nextDialogResult = { canceled: false, filePaths: [ggufExt] };
  const r1 = await handlers._importWhisperModel(trustedEvent);
  assert.equal(r1.success, false);
  assert.equal(r1.code, "GGUF_UNSUPPORTED");

  const disguisedGguf = writeModelFixture(path.join(srcDir, "ggml-tiny.bin"), {
    magic: "GGUF",
    sizeBytes: expectedTiny,
  });
  nextDialogResult = { canceled: false, filePaths: [disguisedGguf] };
  const r2 = await handlers._importWhisperModel(trustedEvent, "tiny");
  assert.equal(r2.success, false);
  assert.equal(r2.code, "GGUF_UNSUPPORTED");

  assert.deepEqual(fs.readdirSync(modelsDir), []);
});

test("rejects non-GGML .bin files and mismatched sizes without leaving partial files", async (t) => {
  const { modelsDir, srcDir, handlers } = setup(t);
  const expectedTiny = registryData.whisperModels.tiny.expectedSizeBytes;

  const badMagic = writeModelFixture(path.join(srcDir, "ggml-tiny.bin"), {
    magic: "NOPE",
    sizeBytes: expectedTiny,
  });
  nextDialogResult = { canceled: false, filePaths: [badMagic] };
  const r1 = await handlers._importWhisperModel(trustedEvent, "tiny");
  assert.equal(r1.success, false);
  assert.equal(r1.code, "INVALID_MODEL");

  const wrongSize = writeModelFixture(path.join(srcDir, "wrong-size.bin"), {
    magic: 0x67676d6c,
    sizeBytes: 4096,
  });
  nextDialogResult = { canceled: false, filePaths: [wrongSize] };
  const r2 = await handlers._importWhisperModel(trustedEvent, "tiny");
  assert.equal(r2.success, false);
  assert.equal(r2.code, "SIZE_MISMATCH");

  assert.deepEqual(fs.readdirSync(modelsDir), []);
});

test("refuses import while a download or another import for the same model is active", async (t) => {
  const { handlers, activeDownloads } = setup(t);

  activeDownloads.add("tiny");
  const duringDownload = await handlers._importWhisperModel(trustedEvent, "tiny");
  assert.equal(duringDownload.success, false);
  assert.equal(duringDownload.code, "DOWNLOAD_IN_PROGRESS");
  activeDownloads.delete("tiny");

  handlers._whisperImportsInFlight.add("tiny");
  const duringImport = await handlers._importWhisperModel(trustedEvent, "tiny");
  assert.equal(duringImport.success, false);
  assert.equal(duringImport.code, "IMPORT_IN_PROGRESS");
  handlers._whisperImportsInFlight.delete("tiny");
});

test("returns canceled cleanly when user dismisses the native dialog", async (t) => {
  const { handlers } = setup(t);
  nextDialogResult = { canceled: true, filePaths: [] };

  const result = await handlers._importWhisperModel(trustedEvent, "tiny");
  assert.equal(result.success, false);
  assert.equal(result.canceled, true);
});

test("enforces localModelPolicy before copying a blocked Whisper model", async (t) => {
  const { modelsDir, whisperManager, handlers } = setup(t);
  whisperManager.localModelPolicy = {
    authorize: async () => {
      throw Object.assign(new Error("Blocked by policy"), { code: "POLICY_MODEL_BLOCKED" });
    },
    release: () => {},
  };

  const result = await handlers._importWhisperModel(trustedEvent, "tiny");
  assert.equal(result.success, false);
  assert.equal(result.code, "POLICY_MODEL_BLOCKED");
  assert.equal(dialogCalls.length, 0);
  assert.deepEqual(fs.readdirSync(modelsDir), []);
});
