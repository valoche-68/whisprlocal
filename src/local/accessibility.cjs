const fs = require("node:fs/promises");
const { constants } = require("node:fs");
const { randomUUID } = require("node:crypto");
const path = require("node:path");
const { app, BrowserWindow, dialog, globalShortcut, ipcMain, screen } = require("electron");
const { isFromWindow } = require("../helpers/ipcSender");
const WhisperManager = require("../helpers/whisper");
const LlamaServer = require("../helpers/llamaServer");
const { captureMonitor, listMonitors } = require("./liveAudio.cjs");
const {
  languageNames,
  languages,
  translationPrompt,
  chooseVoice,
} = require("./accessibilityLanguages.cjs");
const { registryData } = require("../models/registryData.js");

const defaultSettings = {
  captionsEnabled: false,
  speechEnabled: false,
  recognition: "turbo",
  audioOutput: "",
  captionSource: "en",
  captionTarget: "fr",
  translator: "qwen3-1.7b-q8_0",
  voice: "fr_FR-siwis-medium",
  speechSource: "auto",
  speechTarget: "original",
  shortcut: "CommandOrControl+Shift+F9",
};
const recognitionLabels = {
  tiny: "Whisper Tiny",
  base: "Whisper Base",
  small: "Whisper Small",
  medium: "Whisper Medium",
  large: "Whisper Large v3",
  "large-q5": "Whisper Large v3 Q5",
  turbo: "Whisper Large v3 Turbo",
  "turbo-q5": "Whisper Large v3 Turbo Q5",
};
const translators = {
  "qwen3-1.7b-q8_0": "Qwen3 1.7B Q8",
  "qwen3.5-2b-q4_k_m": "Qwen3.5 2B Q4",
  "qwen3-4b-q4_k_m": "Qwen3 4B Q4",
  "qwen3.5-4b-q4_k_m": "Qwen3.5 4B Q4",
  "ministral-3-3b-instruct-2512-q4_k_m": "Ministral 3 3B Q4",
};

function availableRecognizers() {
  return Object.entries(registryData.whisperModels).filter(([id]) =>
    Object.hasOwn(recognitionLabels, id)
  );
}

