const fs = require("node:fs/promises");
const { fileIdentity } = require("./translationFile.cjs");
const { constants } = require("node:fs");
const { randomUUID } = require("node:crypto");
const path = require("node:path");
const { app, BrowserWindow, dialog, globalShortcut, ipcMain, screen } = require("electron");
const { isFromWindow } = require("../helpers/ipcSender");
const DragManager = require("../helpers/dragManager");
const { WindowPositionUtil } = require("../helpers/windowConfig");
const { plasmaWorkAreas } = require("../helpers/plasmaWorkAreas");
const debugLogger = require("../helpers/debugLogger");
const LlamaServer = require("../helpers/llamaServer");
const {
  createCaptionRecognition,
  DEFAULT_RECOGNITION_MODEL,
  getRecognitionModelIds,
} = require("./captionRecognition.cjs");
const { captureMonitor, listMonitors } = require("./liveAudio.cjs");
const {
  languageNames,
  languages,
  chooseVoice,
  extractResultLanguage,
  resolveTranslationPlan,
  translationMessages,
  translationMaxTokens,
  cleanTranslationOutput,
} = require("./accessibilityLanguages.cjs");
const { registryData } = require("../models/registryData.js");

const defaultSettings = {
  captionsEnabled: false,
  speechEnabled: false,
  recognition: DEFAULT_RECOGNITION_MODEL,
  audioOutput: "",
  captionSource: "en",
  captionTarget: "fr",
  captionPosition: null,
  translator: "qwen3-1.7b-q8_0",
  voice: "fr_FR-siwis-medium",
  speechSource: "auto",
  speechTarget: "original",
  shortcut: "CommandOrControl+Shift+F9",
};
const translators = {
  "qwen3-1.7b-q8_0": "Qwen3 1.7B Q8",
  "qwen3.5-2b-q4_k_m": "Qwen3.5 2B Q4",
  "qwen3-4b-q4_k_m": "Qwen3 4B Q4",
  "qwen3.5-4b-q4_k_m": "Qwen3.5 4B Q4",
  "ministral-3-3b-instruct-2512-q4_k_m": "Ministral 3 3B Q4",
};

const MODIFIER_ONLY_TOKENS = new Set([
  "control",
  "ctrl",
  "alt",
  "option",
  "shift",
  "super",
  "meta",
  "win",
  "command",
  "cmd",
  "commandorcontrol",
  "cmdorctrl",
]);
const RIGHT_SIDE_MODIFIER_PATTERN =
  /^Right(Control|Ctrl|Alt|Option|Shift|Command|Cmd|Super|Meta|Win)$/i;

function isRegularKeyShortcut(shortcut) {
  if (typeof shortcut !== "string") return false;
  const parts = shortcut
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return false;
  if (parts.length === 1 && RIGHT_SIDE_MODIFIER_PATTERN.test(parts[0])) return false;
  return !parts.every((part) => MODIFIER_ONLY_TOKENS.has(part.toLowerCase()));
}

function preferences(value) {
  const result = { ...defaultSettings };
  if (!value || typeof value !== "object") return result;
  for (const key of ["captionsEnabled", "speechEnabled"]) {
    if (typeof value[key] === "boolean") result[key] = value[key];
  }
  for (const [key, allowed] of Object.entries({
    recognition: getRecognitionModelIds(),
    captionSource: ["auto", ...languages],
    captionTarget: ["original", ...languages],
    speechSource: ["auto", ...languages],
    speechTarget: ["original", ...languages],
  })) {
    if (allowed.includes(value[key])) result[key] = value[key];
  }
  for (const key of ["voice", "translator"]) {
    if (typeof value[key] === "string" && /^[a-z0-9_.-]{1,128}$/i.test(value[key]))
      result[key] = value[key];
  }
  if (typeof value.audioOutput === "string" && /^[a-z0-9_.:-]{0,200}$/i.test(value.audioOutput))
    result.audioOutput = value.audioOutput;
  const position = value.captionPosition;
  if (
    Number.isSafeInteger(position?.x) &&
    Number.isSafeInteger(position?.y) &&
    Math.abs(position.x) <= 100_000 &&
    Math.abs(position.y) <= 100_000
  ) {
    result.captionPosition = { x: position.x, y: position.y };
  }
  if (typeof value.shortcut === "string" && /^[\x21-\x7e]{2,75}$/.test(value.shortcut)) {
    result.shortcut = value.shortcut;
  }
  return result;
}

