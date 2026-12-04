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

// ---- Header-based detection (no size picker) and Hugging Face downloads ----

function ggmlHeader({ vocab = 51865, state, audioLayers, textLayers, mels = 80, ftype = 1 }) {
  const buf = Buffer.alloc(48);
  buf.writeUInt32LE(0x67676d6c, 0);
  [vocab, 1500, state, 6, audioLayers, 448, state, 6, textLayers, mels, ftype].forEach((v, i) =>
    buf.writeInt32LE(v, 4 + i * 4)
  );
  return buf;
}
const TINY = { state: 384, audioLayers: 4, textLayers: 4 };
const BASE = { state: 512, audioLayers: 6, textLayers: 6 };

function writeRealHeaderFixture(filePath, headerOpts, sizeBytes) {
  fs.writeFileSync(filePath, ggmlHeader(headerOpts));
  fs.truncateSync(filePath, sizeBytes);
  return filePath;
}

test("detects the Whisper size from the GGML header whatever the file is called", async (t) => {
  const { modelsDir, srcDir, handlers } = setup(t);
  const sourceFile = writeRealHeaderFixture(
    path.join(srcDir, "downloaded (1).bin"),
    BASE,
    registryData.whisperModels.base.expectedSizeBytes
  );
  nextDialogResult = { canceled: false, filePaths: [sourceFile] };

  const result = await handlers._importWhisperModel(trustedEvent);
  assert.equal(result.success, true, result.error);
  assert.equal(result.model, "base");
  assert.equal(fs.existsSync(path.join(modelsDir, "ggml-base.bin")), true);
});

test("the header wins over a misleading file name and English-only models are refused", async (t) => {
  const { modelsDir, srcDir, handlers } = setup(t);
  const misnamed = writeRealHeaderFixture(
    path.join(srcDir, "ggml-base.bin"),
    TINY,
    registryData.whisperModels.tiny.expectedSizeBytes
  );
  nextDialogResult = { canceled: false, filePaths: [misnamed] };
  const r1 = await handlers._importWhisperModel(trustedEvent);
  assert.equal(r1.success, true, r1.error);
  assert.equal(r1.model, "tiny");
  assert.equal(fs.existsSync(path.join(modelsDir, "ggml-base.bin")), false);

  const english = writeRealHeaderFixture(
    path.join(srcDir, "ggml-small.bin"),
    { vocab: 51864, ...BASE },
    registryData.whisperModels.base.expectedSizeBytes
  );
  nextDialogResult = { canceled: false, filePaths: [english] };
  const r2 = await handlers._importWhisperModel(trustedEvent);
  assert.equal(r2.success, false);
  assert.equal(r2.code, "UNSUPPORTED_WHISPER_VARIANT");
  assert.equal(r2.reason, "english-only");
});

test("a legacy explicit size must agree with the file header", async (t) => {
  const { modelsDir, srcDir, handlers } = setup(t);
  const tinyFile = writeRealHeaderFixture(
    path.join(srcDir, "x.bin"),
    TINY,
    registryData.whisperModels.tiny.expectedSizeBytes
  );
  nextDialogResult = { canceled: false, filePaths: [tinyFile] };
  const result = await handlers._importWhisperModel(trustedEvent, "base");
  assert.equal(result.success, false);
  assert.equal(result.code, "SIZE_MISMATCH");
  assert.deepEqual(fs.readdirSync(modelsDir), []);
});

const HUB_SHA = "c".repeat(40);

