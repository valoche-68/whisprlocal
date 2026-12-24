const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

// Drives `accessibility-action` "model" <kind> "remove" <id> through installAccessibility
// with Electron, the model managers and llama-server faked.
async function install(t, { managed = false } = {}) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "wl-a11y-rm-"));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const catalogDir = path.join(userData, "models");
  fs.mkdirSync(catalogDir);
  const accessibilityPath = require.resolve("../../src/local/accessibility.cjs");
  delete require.cache[accessibilityPath];

  const ipcHandlers = new Map();
  const calls = {
    captionWhisperStop: 0,
    whisperDelete: [],
    parakeetDelete: [],
    catalogDelete: [],
    llamaStops: [],
    voiceRemove: [],
    speakAborted: 0,
  };
  let capturedOnAudio = null;
  const llamas = [];

  class FakeBrowserWindow {
    constructor() {
      this._destroyed = false;
      this.webContents = {
        isDestroyed: () => this._destroyed,
        send: () => {},
        setWindowOpenHandler: () => {},
        on: () => {},
      };
    }
    isDestroyed() {
      return this._destroyed;
    }
    destroy() {
      this._destroyed = true;
    }
    once() {}
    getSize() {
      return [600, 160];
    }
    getPosition() {
      return [0, 0];
    }
    setShape() {}
    showInactive() {}
  }

  class FakeWhisperManager {
    constructor() {
      this.serverManager = { isAvailable: () => true, setIdleTimeoutSeconds: () => {} };
    }
    setGpuBinaryManagers() {}
    getModelsDir() {
      return userData;
    }
    isModelDownloaded(id) {
      return ["turbo", "base"].includes(id);
    }
    async stopServer() {
      calls.captionWhisperStop += 1;
    }
    async transcribeLocalWhisper() {
      return { success: true, text: "hello" };
    }
  }

  class FakeLlamaServer {
    constructor() {
      this.ready = false;
      this.modelPath = null;
      this.startingRequest = null;
      llamas.push(this);
    }
    async start(modelPath) {
      this.ready = true;
      this.modelPath = modelPath;
    }
    async inference() {
      return "Bonjour.";
    }
    cancelInference() {}
    async stopIfServing(modelPath) {
      if (this.modelPath === modelPath) return this.stop();
    }
    async stop() {
      calls.llamaStops.push(this.modelPath);
      this.ready = false;
      this.modelPath = null;
    }
  }

  const stock = new Set(["qwen3-1.7b-q8_0", "qwen3-4b-q4_k_m"]);
  for (const id of stock) fs.writeFileSync(path.join(catalogDir, `${id}.gguf`), "x");
  const fakeCatalog = {
    default: {
      modelsDir: catalogDir,
      activeRequests: new Map(),
      ensureInitialized: () => {},
      findModelById: (id) => ({ model: { id, fileName: `${id}.gguf` }, provider: { id: "qwen" } }),
      checkModelValid: async (p) => fs.existsSync(p),
      async deleteModel(id) {
        calls.catalogDelete.push(id);
        fs.rmSync(path.join(catalogDir, `${id}.gguf`), { force: true });
      },
    },
  };

  const fakeElectron = {
    app: { getPath: () => userData },
    BrowserWindow: FakeBrowserWindow,
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    globalShortcut: { register: () => true, unregister: () => {} },
    ipcMain: {
      handle: (channel, fn) => ipcHandlers.set(channel, fn),
      removeHandler: (channel) => ipcHandlers.delete(channel),
      on: () => {},
      removeListener: () => {},
    },
    screen: {
      getCursorScreenPoint: () => ({ x: 0, y: 0 }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 720 } }),
    },
  };

  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "electron") return fakeElectron;
    if (request === "../helpers/whisper") return FakeWhisperManager;
    if (request === "../helpers/llamaServer") return FakeLlamaServer;
    if (request === "../helpers/modelManagerBridge") return fakeCatalog;
    if (request === "./liveAudio.cjs")
      return {
        listMonitors: async () => [],
        captureMonitor: async ({ onAudio }) => {
          capturedOnAudio = onAudio;
          return async () => {};
        },
      };
    if (request === "./accessibilityModels.cjs")
      return {
        createAccessibilityModels: () => ({
          listVoices: async () => ({ ok: true, installed: [], available: [] }),
          detectPiper: async () => ({ ok: true }),
          removeVoice: async (id) => {
            calls.voiceRemove.push(id);
            return id === "fr_FR-siwis-medium"
              ? { ok: true, id, freedBytes: 10 }
              : { ok: false, code: "UNKNOWN_VOICE", message: "This voice is not installed" };
          },
          dispose: async () => {},
        }),
      };
    if (request === "../helpers/ipcSender") return { isFromWindow: () => true };
    if (request === "../helpers/dragManager")
      return class {
        async stopWindowDrag() {}
      };
    if (request === "../helpers/windowConfig")
      return { WindowPositionUtil: { clampToWorkArea: (b) => b } };
    if (request === "../helpers/plasmaWorkAreas") return { plasmaWorkAreas: { resolve: (d) => d } };
    if (request === "../helpers/debugLogger")
      return { warn: () => {}, info: () => {}, debug: () => {}, error: () => {} };
    return origLoad.call(this, request, parent, isMain);
  };

  let dispose;
  try {
    const { installAccessibility } = require(accessibilityPath);
    const accessibility = await installAccessibility({
      windowManager: {
        controlPanelWindow: {
          isDestroyed: () => false,
          webContents: { isDestroyed: () => false, send: () => {} },
        },
        hotkeyManager: { once: () => {}, removeListener: () => {} },
        loadWindowContent: async () => {},
      },
      selectionManager: { readLinuxSelectionOnly: async () => "" },
      whisperManager: {
        async deleteWhisperModel(id) {
          calls.whisperDelete.push(id);
          return { success: true, model: id, deleted: true, freed_bytes: 42 };
        },
      },
      parakeetManager: {
        async deleteParakeetModel(id) {
          calls.parakeetDelete.push(id);
          return { success: true, model: id, deleted: true, freed_bytes: 7 };
        },
      },
      trayManager: { updateTrayMenu: () => {}, setCaptionActions: () => {} },
      cuda: null,
      vulkan: null,
      livePolicy: () => ({ success: true, managed }),
    });
    dispose = accessibility.dispose;
  } finally {
    Module._load = origLoad;
    delete require.cache[accessibilityPath];
  }
  t.after(() => dispose?.());
  const invoke = (action, ...args) => ipcHandlers.get("accessibility-action")({}, action, ...args);
  return {
    userData,
    catalogDir,
    calls,
    invoke,
    llama: llamas[0],
    audio: (buffer) => capturedOnAudio(buffer),
  };
}