function preferences(value) {
  const result = { ...defaultSettings };
  if (!value || typeof value !== "object") return result;
  for (const key of ["captionsEnabled", "speechEnabled"]) {
    if (typeof value[key] === "boolean") result[key] = value[key];
  }
  for (const [key, allowed] of Object.entries({
    recognition: availableRecognizers().map(([id]) => id),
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
  if (typeof value.shortcut === "string" && /^[a-z0-9+]{2,75}$/i.test(value.shortcut)) {
    result.shortcut = value.shortcut;
  }
  return result;
}

async function installAccessibility({
  windowManager,
  selectionManager,
  whisperManager,
  cuda,
  vulkan,
  livePolicy,
}) {
  const config = path.join(app.getPath("userData"), "accessibility.json");
  const whisper = new WhisperManager({ sidecarName: "accessibility-whisper" });
  whisper.setGpuBinaryManagers({ cuda, vulkan });
  whisper.serverManager.setIdleTimeoutSeconds(5);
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
    whisperModelsDir: whisper.getModelsDir(),
    registryData,
    piperPath,
    tmpRoot: process.env.XDG_RUNTIME_DIR || require("node:os").tmpdir(),
  });

  function unwrap(result) {
    if (!result.ok) throw new Error(result.message);
    return result;
  }

  async function importedModels() {
    const names = await fs.readdir(ggufDir).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return [];
    });
    return names
      .filter((name) => /^[a-z0-9_.-]+\.gguf$/i.test(name))
      .map((name) => ({
        id: name,
        label: name.slice(0, -5),
        language: "multi",
        installed: true,
      }));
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
  let recentLines = [];
  let translationQueue = Promise.resolve();
  let saving = Promise.resolve();
  let state = { captions: "idle", speech: "idle", lines: [], captionError: "", speechError: "" };

  function publish(change) {
    state = { ...state, ...change };
    for (const win of [windowManager.controlPanelWindow, overlay]) {
      if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send("accessibility-status", state, settings, !!registeredShortcut);
      }
    }
  }

  async function openOverlay() {
    const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const width = Math.max(260, Math.min(850, workArea.width - 48));
    const height = 160;
    const win = new BrowserWindow({
      x: Math.round(workArea.x + (workArea.width - width) / 2),
      y: workArea.y + workArea.height - height - 24,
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
    win.setIgnoreMouseEvents(true);
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (event) => event.preventDefault());
    win.once("closed", () => {
      if (overlay !== win) return;
      overlay = null;
      void stopCaptions();
    });
    await windowManager.loadWindowContent(win, false, { "live-captions": "true" });
    if (!win.isDestroyed()) win.showInactive();
  }

  function assertLocalAllowed() {
    // An installation with device policy uses the existing approved feature paths.
    const policy = livePolicy();
    if (!policy?.success || policy.managed)
      throw new Error("Live captions and reading are unavailable under managed device policy.");
  }

  function translate(text, source, target, model, signal) {
    if (target === "original" || source === target) return Promise.resolve(text);
    const pending = translationQueue.then(async () => {
      signal.throwIfAborted();
      catalog.ensureInitialized();
      const info = Object.hasOwn(translators, model) ? catalog.findModelById(model) : null;
      const modelPath = info
        ? path.join(catalog.modelsDir, info.model.fileName)
        : (await importedModels()).some(({ id }) => id === model)
          ? path.join(ggufDir, model)
          : null;
      if (!modelPath || !(await catalog.checkModelValid(modelPath))) {
        throw new Error("Download or import a translation model in Settings.");
      }
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
      await llama.start(modelPath, {
        contextSize: 4096,
        threads: 4,
        cacheRamMiB: 0,
        abortStartup: true,
        gpuLayers: 99,
        signal: deadline,
      });
      const prompt = translationPrompt(text, source, target);
      const result = await llama.inference([{ role: "user", content: prompt }], {
        temperature: 0.05,
        max_tokens: 1536,
        signal: deadline,
        requireCompleteOutput: true,
      });
      if (!result.trim()) throw new Error("The translation model returned no text.");
      return result;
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
    if (win && !win.isDestroyed()) win.destroy();
    publish({ captions: "idle", lines: [], captionError: "" });
    stopping = (async () => {
      await whisper.stopServer();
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
    if (!whisper.isModelDownloaded(chosen.recognition))
      throw new Error("Download a Whisper model in Settings.");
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
          const result = await whisper.transcribeLocalWhisper(audio, {
            model: chosen.recognition,
            language: chosen.captionSource,
            vadEnabled: true,
            skipDecoderThresholds: true,
            signal: controller.signal,
          });
          if (!result.success || controller.signal.aborted || speaking || !result.text) return;
          const line = await translate(
            result.text,
            chosen.captionSource,
            chosen.captionTarget,
            chosen.translator,
            controller.signal
          );
          if (controller.signal.aborted || speaking || recentLines.at(-1) === line) return;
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
      await fail(error);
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
      const parts = text.match(/[^.!?\n]+[.!?]*|[^\s]/gu) ?? [text];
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
    if (shortcutBackend === "kde") {
      await hotkeys.kdeManager?.unregisterKeybinding(shortcutSlot);
    } else if (registeredShortcut) {
      globalShortcut.unregister(registeredShortcut);
    }
    registeredShortcut = "";
    shortcutBackend = null;
  }

  async function registerShortcut() {
    await releaseShortcut();
    if (!settings.speechEnabled) return;
    const callback = () => {
      void readSelection().catch((error) =>
        publish({ speech: "error", speechError: error.message })
      );
    };
    try {
      if (hotkeys.useKDE && hotkeys.kdeManager) {
        if (
          (await hotkeys.kdeManager.registerKeybinding(
            settings.shortcut,
            shortcutSlot,
            callback
          )) !== true
        ) {
          return;
        }
        shortcutBackend = "kde";
      } else if (globalShortcut.register(settings.shortcut, callback)) {
        shortcutBackend = "electron";
      }
      if (shortcutBackend) registeredShortcut = settings.shortcut;
    } catch {
      // Electron and the compositor can reject invalid or reserved accelerators.
    }
  }

  async function save(patch, enginePath) {
    const own = saving.then(async () => {
      assertLocalAllowed();
      const previous = settings;
      const next = preferences({ ...settings, ...patch });
      if (next.speechEnabled && (next.shortcut !== previous.shortcut || !registeredShortcut)) {
        settings = next;
        await registerShortcut();
        if (!registeredShortcut) {
          settings = previous;
          await registerShortcut();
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
      publish({});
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
      recognition: availableRecognizers().map(([id, model]) => ({
        id,
        label: recognitionLabels[id],
        sizeBytes: model.expectedSizeBytes,
        language: "multi",
        recommended: id === "turbo",
        installed: whisper.isModelDownloaded(id),
      })),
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
            installed: true,
          })),
      ],
      engine: { installed: engine.ok },
      audioOutputs: await listMonitors().catch(() => []),
    };
  }

  async function modelAction(kind, action, id) {
    assertLocalAllowed();
    const window = windowManager.controlPanelWindow;
    if (
      action === "download" &&
      kind === "recognition" &&
      availableRecognizers().some(([key]) => key === id)
    ) {
      await whisperManager.downloadWhisperModel(id);
    } else if (action === "download" && kind === "translation" && Object.hasOwn(translators, id)) {
      await catalog.downloadModel(id);
    } else if (action === "download" && kind === "voice") {
      unwrap(await models.downloadVoice(id));
    } else if (action === "import" && ["recognition", "translation", "voice"].includes(kind)) {
      const extension = { recognition: "bin", translation: "gguf", voice: "onnx" }[kind];
      const picked = await dialog.showOpenDialog(window, {
        properties: ["openFile"],
        filters: [{ name: extension.toUpperCase(), extensions: [extension] }],
      });
      if (picked.canceled) return;
      const file = picked.filePaths[0];
      if (kind === "voice") {
        return unwrap(await models.importPiperVoice({ onnxPath: file })).voice.id;
      }
      if (kind === "recognition") {
        const model = unwrap(await models.importWhisperModel({ filePath: file }));
        require("../helpers/installedModels").rememberInstalledModel(
          "whisperModels",
          "",
          model.size
        );
        return model.size;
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
  const restoreShortcut = () => {
    const pending = saving.then(registerShortcut).then(() => publish({}));
    saving = pending.catch(() => {});
  };
  hotkeys.once("hotkey-loaded", restoreShortcut);

  return async () => {
    ipcMain.removeHandler("accessibility-action");
    hotkeys.removeListener("hotkey-loaded", restoreShortcut);
    speaking?.abort();
    await saving;
    await releaseShortcut();
    llama.cancelInference();
    await Promise.allSettled([stopCaptions(), llama.stop(), models.dispose()]);
    await translationQueue;
  };
}

module.exports = { installAccessibility, preferences };
