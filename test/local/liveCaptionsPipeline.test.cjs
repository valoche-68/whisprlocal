const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const {
  normalizeLanguageCode,
  extractResultLanguage,
  resolveTranslationPlan,
  translationMessages,
  translationMaxTokens,
  cleanTranslationOutput,
} = require("../../src/local/accessibilityLanguages.cjs");

const {
  createAudioSegmenter,
  enqueueSegment,
  hasAudio,
  wav,
} = require("../../src/local/liveAudio.cjs");

const SAMPLE_RATE = 16_000;
const BYTES_PER_MS = (SAMPLE_RATE * 2) / 1000;

function makePcm(ms, amplitude = 0) {
  const samples = Math.round((SAMPLE_RATE * ms) / 1000);
  const buf = Buffer.alloc(samples * 2);
  if (amplitude > 0) {
    for (let i = 0; i < samples; i++) {
      // 440 Hz tone at requested amplitude gives stable RMS = amplitude / sqrt(2)
      const value = Math.round(amplitude * Math.sin((2 * Math.PI * 440 * i) / SAMPLE_RATE));
      buf.writeInt16LE(Math.max(-32768, Math.min(32767, value)), i * 2);
    }
  }
  return buf;
}

test("normalizeLanguageCode and extractResultLanguage handle ISO codes, locales and Whisper names", () => {
  assert.equal(normalizeLanguageCode("fr"), "fr");
  assert.equal(normalizeLanguageCode("fr-FR"), "fr");
  assert.equal(normalizeLanguageCode("pt_BR"), "pt");
  assert.equal(normalizeLanguageCode("English"), "en");
  assert.equal(normalizeLanguageCode("French"), "fr");
  assert.equal(normalizeLanguageCode("français"), "fr");
  assert.equal(normalizeLanguageCode("Spanish"), "es");
  assert.equal(normalizeLanguageCode("Portuguese"), "pt");
  assert.equal(normalizeLanguageCode("German"), "de");
  assert.equal(normalizeLanguageCode("auto"), null);
  assert.equal(normalizeLanguageCode("original"), null);
  assert.equal(normalizeLanguageCode(""), null);

  assert.equal(extractResultLanguage({ text: "Bonjour", language: "french" }), "fr");
  assert.equal(extractResultLanguage({ text: "Hello", detectedLanguage: "en-US" }), "en");
  assert.equal(extractResultLanguage({ text: "Hola", detected_language: "es" }), "es");
  assert.equal(extractResultLanguage({ text: "Olá", result: { language: "pt" } }), "pt");
  assert.equal(extractResultLanguage({ text: "Bonjour" }), null);
});

test("resolveTranslationPlan skips a declared or detected match and keeps translation if the language is unknown", () => {
  assert.equal(
    resolveTranslationPlan({ text: "Hello", source: "en", target: "original" }).skip,
    true
  );
  assert.equal(resolveTranslationPlan({ text: "Bonjour", source: "fr", target: "fr" }).skip, true);

  // Authoritative Whisper detected language in auto mode
  const detectedSame = resolveTranslationPlan({
    text: "OK",
    source: "auto",
    target: "fr",
    detectedLanguage: "french",
  });
  assert.equal(detectedSame.skip, true);
  assert.equal(detectedSame.reason, "detected-same-language");

  const detectedDiff = resolveTranslationPlan({
    text: "Bonjour tout le monde",
    source: "auto",
    target: "fr",
    detectedLanguage: "english",
  });
  assert.equal(detectedDiff.skip, false);
  assert.equal(detectedDiff.source, "en");

  const detectedOther = resolveTranslationPlan({
    text: "Guten Tag, wie geht es dir?",
    source: "auto",
    target: "fr",
    detectedLanguage: "german",
  });
  assert.equal(detectedOther.skip, false);
  assert.equal(detectedOther.source, "de");

  // An absent language result is not enough to infer a match.
  assert.equal(
    resolveTranslationPlan({
      text: "Bonjour, comment allez-vous aujourd'hui ?",
      source: "auto",
      target: "fr",
    }).skip,
    false
  );

  // Non-linguistic text skips model
  assert.equal(
    resolveTranslationPlan({ text: "2026 - 12:30!", source: "en", target: "fr" }).skip,
    true
  );
});