async function installAccessibility({
  windowManager,
  selectionManager,
  whisperManager,
  parakeetManager,
  trayManager,
  cuda,
  vulkan,
  livePolicy,
  configureModelRemoval,
  beforeRecognitionRemoval,
}) {
  const config = path.join(app.getPath("userData"), "accessibility.json");
  const recognizer = createCaptionRecognition({ whisperManager, parakeetManager, cuda, vulkan });
  const llama = new LlamaServer({ sidecarName: "accessibility-llama", idleTimeoutMs: 5000 });
  const catalog = require("../helpers/modelManagerBridge").default;
  const userData = app.getPath("userData");
  const ggufDir = path.join(userData, "accessibility", "translation");
  let settings = preferences(null);
  let piperPath = null;
  try {
    const raw = JSON.parse(await fs.readFile(config, "utf8"));
    settings = preferences(raw);
    if (typeof raw?.piperPath === "string" && path.isAbsolute(raw.piperPath))
      piperPath = raw.piperPath;
  } catch (error) {
    if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
  }
  const models = require("./accessibilityModels.cjs").createAccessibilityModels({
    voicesDir: path.join(userData, "accessibility", "voices"),
    whisperModelsDir: recognizer.getWhisperModelsDir(),
    registryData,
    piperPath,
    tmpRoot: process.env.XDG_RUNTIME_DIR || require("node:os").tmpdir(),
  });

  function unwrap(result) {
    if (!result.ok) throw new Error(result.message);
    return result;
  }

  async function importedModels(onlyId) {
    const names = await fs.readdir(ggufDir).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return [];
    });
    const files = names.filter(
      (name) => (onlyId === undefined || onlyId === name) && /^[a-z0-9_.-]+\.gguf$/i.test(name)
    );
    const entries = await Promise.all(
      files.map(async (name) => {
        const stat = await fs.lstat(path.join(ggufDir, name), { bigint: true }).catch((error) => {
          if (error.code !== "ENOENT") throw error;
          return null;
        });
        if (!stat?.isFile()) return null;
        return {
          id: name,
          label: name.slice(0, -5),
          language: "multi",
          installed: true,
          fileIdentity: fileIdentity(stat),
        };
      })
    );
    return entries.filter(Boolean);
  }

  async function importTranslation(source) {
    const file = await fs.open(source, "r");
    try {
      const header = Buffer.alloc(4);
      const stat = await file.stat();
      const { size } = stat;
      await file.read(header, 0, header.length, 0);
      if (
        !stat.isFile() ||
        header.toString() !== "GGUF" ||
        size < 1_000_000 ||
        size > 16 * 1024 ** 3
      ) {
        throw new Error("Choose a compatible GGUF model between 1 MB and 16 GB.");
      }
    } finally {
      await file.close();
    }
    await fs.mkdir(ggufDir, { recursive: true, mode: 0o700 });
    const label = path
      .basename(source, path.extname(source))
      .replace(/[^a-z0-9_.-]/gi, "_")
      .replace(/^[._-]+/, "")
      .slice(0, 80);
    const id = (label || "model") + ".gguf";
    const temporary = path.join(ggufDir, "." + randomUUID() + ".part");
    try {
      await fs.copyFile(source, temporary, constants.COPYFILE_EXCL);
      await fs.chmod(temporary, 0o600);
      await fs.link(temporary, path.join(ggufDir, id));
    } finally {
      await fs.rm(temporary, { force: true });
    }
    return id;
  }

  let registeredShortcut = "";
  let shortcutBackend = null;
  const shortcutSlot = "readAloud";
  const hotkeys = windowManager.hotkeyManager;
  let capture = null;
  let stopping = null;
  let waitForCapture = null;
  let speaking = null;
  let overlay = null;
  const captionDrag = new DragManager();
  let dragInitialPosition = null;
  let dragTimeout = null;
  let recentLines = [];
  let translationQueue = Promise.resolve();
  let saving = Promise.resolve();
  let state = { captions: "idle", speech: "idle", lines: [], captionError: "", speechError: "" };
  let lastCaptionMenuKey;

  function publish(change) {
    state = { ...state, ...change };
    const menuKey = `${settings.captionsEnabled}:${captionRunning()}`;
    if (menuKey !== lastCaptionMenuKey) {
      lastCaptionMenuKey = menuKey;
      trayManager?.updateTrayMenu();
    }
    for (const win of [windowManager.controlPanelWindow, overlay]) {
      if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send("accessibility-status", state, settings, !!registeredShortcut);
      }
    }
  }

  function captionRunning() {
    return state.captions === "active" || state.captions === "starting";
  }

  function stopOverlayDrag(win) {
    clearTimeout(dragTimeout);
    const initial = dragInitialPosition;
    dragInitialPosition = null;
    if (!initial) return;
    void captionDrag.stopWindowDrag();
    if (win.isDestroyed()) return;
    const [x, y] = win.getPosition();
    if (x === initial[0] && y === initial[1]) return;
    void save({ captionPosition: { x, y } }).catch((error) =>
      debugLogger.warn("Could not save subtitle position", { error: error.message }, "captions")
    );
  }

  // The transparent margins should pass clicks to the application behind us.
  function setOverlayShape(win, textHeight) {
    const [width, height] = win.getSize();
    const text = Math.ceil(textHeight);
    win.setShape([{ x: 8, y: height - text - 8, width: width - 16, height: text }]);
  }

  async function openOverlay() {
    const display = plasmaWorkAreas.resolve(
      screen.getDisplayNearestPoint(settings.captionPosition ?? screen.getCursorScreenPoint())
    );
    const workArea = display.workArea;
    const width = Math.min(850, Math.max(260, workArea.width - 48), workArea.width);
    const height = 160;
    const bounds = WindowPositionUtil.clampToWorkArea(
      {
        x: Math.round(workArea.x + (workArea.width - width) / 2),
        y: workArea.y + workArea.height - height - 24,
        ...settings.captionPosition,
        width,
        height,
      },
      display
    );
    const win = new BrowserWindow({
      ...bounds,
      width,
      height,
      title: "WhisprLocal",
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      focusable: false,
      resizable: false,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, "captionPreload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    overlay = win;
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (event) => event.preventDefault());
    win.once("closed", () => {
      stopOverlayDrag(win);
      if (overlay !== win) return;
      overlay = null;
      void stopCaptions();
    });
    setOverlayShape(win, 48);
    await windowManager.loadWindowContent(win, false, { "live-captions": "true" });
    if (!win.isDestroyed()) win.showInactive();
  }

  function assertLocalAllowed() {
    // An installation with device policy uses the existing approved feature paths.
    const policy = livePolicy();
    if (!policy?.success || policy.managed)
      throw new Error("Live captions and reading are unavailable under managed device policy.");
  }

  function translate(text, source, target, model, signal, options = {}) {
    const live = options.live === true;
    const plan = resolveTranslationPlan({
      text,
      source,
      target,
      detectedLanguage: options.detectedLanguage,
    });
    if (plan.skip) return Promise.resolve(text);
    const pending = translationQueue.then(async () => {
      signal.throwIfAborted();
      catalog.ensureInitialized();
      const info = Object.hasOwn(translators, model) ? catalog.findModelById(model) : null;
      const modelPath = info
        ? path.join(catalog.modelsDir, info.model.fileName)
        : (await importedModels(model)).some(({ id }) => id === model)
          ? path.join(ggufDir, model)
          : null;
      const alreadyLoaded = llama.ready && llama.modelPath === modelPath;
      if (!modelPath || (!alreadyLoaded && !(await catalog.checkModelValid(modelPath)))) {
        throw new Error("Download or import a translation model in Settings.");
      }
      const timeoutMs = live && llama.ready ? 15_000 : 45_000;
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
      await llama.start(modelPath, {
        contextSize: 2048,
        threads: 4,
        cacheRamMiB: 128,
        abortStartup: true,
        gpuLayers: 99,
        signal: deadline,
      });
      const messages = translationMessages(text, plan.source, plan.target, { live });
      const result = await llama.inference(messages, {
        temperature: 0,
        max_tokens: translationMaxTokens(text, { live }),
        disableThinking: true,
        signal: deadline,
        requireCompleteOutput: !live,
      });
      const cleaned = cleanTranslationOutput(result, { live, sourceText: text });
      if (!cleaned) {
        if (live) return text;
        throw new Error("The translation model returned no text.");
      }
      return cleaned;
    });
    translationQueue = pending.catch(() => {});
    return pending;
  }

  async function stopCaptions() {
    const current = capture;
    const wait = waitForCapture;
    if (stopping) return stopping;
    capture = null;
    waitForCapture = null;
    current?.abort();
    recentLines = [];
    const win = overlay;
    overlay = null;
    if (win && !win.isDestroyed()) {
      stopOverlayDrag(win);
      win.destroy();
    }
    publish({ captions: "idle", lines: [], captionError: "" });
    stopping = (async () => {
      await recognizer.stop();
      if (!speaking) {
        llama.cancelInference();
        await llama.stop();
      }
      await wait?.();
    })();
    try {
      await stopping;
    } finally {
      stopping = null;
    }
  }

  async function startCaptions() {
    await stopping;
    if (capture) return;
    assertLocalAllowed();
    if (!settings.captionsEnabled) throw new Error("Enable live captions in Settings.");
    const chosen = { ...settings };
    const readiness = recognizer.canRun(chosen.recognition);
    if (!readiness.ok) throw new Error(readiness.message);
    const { supportedLanguages, supportsAutoLanguage, label } = readiness.model;
    let source = chosen.captionSource;
    if (source === "auto" && !supportsAutoLanguage) {
      if (supportedLanguages?.length !== 1) {
        throw new Error(`Choose a source language in Settings for ${label}.`);
      }
      source = supportedLanguages[0];
    }
    if (source !== "auto" && supportedLanguages?.length && !supportedLanguages.includes(source)) {
      throw new Error(`${label} does not support this source language.`);
    }
    const controller = new AbortController();
    capture = controller;
    publish({ captions: "starting", captionError: "", lines: [] });
    const fail = async (error) => {
      if (capture !== controller) return;
      await stopCaptions();
      publish({ captions: "error", captionError: error.message });
    };
    try {
      await openOverlay();
      const wait = await captureMonitor({
        signal: controller.signal,
        output: chosen.audioOutput,
        paused: () => speaking !== null,
        onError: (error) => {
          void fail(error);
        },
        async onAudio(audio) {
          assertLocalAllowed();
          const result = await recognizer.transcribe(audio, {
            model: chosen.recognition,
            language: source,
            vadEnabled: true,
            skipDecoderThresholds: true,
            signal: controller.signal,
          });
          if (controller.signal.aborted || speaking) return;
          if (!result.success) {
            if (result.code === "NO_SPEECH_DETECTED" || result.message === "No audio detected") {
              return;
            }
            if (result.error || result.message || result.code) {
              throw new Error(result.message || result.error || result.code);
            }
            return;
          }
          if (!result.text) return;
          const modelLanguage =
            readiness.model.language && readiness.model.language !== "multi"
              ? readiness.model.language
              : null;
          const line = await translate(
            result.text,
            source,
            chosen.captionTarget,
            chosen.translator,
            controller.signal,
            { detectedLanguage: extractResultLanguage(result) || modelLanguage, live: true }
          );
          if (controller.signal.aborted || speaking || !line || recentLines.at(-1) === line) return;
          recentLines = [...recentLines.slice(-1), line];
          publish({ lines: recentLines });
        },
      });
      if (controller.signal.aborted) await wait();
      else {
        waitForCapture = wait;
        publish({ captions: "active" });
      }
    } catch (error) {
      const aborted = controller.signal.aborted || capture !== controller;
      await fail(error);
      if (!aborted) throw error;
    }
  }

  async function readSelection(pastedText) {
    if (speaking) {
      speaking.abort();
      return;
    }
    assertLocalAllowed();
    if (!settings.speechEnabled) throw new Error("Enable reading in Settings.");
    const controller = new AbortController();
    speaking = controller;
    const chosen = { ...settings };
    publish({ speech: "starting", speechError: "" });
    try {
      let text = pastedText;
      if (typeof text !== "string") {
        text = await selectionManager.readLinuxSelectionOnly();
        controller.signal.throwIfAborted();
        if (!text.trim()) throw new Error("Select text in an application first.");
      }
      if (!text.trim() || [...text].length > 6000) {
        throw new Error("Select between 1 and 6,000 characters.");
      }
      const parts = text.match(/[^.!?\n]+[.!?]*|\n+|[^\s]/gu) ?? [text];
      const chunks = [];
      for (const part of parts) {
        for (const segment of part.match(/[\s\S]{1,750}/gu) ?? []) {
          if ((chunks.at(-1)?.length ?? 751) + segment.length > 750) chunks.push(segment);
          else chunks[chunks.length - 1] += segment;
        }
      }
      const language =
        chosen.speechTarget === "original" ? chosen.speechSource : chosen.speechTarget;
      const { installed } = unwrap(await models.listVoices());
      const activeVoice = chooseVoice(installed, chosen.voice, language);
      if (!activeVoice) {
        throw new Error(
          languages.includes(language)
            ? `Download or import a Piper voice for ${languageNames[language]}.`
            : "Download or import the selected Piper voice."
        );
      }
      for (const chunk of chunks) {
        if (!chunk.trim()) continue;
        const translated = await translate(
          chunk,
          chosen.speechSource,
          chosen.speechTarget,
          chosen.translator,
          controller.signal
        );
        assertLocalAllowed();
        controller.signal.throwIfAborted();
        publish({ speech: "playing" });
        for (const part of translated.match(/[\s\S]{1,4500}/gu) ?? []) {
          if (part.trim())
            unwrap(
              await models.speak(part, { voiceId: activeVoice.id, signal: controller.signal })
            );
        }
      }
      publish({ speech: "idle" });
    } catch (error) {
      publish(
        controller.signal.aborted
          ? { speech: "idle" }
          : { speech: "error", speechError: error.message }
      );
    } finally {
      if (speaking === controller) speaking = null;
    }
  }

  async function releaseShortcut() {
    if (shortcutBackend === "slot" && typeof hotkeys?.unregisterSlot === "function") {
      await hotkeys.unregisterSlot(shortcutSlot);
    } else if (shortcutBackend === "kde") {
      await hotkeys.kdeManager?.unregisterKeybinding(shortcutSlot);
    } else if (registeredShortcut) {
      globalShortcut.unregister(registeredShortcut);
    }
    registeredShortcut = "";
    shortcutBackend = null;
  }

  async function registerShortcut() {
    if (!settings.speechEnabled) {
      await releaseShortcut();
      return false;
    }
    if (!isRegularKeyShortcut(settings.shortcut)) {
      return false;
    }
    const callback = () => {
      if (hotkeys.isInListeningMode?.()) return;
      void readSelection().catch((error) =>
        publish({ speech: "error", speechError: error.message })
      );
    };
    if (typeof hotkeys?.registerSlot === "function") {
      try {
        const result = await hotkeys.registerSlot(shortcutSlot, settings.shortcut, callback, {
          atomic: true,
        });
        if (result?.success) {
          shortcutBackend = "slot";
          registeredShortcut = result.hotkey || settings.shortcut;
          return true;
        }
      } catch {
        // Electron and the compositor can reject invalid or reserved accelerators.
      }
      const kept = hotkeys.getSlotHotkey?.(shortcutSlot) || "";
      registeredShortcut = kept;
      shortcutBackend = kept ? "slot" : null;
      return false;
    }
    await releaseShortcut();
    try {
      if (hotkeys.useKDE && hotkeys.kdeManager) {
        if (
          (await hotkeys.kdeManager.registerKeybinding(
            settings.shortcut,
            shortcutSlot,
            callback
          )) !== true
        ) {
          return false;
        }
        shortcutBackend = "kde";
      } else if (globalShortcut.register(settings.shortcut, callback)) {
        shortcutBackend = "electron";
      }
      if (shortcutBackend) {
        registeredShortcut = settings.shortcut;
        return true;
      }
    } catch {
      // Electron and the compositor can reject invalid or reserved accelerators.
    }
    return false;
  }

  async function waitForShortcutsReady() {
    if (!hotkeys?.registrationReady) return;
    try {
      await hotkeys.registrationReady;
    } catch (error) {
      debugLogger.warn("Shortcut initialization failed", { error: error.message }, "hotkey");
    }
  }

  async function save(patch, enginePath) {
    const own = saving.then(async () => {
      assertLocalAllowed();
      const previous = settings;
      const next = preferences({ ...settings, ...patch });
      const shortcutChanged = next.shortcut !== previous.shortcut;
      if (next.speechEnabled && (shortcutChanged || !registeredShortcut)) {
        await waitForShortcutsReady();
        settings = next;
        const registered = await registerShortcut();
        // A conflict must not disable manual reading or block unrelated settings.
        if (shortcutChanged && !registered) {
          settings = previous;
          if (previous.speechEnabled && registeredShortcut !== previous.shortcut) {
            await registerShortcut();
          }
          publish({});
          throw new Error("This shortcut could not be registered. Pick another one.");
        }
      }
      const temp = config + "." + randomUUID() + ".tmp";
      try {
        await fs.writeFile(temp, JSON.stringify({ ...next, piperPath: enginePath ?? piperPath }), {
          mode: 0o600,
        });
        await fs.rename(temp, config);
        if (enginePath) piperPath = enginePath;
      } catch (error) {
        await fs.rm(temp, { force: true });
        settings = previous;
        await registerShortcut();
        publish({});
        throw error;
      }
      settings = next;
      if (!next.speechEnabled) {
        await registerShortcut();
        speaking?.abort();
      }
      if (
        capture &&
        [
          "captionsEnabled",
          "audioOutput",
          "recognition",
          "captionSource",
          "captionTarget",
          "translator",
        ].some((key) => next[key] !== previous[key])
      )
        await stopCaptions();
      if (next.speechEnabled !== previous.speechEnabled) {
        publish({ speechError: "", speech: state.speech === "error" ? "idle" : state.speech });
      } else {
        publish({});
      }
      return settings;
    });
    saving = own.catch(() => {});
    return own;
  }

  async function listModels() {
    catalog.ensureInitialized();
    const voices = unwrap(await models.listVoices());
    const engine = await models.detectPiper();
    return {
      // Recognition and stock translation models are the app's shared files: deleting
      // one here removes it for dictation and the other local features too.
      recognition: recognizer.listModels().map((model) => ({ ...model, shared: true })),
      translation: [
        ...(await Promise.all(
          Object.entries(translators).map(async ([id, label]) => {
            const info = catalog.findModelById(id);
            return {
              id,
              label,
              sizeBytes: info?.model.sizeBytes,
              language: "multi",
              recommended: id === defaultSettings.translator,
              shared: true,
              installed:
                !!info &&
                (await catalog.checkModelValid(path.join(catalog.modelsDir, info.model.fileName))),
            };
          })
        )),
        ...(await importedModels()),
      ],
      voices: [
        ...voices.available.map((voice) => ({ ...voice, label: voice.name })),
        ...voices.installed
          .filter((voice) => !voice.curated)
          .map((voice) => ({
            id: voice.id,
            label: voice.name,
            language: voice.language,
            locale: voice.locale,
            sizeBytes: voice.size,
            sampleRate: voice.sampleRate,
            sourceUrl: voice.sourceUrl,
            installed: true,
          })),
      ],
      engine: { installed: engine.ok },
      audioOutputs: await listMonitors().catch(() => []),
    };
  }

  // Frees what the accessibility features hold for one translation model before its
  // file goes: captions and a reading that translate with it stop, and the
  // accessibility llama-server unloads it. Other models and features keep running.
  async function releaseTranslationModel(id, modelPath) {
    if (id === "*" || settings.translator === id) {
      if (capture) await stopCaptions();
      if (speaking) {
        speaking.abort();
        for (let i = 0; speaking && i < 250; i++) await new Promise((r) => setTimeout(r, 20));
      }
    }
    if (llama.modelPath !== modelPath && llama.startingRequest?.modelPath !== modelPath) return;
    llama.cancelInference();
    await translationQueue;
    await llama.stopIfServing(modelPath);
  }

  configureModelRemoval?.(async (kind, id, modelPath) => {
    if (kind === "recognition" && (id === "*" || settings.recognition === id)) {
      if (capture || stopping) await stopCaptions();
      else await recognizer.stop();
    }
    if (kind === "llm") {
      const loadedPath = llama.startingRequest?.modelPath || llama.modelPath;
      if (id === "*" && loadedPath && path.dirname(loadedPath) === catalog.getModelsDir()) {
        await releaseTranslationModel(id, loadedPath);
      } else if (modelPath) {
        await releaseTranslationModel(id, modelPath);
      }
    }
  });

  const removing = new Set();

  // Removes one installed model of an accessibility kind. Shared stock models
  // (registry Whisper/Parakeet and translation GGUFs) go through the app's normal
  // delete path, so dictation and the model pickers forget them the same way.
  async function removeModel(kind, id, expectedIdentity) {
    if (typeof id !== "string" || !id) throw new Error("Invalid model.");
    const key = `${kind}:${id}`;
    if (removing.has(key)) throw new Error("This model is already being removed.");
    removing.add(key);
    try {
      if (kind === "recognition") {
        await beforeRecognitionRemoval?.(id);
        if (!recognizer.resolveModel(id)) throw new Error("Unknown recognition model.");
        if (capture) await stopCaptions();
        const result = await recognizer.remove(id);
        if (!result.success) throw new Error(result.error);
        return { kind, id, removed: true, freedBytes: result.freedBytes };
      }
      if (kind === "voice") {
        const result = unwrap(await models.removeVoice(id));
        return { kind, id, removed: true, freedBytes: result.freedBytes };
      }
      if (kind === "translation") {
        if (Object.hasOwn(translators, id)) {
          catalog.ensureInitialized();
          const info = catalog.findModelById(id);
          if (!info) throw new Error("Unknown translation model.");
          if (catalog.activeRequests?.has?.(id))
            throw new Error("Cancel the model download before deleting it.");
          const modelPath = path.join(catalog.modelsDir, info.model.fileName);
          if (!(await catalog.checkModelValid(modelPath)))
            throw new Error("This translation model is not installed.");
          await releaseTranslationModel(id, modelPath);
          await catalog.deleteModel(id);
          return { kind, id, removed: true, shared: true };
        }
        // Imported GGUFs live only in the accessibility folder; match the exact file.
        const [current] = await importedModels(id);
        if (!current)
          throw new Error("This translation model is not installed.");
        if (expectedIdentity && expectedIdentity !== current.fileIdentity)
          throw new Error("The translation file has changed. Refresh the model list.");
        const modelPath = path.join(ggufDir, id);
        if (path.dirname(modelPath) !== ggufDir) throw new Error("Invalid model.");
        await releaseTranslationModel(id, modelPath);
        const stat = await fs.lstat(modelPath, { bigint: true });
        if (!stat.isFile() || current.fileIdentity !== fileIdentity(stat)) {
          throw new Error("The translation file has changed. Refresh the model list.");
        }
        const size = Number(stat.size);
        await fs.rm(modelPath);
        return { kind, id, removed: true, freedBytes: size };
      }
      throw new Error("Invalid model action.");
    } finally {
      removing.delete(key);
    }
  }

  async function modelAction(kind, action, id, expectedIdentity) {
    // Deleting frees disk only, so it stays possible under device policy.
    if (action === "remove") return removeModel(kind, id, expectedIdentity);
    assertLocalAllowed();
    const window = windowManager.controlPanelWindow;
    if (action === "download" && kind === "recognition") {
      await recognizer.download(id);
    } else if (action === "download" && kind === "translation" && Object.hasOwn(translators, id)) {
      await catalog.downloadModel(id);
    } else if (action === "download" && kind === "voice") {
      unwrap(await models.downloadVoice(id));
    } else if (action === "import" && ["translation", "voice"].includes(kind)) {
      const extension = kind === "voice" ? "onnx" : "gguf";
      const picked = await dialog.showOpenDialog(window, {
        properties: ["openFile"],
        filters: [{ name: extension.toUpperCase(), extensions: [extension] }],
      });
      if (picked.canceled) return;
      const file = picked.filePaths[0];
      if (kind === "voice") {
        return unwrap(await models.importPiperVoice({ onnxPath: file })).voice.id;
      }
      return importTranslation(file);
    } else {
      throw new Error("Invalid model action.");
    }
  }

  const operations = {
    get: () => ({ settings, state, shortcutAvailable: !!registeredShortcut }),
    save,
    models: listModels,
    model: modelAction,
    engine: async () => {
      assertLocalAllowed();
      const picked = await dialog.showOpenDialog(windowManager.controlPanelWindow, {
        properties: ["openFile"],
      });
      if (picked.canceled) return;
      const candidate = picked.filePaths[0];
      unwrap(await models.setPiperPath(candidate));
      try {
        await save({}, candidate);
      } catch (error) {
        await models.setPiperPath(piperPath);
        throw error;
      }
    },
    start: startCaptions,
    stop: stopCaptions,
    read: (text) => {
      if (typeof text !== "string") throw new Error("Enter text to read.");
      return readSelection(text);
    },
    stopReading: () => speaking?.abort(),
  };
  ipcMain.handle("accessibility-action", async (event, action, ...args) => {
    const trusted = isFromWindow(event, windowManager.controlPanelWindow);
    const overlayRead = action === "get" && isFromWindow(event, overlay);
    if (overlayRead) return { data: { state } };
    if (!trusted || !Object.hasOwn(operations, action)) {
      return { error: "This window cannot perform that action." };
    }
    try {
      return { data: await operations[action](...(action === "save" ? args.slice(0, 1) : args)) };
    } catch (error) {
      return { error: error.message };
    }
  });
  const onOverlayControl = (event, command, textHeight) => {
    const win = overlay;
    if (!isFromWindow(event, win)) return;
    if (
      command === "shape" &&
      Number.isFinite(textHeight) &&
      textHeight >= 1 &&
      textHeight <= 116
    ) {
      setOverlayShape(win, textHeight);
    } else if (command === "drag-start" && !dragInitialPosition) {
      dragInitialPosition = win.getPosition();
      void captionDrag.startWindowDrag(win);
      dragTimeout = setTimeout(() => stopOverlayDrag(win), 30_000);
      dragTimeout.unref();
    } else if (command === "drag-end") {
      stopOverlayDrag(win);
    }
  };
  ipcMain.on("caption-overlay-control", onOverlayControl);
  trayManager?.setCaptionActions({
    getState: () => ({ enabled: settings.captionsEnabled, running: captionRunning() }),
    toggle: () => (captionRunning() ? stopCaptions() : startCaptions()),
  });
  const restoreShortcut = () => {
    const pending = saving.then(async () => {
      await waitForShortcutsReady();
      if (settings.speechEnabled && !registeredShortcut) await registerShortcut();
      publish({});
    });
    saving = pending.catch(() => {});
    return pending;
  };

  const dispose = async () => {
    trayManager?.setCaptionActions(null);
    ipcMain.removeHandler("accessibility-action");
    ipcMain.removeListener("caption-overlay-control", onOverlayControl);
    speaking?.abort();
    await saving;
    await releaseShortcut();
    llama.cancelInference();
    await Promise.allSettled([stopCaptions(), llama.stop(), models.dispose()]);
    await translationQueue;
  };
  return {
    restoreShortcut,
    dispose,
    getRecognitionModel: () => settings.recognition,
    stopVulkanTranslation: () => (llama.activeBackend === "vulkan" ? llama.stop() : undefined),
    recycleTranslationWhenIdle: () => llama.stopWhenIdle({ cancelOnReuse: false }),
  };
}

module.exports = { installAccessibility, preferences };