test("removing the running recognition model stops captions and deletes only that model", async (t) => {
  const { calls, invoke, audio } = await install(t);
  assert.equal(
    (await invoke("save", { captionsEnabled: true, recognition: "turbo" })).error,
    undefined
  );
  assert.equal((await invoke("start")).error, undefined);
  await audio(Buffer.from("wav"));
  assert.equal((await invoke("get")).data.state.captions, "active");

  const stopsBefore = calls.captionWhisperStop;
  const result = await invoke("model", "recognition", "remove", "turbo");
  assert.equal(result.error, undefined, result.error);
  assert.deepEqual(result.data, {
    kind: "recognition",
    id: "turbo",
    removed: true,
    freedBytes: 42,
  });
  assert.equal((await invoke("get")).data.state.captions, "idle");
  assert.ok(calls.captionWhisperStop > stopsBefore, "caption whisper sidecar unloaded");
  assert.deepEqual(calls.whisperDelete, ["turbo"]);
  assert.deepEqual(calls.parakeetDelete, []);

  const missing = await invoke("model", "recognition", "remove", "tiny");
  assert.match(missing.error, /not found/i);
  assert.match((await invoke("model", "recognition", "remove", "nope")).error, /unknown/i);
  assert.deepEqual(calls.whisperDelete, ["turbo"]);
});