test("declared source language takes precedence over detected metadata", () => {
  const explicit = resolveTranslationPlan({
    text: "Merci beaucoup",
    source: "en",
    target: "fr",
    detectedLanguage: "fr",
  });
  assert.equal(explicit.skip, false);
  assert.equal(explicit.source, "en");
});

test("translationMessages, translationMaxTokens, and cleanTranslationOutput keep live replies compact and clean", () => {
  const msgs1 = translationMessages("Hello world", "en", "fr", { live: true });
  const msgs2 = translationMessages("Good morning", "en", "fr", { live: true });
  assert.equal(msgs1[0].role, "system");
  assert.equal(msgs1[0].content, msgs2[0].content);
  assert.equal(msgs1[1].role, "user");
  assert.equal(msgs1[1].content, "Hello world");

  const shortTokens = translationMaxTokens("Hello world", { live: true });
  const longTokens = translationMaxTokens("a".repeat(600), { live: true });
  const readTokens = translationMaxTokens("a".repeat(750), { live: false });
  assert.ok(shortTokens >= 48 && shortTokens <= 80, `unexpected shortTokens=${shortTokens}`);
  assert.equal(longTokens, 256);
  assert.ok(readTokens >= 600 && readTokens <= 768, `unexpected readTokens=${readTokens}`);

  assert.equal(
    cleanTranslationOutput("<think>reasoning step</think>\nBonjour le monde\n!", { live: true }),
    "Bonjour le monde !"
  );
  assert.equal(cleanTranslationOutput("<think>unterminated reasoning", { live: true }), "");
  assert.equal(
    cleanTranslationOutput('"Bonjour le monde"', { live: true, sourceText: "Hello world" }),
    "Bonjour le monde"
  );
  assert.equal(
    cleanTranslationOutput('"Bonjour"', { live: true, sourceText: '"Hello"' }),
    '"Bonjour"'
  );
});

test("audio segmenter skips silence and brief clicks, flushes quickly on natural pauses with pre-roll", () => {
  const seg = createAudioSegmenter();
  // 2 seconds of silence emits nothing
  assert.deepEqual(seg.push(makePcm(2000, 0)), []);

  // Single 100 ms click followed by silence emits nothing
  assert.deepEqual(seg.push(Buffer.concat([makePcm(100, 2000), makePcm(600, 0)])), []);

  // 500 ms silence + 1400 ms speech + 300 ms pause -> flushes immediately after 300 ms pause!
  const out = seg.push(Buffer.concat([makePcm(500, 0), makePcm(1400, 2000), makePcm(300, 0)]));
  assert.equal(out.length, 1);
  // 200 ms pre-roll + 1400 ms speech + 150 ms kept trailing silence = 1750 ms
  const durationMs = out[0].length / BYTES_PER_MS;
  assert.ok(durationMs >= 1650 && durationMs <= 1850, `unexpected durationMs=${durationMs}`);
  assert.equal(hasAudio(out[0]), true);
  assert.equal(wav(out[0]).subarray(0, 4).toString(), "RIFF");
});

test("audio segmenter splits continuous speech at soft breath or lowest-energy valley without losing carryover", () => {
  // Soft max + brief 150 ms breath flushes cleanly without waiting for hardMax
  const softSeg = createAudioSegmenter();
  const softOut = softSeg.push(
    Buffer.concat([makePcm(300, 0), makePcm(3100, 2500), makePcm(150, 0)])
  );
  assert.equal(softOut.length, 1);
  const softMs = softOut[0].length / BYTES_PER_MS;
  assert.ok(softMs >= 3200 && softMs <= 3600, `unexpected softMs=${softMs}`);

  // Continuous speech hitting hardMax splits at an explicit valley inside the search window
  const hardSeg = createAudioSegmenter();
  const speechBeforeValley = makePcm(4100, 3000);
  const valley = makePcm(100, 250); // distinct quiet dip between words (still > silenceThreshold)
  const speechAfterValley = makePcm(650, 3000);
  const chunks = Buffer.concat([makePcm(200, 0), speechBeforeValley, valley, speechAfterValley]);
  const emitted = hardSeg.push(chunks);
  assert.equal(emitted.length, 1);
  // Split should land at the valley (~200 preRoll + 4100 + 100 = 4400 ms), leaving ~650 ms carried over
  const emittedMs = emitted[0].length / BYTES_PER_MS;
  assert.ok(emittedMs >= 4250 && emittedMs <= 4500, `expected valley split, got ${emittedMs}ms`);
  // Carried-over tail flushes when silence arrives!
  const tailOut = hardSeg.push(makePcm(500, 0));
  assert.equal(tailOut.length, 1);
  const tailMs = tailOut[0].length / BYTES_PER_MS;
  assert.ok(tailMs >= 700 && tailMs <= 900, `expected carried-over speech, got ${tailMs}ms`);
});