test("the shared explorer resolves links and serves filtered discovery to the control panel", async (t) => {
  const { handlers } = setup(t);
  const requests = [];
  handlers._hubFetchJson = async (url) => {
    requests.push(new URL(url));
    if (new URL(url).pathname === "/api/models") {
      return [
        { id: "ggerganov/whisper.cpp", siblings: [{ rfilename: "ggml-base.bin" }] },
        { id: "ggerganov/no-checksum", siblings: [{ rfilename: "ggml-base.bin" }] },
        { id: "other/speech", siblings: [{ rfilename: "ggml-base.bin" }] },
      ];
    }
    return {
      id: new URL(url).pathname.slice("/api/models/".length),
      sha: HUB_SHA,
      siblings: [
        {
          rfilename: "ggml-base.bin",
          lfs: { sha256: url.includes("no-checksum") ? "" : "a".repeat(64) },
        },
        { rfilename: "ggml-base.en.bin" },
      ],
    };
  };
  const link = `https://huggingface.co/ggerganov/whisper.cpp/blob/${HUB_SHA}/ggml-base.bin`;
  assert.equal(
    (await handlers._handleHuggingFaceModels({}, "search", "whisper", link)).code,
    "UNAUTHORIZED_WINDOW"
  );
  assert.deepEqual(
    await handlers._handleHuggingFaceModels(trustedEvent, "search", "whisper", link),
    {
      success: true,
      repo: "ggerganov/whisper.cpp",
      path: "ggml-base.bin",
      revision: HUB_SHA,
    }
  );
  assert.equal(requests.length, 0);
  const search = await handlers._handleHuggingFaceModels(
    trustedEvent,
    "search",
    "whisper",
    "whisper",
    "created"
  );
  assert.deepEqual(
    search.repos.map((repo) => repo.id),
    ["ggerganov/whisper.cpp"]
  );
  assert.equal(requests[0].searchParams.get("sort"), "createdAt");
  assert.equal(search.repos[0].listing.revision, HUB_SHA);
  assert.deepEqual(
    search.repos[0].listing.files.map((file) => file.path),
    ["ggml-base.bin"]
  );
  assert.ok(requests.every((request) => !request.pathname.includes("other/speech")));
});

function hubSetup(t, { header = BASE, siblings } = {}) {
  const ctx = setup(t);
  const sizeBytes = registryData.whisperModels.base.expectedSizeBytes;
  const fileBytes = Buffer.concat([ggmlHeader(header), Buffer.alloc(1024)]);
  const sha256 = require("node:crypto").createHash("sha256").update(fileBytes).digest("hex");
  const requests = [];
  const progress = [];
  ctx.handlers.windowManager.sendToControlPanel = (channel, payload) =>
    progress.push([channel, payload]);
  ctx.handlers.localModelDownloadStatus = {
    has: () => false,
    start: () => {},
    update: () => ({ sequence: 1 }),
    finish: () => ({ sequence: 1 }),
  };
  ctx.handlers._hubFetchJson = async (url) => {
    requests.push(url);
    if (url.includes("/api/models?")) return [{ id: "ggerganov/whisper.cpp" }];
    return {
      id: "ggerganov/whisper.cpp",
      sha: HUB_SHA,
      siblings: siblings || [{ rfilename: "ggml-base.bin", lfs: { sha256, size: sizeBytes } }],
    };
  };
  ctx.handlers._hubFetchHead = async (url, bytes) => {
    requests.push(url);
    return fileBytes.subarray(0, bytes);
  };
  ctx.handlers._hubDownloadFile = async (url, dest, options) => {
    requests.push(url);
    assert.equal(options.expectedSha256, sha256);
    options.onProgress?.(512, 1024);
    fs.writeFileSync(dest, fileBytes);
    return dest;
  };
  return { ...ctx, requests, progress, sha256 };
}

test("Hub search and listing need the control panel and use only huggingface.co", async (t) => {
  const { handlers, requests } = hubSetup(t);
  assert.equal(
    (await handlers._searchHuggingFaceWhisper({ sender: {}, senderFrame: {} }, "x")).code,
    "UNAUTHORIZED_WINDOW"
  );
  const empty = await handlers._searchHuggingFaceWhisper(trustedEvent, "");
  assert.deepEqual(
    empty.repos.map((r) => r.id),
    ["ggerganov/whisper.cpp"]
  );
  assert.equal(requests.length, 0, "the default list needs no network");
  const search = await handlers._searchHuggingFaceWhisper(trustedEvent, "large");
  assert.equal(search.success, true);
  const listing = await handlers._listHuggingFaceWhisperFiles(
    trustedEvent,
    "ggerganov/whisper.cpp"
  );
  assert.equal(listing.success, true);
  assert.equal(listing.files[0].slot, "base");
  assert.ok(requests.every((url) => new URL(url).origin === "https://huggingface.co"));
  assert.equal(
    (await handlers._listHuggingFaceWhisperFiles(trustedEvent, "../etc")).code,
    "INVALID_REPO"
  );
});