test("removing a stock translator unloads it and deletes it through the shared catalog", async (t) => {
  const { calls, invoke, catalogDir, llama, audio } = await install(t);
  await invoke("save", {
    captionsEnabled: true,
    captionSource: "en",
    captionTarget: "fr",
    translator: "qwen3-1.7b-q8_0",
  });
  await invoke("start");
  await audio(Buffer.from("wav"));
  assert.equal(llama.modelPath, path.join(catalogDir, "qwen3-1.7b-q8_0.gguf"));

  const result = await invoke("model", "translation", "remove", "qwen3-1.7b-q8_0");
  assert.equal(result.error, undefined, result.error);
  assert.equal(result.data.shared, true);
  assert.equal(llama.modelPath, null);
  assert.deepEqual(calls.catalogDelete, ["qwen3-1.7b-q8_0"]);
  assert.ok(fs.existsSync(path.join(catalogDir, "qwen3-4b-q4_k_m.gguf")), "other stock model kept");
  assert.equal((await invoke("get")).data.state.captions, "idle");

  const again = await invoke("model", "translation", "remove", "qwen3-1.7b-q8_0");
  assert.match(again.error, /not installed/i);
  // A registry model outside the accessibility translator list is never removed here.
  assert.ok((await invoke("model", "translation", "remove", "qwen3-32b-q4_k_m")).error);
  assert.deepEqual(calls.catalogDelete, ["qwen3-1.7b-q8_0"]);

  const models = (await invoke("models")).data;
  assert.ok(models.recognition.every((m) => m.shared === true));
  assert.ok(models.translation.filter((m) => !m.id.endsWith(".gguf")).every((m) => m.shared));
});

test("a stale Hub deletion cannot remove a new translator imported under the same name", async (t) => {
  const { invoke, userData } = await install(t, { managed: true });
  const dir = path.join(userData, "accessibility", "translation");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "mine.gguf");
  fs.writeFileSync(file, "old");
  const identity = async () =>
    (await invoke("models")).data.translation.find((model) => model.id === "mine.gguf")
      .fileIdentity;
  const old = await identity();
  assert.ok(old);
  fs.writeFileSync(file + ".new", "new");
  fs.renameSync(file + ".new", file);
  const stale = await invoke("model", "translation", "remove", "mine.gguf", old);
  assert.match(stale.error, /changed/);
  assert.equal(fs.readFileSync(file, "utf8"), "new");
  const fresh = await invoke("model", "translation", "remove", "mine.gguf", await identity());
  assert.equal(fresh.data.removed, true);
});

test("removing an imported translator deletes only its own file and unloads it", async (t) => {
  const { invoke, userData, llama } = await install(t, { managed: true });
  const dir = path.join(userData, "accessibility", "translation");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "mine.gguf"), "x");
  fs.writeFileSync(path.join(dir, "other.gguf"), "y");
  llama.ready = true;
  llama.modelPath = path.join(dir, "mine.gguf");

  // Allowed under managed policy: it only frees disk space.
  const result = await invoke("model", "translation", "remove", "mine.gguf");
  assert.equal(result.error, undefined, result.error);
  assert.equal(llama.modelPath, null);
  assert.deepEqual(fs.readdirSync(dir), ["other.gguf"]);

  for (const id of ["../models/qwen3-4b-q4_k_m.gguf", "missing.gguf", "", null])
    assert.ok((await invoke("model", "translation", "remove", id)).error, String(id));
  assert.deepEqual(fs.readdirSync(dir), ["other.gguf"]);
});

test("removing a voice delegates to the voice store and reports unknown voices", async (t) => {
  const { calls, invoke } = await install(t);
  const result = await invoke("model", "voice", "remove", "fr_FR-siwis-medium");
  assert.equal(result.error, undefined, result.error);
  assert.deepEqual(result.data, {
    kind: "voice",
    id: "fr_FR-siwis-medium",
    removed: true,
    freedBytes: 10,
  });
  assert.match((await invoke("model", "voice", "remove", "nope")).error, /not installed/);
  assert.match((await invoke("model", "engine", "remove", "x")).error, /Invalid model action/);
  assert.deepEqual(calls.voiceRemove, ["fr_FR-siwis-medium", "nope"]);
});