test("audio segmenter adapts to consumer backlog, coalesces short queued segments, and bounds queue", () => {
  const seg = createAudioSegmenter();
  // While busy, a 1000 ms utterance + 350 ms pause is held (not prematurely chopped)
  const held = seg.push(Buffer.concat([makePcm(200, 0), makePcm(1000, 2500), makePcm(400, 0)]), {
    busy: true,
  });
  assert.equal(held.length, 0);
  // The instant consumer becomes idle, flushIfReady releases it immediately
  const ready = seg.flushIfReady({ busy: false });
  assert.ok(ready && ready.length > 0);

  // Enqueue coalesces consecutive short segments instead of dropping dialogue
  const queue = [];
  enqueueSegment(queue, makePcm(1500, 1000));
  enqueueSegment(queue, makePcm(1500, 1000));
  assert.equal(queue.length, 1);
  assert.equal(queue[0].length / BYTES_PER_MS, 3000);

  // Under sustained overload, queue stays bounded to maxQueued (drops oldest stale audio)
  enqueueSegment(queue, makePcm(4000, 1000));
  enqueueSegment(queue, makePcm(4500, 1000));
  assert.equal(queue.length, 2);
  assert.equal(queue[0].length / BYTES_PER_MS, 4000);
  assert.equal(queue[1].length / BYTES_PER_MS, 4500);
});