test("Hub download installs into the slot the header names, at a pinned revision", async (t) => {
  const { handlers, modelsDir, requests, progress, installedRecordPath } = hubSetup(t);
  const result = await handlers._downloadHuggingFaceWhisperFile(trustedEvent, {
    repo: "ggerganov/whisper.cpp",
    path: "ggml-base.bin",
    sha256: "f".repeat(64), // renderer-supplied extras are ignored
  });
  assert.equal(result.success, true, result.error);
  assert.equal(result.model, "base");
  assert.equal(fs.existsSync(path.join(modelsDir, "ggml-base.bin")), true);
  assert.deepEqual(
    fs.readdirSync(modelsDir).filter((f) => f.startsWith(".hub-")),
    []
  );
  assert.ok(requests.some((url) => url.includes(`/resolve/${HUB_SHA}/ggml-base.bin`)));
  assert.ok(
    progress.some(
      ([channel, p]) => channel === "whisper-download-progress" && p.type === "complete"
    )
  );
  const record = JSON.parse(fs.readFileSync(installedRecordPath, "utf8"));
  assert.ok(record[JSON.stringify(["whisperModels", "", "base"])]);
  assert.equal(handlers.whisperManager.currentDownloadProcess, null);

  const again = await handlers._downloadHuggingFaceWhisperFile(trustedEvent, {
    repo: "ggerganov/whisper.cpp",
    path: "ggml-base.bin",
  });
  assert.equal(again.code, "ALREADY_INSTALLED");
});

test("Hub download refuses untrusted publishers, mismatched headers and busy slots", async (t) => {
  const { handlers, modelsDir } = hubSetup(t, { header: TINY });
  const untrusted = await handlers._downloadHuggingFaceWhisperFile(trustedEvent, {
    repo: "someone/whisper-ggml",
    path: "ggml-base.bin",
  });
  assert.equal(untrusted.code, "UNTRUSTED_PUBLISHER");

  // File named base, header says tiny: tiny's expected size does not fit base's bytes.
  const mismatch = await handlers._downloadHuggingFaceWhisperFile(trustedEvent, {
    repo: "ggerganov/whisper.cpp",
    path: "ggml-base.bin",
  });
  assert.equal(mismatch.success, false);
  assert.equal(mismatch.code, "SIZE_MISMATCH");
  assert.deepEqual(fs.readdirSync(modelsDir), []);

  handlers.whisperManager.currentDownloadProcess = { model: "small" };
  const { handlers: h2 } = hubSetup(t);
  h2.whisperManager.currentDownloadProcess = { model: "small" };
  const busy = await h2._downloadHuggingFaceWhisperFile(trustedEvent, {
    repo: "ggerganov/whisper.cpp",
    path: "ggml-base.bin",
  });
  assert.equal(busy.code, "DOWNLOAD_IN_PROGRESS");
});

test("Hub progress belongs to the main process until a download completes", async (t) => {
  const { handlers } = setup(t);
  const events = [];
  handlers.windowManager.sendToControlPanel = (channel, state) => events.push([channel, state]);
  const request = { repo: "ggerganov/whisper.cpp", path: "ggml-base.bin" };
  let release;
  handlers._downloadHuggingFaceWhisperFile = async (_event, file, progress) => {
    assert.equal(file, request);
    progress(15, 50);
    await new Promise((resolve) => { release = resolve; });
    progress(50, 50);
    return { success: true, model: "base" };
  };
  const pending = handlers._trackHubDownload(trustedEvent, "whisper", request);
  assert.equal(handlers._hubDownloadJobs.get("whisper").percentage, 30);
  assert.equal((await handlers._trackHubDownload(trustedEvent, "whisper", request)).code, "DOWNLOAD_IN_PROGRESS");
  release();
  assert.equal((await pending).model, "base");
  assert.deepEqual(events.map(([, state]) => state.job?.percentage ?? null), [null, 30, 100, null]);
  assert.equal(events.at(-1)[1].finished.result.model, "base");
  assert.equal(handlers._hubDownloadJobs.size, 0);
});