test("accessibility startCaptions skips LLM for same-language (explicit & auto), uses fast no-think inference, preserves 5s release and Piper", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wl-captions-test-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(tmpDir, "accessibility.json"),
    JSON.stringify({ speechEnabled: true, shortcut: "Control+Alt+W" })
  );
  const kdeReady = Promise.withResolvers();
  const registeredReadAloud = [];
  let shortcutConflict = false;
  const hotkeyManager = {
    useKDE: true,
    registrationReady: kdeReady.promise,
    kdeManager: {
      registerKeybinding: async (shortcut, slot) => {
        registeredReadAloud.push({ shortcut, slot });
        return shortcutConflict ? "conflict" : true;
      },
      unregisterKeybinding: async () => {},
    },
  };
  const shortcutUpdates = [];

  const accessibilityPath = require.resolve("../../src/local/accessibility.cjs");
  delete require.cache[accessibilityPath];

  const ipcHandlers = new Map();
  const published = [];
  const whisperCalls = [];
  const llamaStarts = [];
  const llamaInferences = [];
  const llamaOptions = [];
  const whisperIdleTimeouts = [];
  const spoken = [];
  let capturedOnAudio = null;
  let whisperResultQueue = [];

  class FakeBrowserWindow {
    constructor() {
      this._destroyed = false;
      this.webContents = {
        isDestroyed: () => this._destroyed,
        send: (_channel, state) => published.push(state),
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
      this.serverManager = {
        isAvailable: () => true,
        setIdleTimeoutSeconds: (sec) => whisperIdleTimeouts.push(sec),
      };
    }
    setGpuBinaryManagers() {}
    getModelsDir() {
      return tmpDir;
    }
    isModelDownloaded() {
      return true;
    }
    async stopServer() {}
    async transcribeLocalWhisper(_audio, options) {
      whisperCalls.push(options);
      return whisperResultQueue.shift() ?? { success: false };
    }
  }

  class FakeLlamaServer {
    constructor(opts) {
      llamaOptions.push(opts);
      this.ready = false;
      this.modelPath = null;
    }
    async start(modelPath, opts) {
      llamaStarts.push({ modelPath, opts });
      this.ready = true;
      this.modelPath = modelPath;
    }
    async inference(messages, opts) {
      llamaInferences.push({ messages, opts });
      return "<think>plan</think>\nBonjour tout le monde.";
    }
    cancelInference() {}
    async stop() {
      this.ready = false;
      this.modelPath = null;
    }
  }

  const fakeElectron = {
    app: { getPath: () => tmpDir },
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
      getDisplayNearestPoint: () => ({
        workArea: { x: 0, y: 0, width: 1280, height: 720 },
      }),
    },
  };

  const fakeCatalog = {
    default: {
      modelsDir: tmpDir,
      ensureInitialized: () => {},
      findModelById: (id) => ({ model: { id, fileName: `${id}.gguf` } }),
      checkModelValid: async () => true,
    },
  };

  const fakeLiveAudio = {
    listMonitors: async () => ["default.monitor"],
    captureMonitor: async ({ onAudio, onError }) => {
      capturedOnAudio = async (audio) => {
        try {
          await onAudio(audio);
        } catch (error) {
          onError(error);
          await new Promise(setImmediate);
        }
      };
      return async () => {};
    },
  };

  const fakeAccessibilityModels = {
    createAccessibilityModels: () => ({
      listVoices: async () => ({
        ok: true,
        installed: [{ id: "fr_FR-siwis-medium", locale: "fr_FR", language: "fr" }],
        available: [],
      }),
      detectPiper: async () => ({ ok: true }),
      speak: async (text, opts) => {
        spoken.push({ text, opts });
        return { ok: true };
      },
      dispose: async () => {},
    }),
  };

  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "electron") return fakeElectron;
    if (request === "../helpers/whisper") return FakeWhisperManager;
    if (request === "../helpers/llamaServer") return FakeLlamaServer;
    if (request === "../helpers/modelManagerBridge") return fakeCatalog;
    if (request === "./liveAudio.cjs") return fakeLiveAudio;
    if (request === "./accessibilityModels.cjs") return fakeAccessibilityModels;
    if (request === "../helpers/ipcSender")
      return { isFromWindow: (event, win) => Boolean(win && event.window === win) };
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
    const controlPanelWindow = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        send: (_channel, _state, _settings, available) => shortcutUpdates.push(available),
      },
    };
    const accessibility = await installAccessibility({
      windowManager: {
        controlPanelWindow,
        hotkeyManager,
        loadWindowContent: async () => {},
      },
      selectionManager: { readLinuxSelectionOnly: async () => "" },
      whisperManager: {},
      trayManager: { updateTrayMenu: () => {}, setCaptionActions: () => {} },
      cuda: null,
      vulkan: null,
      livePolicy: () => ({ success: true, managed: false }),
    });
    dispose = accessibility.dispose;

    // 5-second idle release is preserved on both Whisper and Llama
    assert.deepEqual(whisperIdleTimeouts, [5]);
    assert.equal(llamaOptions[0].idleTimeoutMs, 5000);

    const invoke = (action, ...args) =>
      ipcHandlers.get("accessibility-action")({ window: controlPanelWindow }, action, ...args);

    // KDE never emits "hotkey-loaded" on success. Restore the enabled shortcut once ready.
    const restored = accessibility.restoreShortcut();
    const beforeReady = await invoke("get");
    const registrationsBeforeReady = [...registeredReadAloud];
    kdeReady.resolve();
    await restored;
    assert.equal(beforeReady.data.settings.speechEnabled, true);
    assert.equal(beforeReady.data.shortcutAvailable, false);
    assert.deepEqual(registrationsBeforeReady, []);
    await accessibility.restoreShortcut();
    assert.deepEqual(registeredReadAloud, [{ shortcut: "Control+Alt+W", slot: "readAloud" }]);
    assert.equal((await invoke("get")).data.shortcutAvailable, true);

    // 1. Auto -> FR: Whisper reports French -> skip LLM completely
    const saveRes = await invoke("save", {
      captionsEnabled: true,
      speechEnabled: true,
      captionSource: "auto",
      captionTarget: "fr",
      speechSource: "en",
      speechTarget: "fr",
    });
    assert.equal(saveRes.error, undefined, saveRes.error);
    const startRes = await invoke("start");
    assert.equal(startRes.error, undefined, startRes.error);
    assert.ok(capturedOnAudio, JSON.stringify(published));

    whisperResultQueue.push({
      success: true,
      text: "Salut la compagnie !",
      language: "french",
    });
    await capturedOnAudio(Buffer.from("wav1"));
    assert.equal(llamaStarts.length, 0);
    assert.equal(llamaInferences.length, 0);
    assert.equal(published.at(-1).lines.at(-1), "Salut la compagnie !");

    assert.equal(whisperCalls.at(-1).includeLanguage, true);

    // 2. Auto -> FR: Whisper reports English -> runs fast no-think translation and strips <think>
    whisperResultQueue.push({
      success: true,
      text: "Hello everyone, welcome back.",
      language: "english",
    });
    await capturedOnAudio(Buffer.from("wav3"));
    assert.equal(llamaStarts.length, 1);
    assert.equal(llamaStarts[0].opts.contextSize, 2048);
    assert.equal(llamaStarts[0].opts.cacheRamMiB, 128);
    assert.equal(llamaInferences.length, 1);
    assert.equal(llamaInferences[0].opts.disableThinking, true);
    assert.equal(llamaInferences[0].opts.temperature, 0);
    assert.equal(llamaInferences[0].opts.requireCompleteOutput, false);
    assert.ok(llamaInferences[0].opts.max_tokens <= 256);
    assert.equal(llamaInferences[0].messages[0].role, "system");
    assert.equal(published.at(-1).lines.at(-1), "Bonjour tout le monde.");

    // 3. Explicit same-language (en -> en) also skips LLM
    await invoke("stop");
    await invoke("save", { captionSource: "en", captionTarget: "en" });
    await invoke("start");
    whisperResultQueue.push({ success: true, text: "Still English." });
    await capturedOnAudio(Buffer.from("wav4"));
    assert.equal(llamaInferences.length, 1);
    assert.equal(published.at(-1).lines.at(-1), "Still English.");

    whisperResultQueue.push({ success: false, code: "NO_SPEECH_DETECTED" });
    await capturedOnAudio(Buffer.from("silence"));
    assert.equal((await invoke("get")).data.state.captions, "active");
    whisperResultQueue.push({
      success: false,
      error: "invalid_response",
      message: "Unexpected recognition response",
    });
    await capturedOnAudio(Buffer.from("invalid"));
    const failed = (await invoke("get")).data.state;
    assert.equal(failed.captions, "error");
    assert.equal(failed.captionError, "Unexpected recognition response");

    // 4. Piper read-aloud path remains intact and uses requireCompleteOutput: true
    await invoke("stop");
    await invoke("read", "Hello everyone.");
    assert.equal(llamaInferences.length, 2);
    assert.equal(llamaInferences[1].opts.disableThinking, true);
    assert.equal(llamaInferences[1].opts.requireCompleteOutput, true);
    assert.equal(spoken.length, 1);
    assert.equal(spoken[0].text, "Bonjour tout le monde.");
    assert.equal(spoken[0].opts.voiceId, "fr_FR-siwis-medium");

    shortcutConflict = true;
    const forcedShortcut = await invoke("save", { shortcut: "Control+Alt+T" });
    assert.match(forcedShortcut.error, /could not be registered/);
    assert.equal((await invoke("get")).data.settings.shortcut, "Control+Alt+W");
    assert.equal(shortcutUpdates.at(-1), false);

    await invoke("read", "");
    assert.equal((await invoke("get")).data.state.speech, "error");
    await invoke("save", { speechEnabled: false });
    hotkeyManager.registrationReady = Promise.reject(new Error("KDE startup rejected"));
    assert.equal((await invoke("save", { speechEnabled: true })).data.speechEnabled, true);
    const reenabled = (await invoke("get")).data;
    assert.equal(reenabled.shortcutAvailable, false);
    assert.equal(reenabled.state.speech, "idle");
    assert.equal(reenabled.state.speechError, "");
    assert.equal(
      (await invoke("save", { speechSource: "fr", speechTarget: "original" })).data.speechTarget,
      "original"
    );
    await invoke("read", "Le raccourci est facultatif.");
    assert.equal(spoken.at(-1).text, "Le raccourci est facultatif.");
    await invoke("read", "Paris\nLyon");
    assert.equal(spoken.at(-1).text, "Paris\nLyon");
  } finally {
    kdeReady.resolve();
    await dispose?.();
    Module._load = origLoad;
    delete require.cache[accessibilityPath];
  }
});
