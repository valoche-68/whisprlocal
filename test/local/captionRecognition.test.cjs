const test = require("node:test");
const assert = require("node:assert/strict");
const {
  DEFAULT_RECOGNITION_MODEL,
  DEFAULT_IDLE_TIMEOUT_MS,
  WHISPER_LABELS,
  createCaptionRecognition,
  listRecognitionCatalog,
  getRecognitionModelIds,
  resolveRecognitionModel,
  extractDetectedLanguage,
} = require("../../src/local/captionRecognition.cjs");

function createFakeManagers({
  whisperAvailable = true,
  parakeetRuntimes = { offline: true, online: true },
  installedWhisper = new Set(["turbo"]),
  installedParakeet = new Set(["parakeet-tdt-0.6b-v3", "orukeet-v0.1.0"]),
  whisperResult = { success: true, text: "Hello from whisper" },
  parakeetResult = { success: true, text: "Bonjour de parakeet" },
} = {}) {
  const calls = {
    mainWhisperDownload: [],
    mainParakeetDownload: [],
    mainWhisperStop: 0,
    mainParakeetStop: 0,
    captionWhisperTranscribe: [],
    captionParakeetTranscribe: [],
    captionWhisperStop: 0,
    captionParakeetStop: 0,
    whisperIdleSeconds: [],
    whisperGpuArgs: [],
  };

  const whisperManager = {
    async downloadWhisperModel(id, cb) {
      calls.mainWhisperDownload.push({ id, cb });
      installedWhisper.add(id);
      return { success: true, model: id, downloaded: true };
    },
    async stopServer() {
      calls.mainWhisperStop += 1;
    },
  };

  const parakeetManager = {
    async downloadParakeetModel(id, cb) {
      calls.mainParakeetDownload.push({ id, cb });
      installedParakeet.add(id);
      return { success: true, model: id, downloaded: true };
    },
    async stopServer() {
      calls.mainParakeetStop += 1;
    },
  };

  const captionWhisper = {
    serverManager: {
      isAvailable: () => whisperAvailable,
      setIdleTimeoutSeconds: (seconds) => calls.whisperIdleSeconds.push(seconds),
    },
    setGpuBinaryManagers: (args) => calls.whisperGpuArgs.push(args),
    getModelsDir: () => "/shared/cache/whisper-models",
    isModelDownloaded: (id) => installedWhisper.has(id),
    async transcribeLocalWhisper(audio, options) {
      calls.captionWhisperTranscribe.push({ audio, options });
      return typeof whisperResult === "function" ? whisperResult(audio, options) : whisperResult;
    },
    async stopServer() {
      calls.captionWhisperStop += 1;
    },
    getServerStatus: () => ({ available: whisperAvailable, running: false }),
  };

  const captionParakeet = {
    serverManager: {
      isAvailable: (runtime = "offline") => Boolean(parakeetRuntimes[runtime]),
    },
    getModelsDir: () => "/shared/cache/parakeet-models",
    isModelDownloaded: (id) => installedParakeet.has(id),
    async transcribeLocalParakeet(audio, options) {
      calls.captionParakeetTranscribe.push({ audio, options });
      return typeof parakeetResult === "function" ? parakeetResult(audio, options) : parakeetResult;
    },
    async stopServer() {
      calls.captionParakeetStop += 1;
    },
    getServerStatus: () => ({
      available: Boolean(parakeetRuntimes.offline || parakeetRuntimes.online),
      running: false,
    }),
  };

  return { calls, whisperManager, parakeetManager, captionWhisper, captionParakeet };
}

test("Ribbon 1 is discoverable in captions through the Linux Sherpa backend", () => {
  const ribbon = resolveRecognitionModel("openwhispr-ribbon-1");
  assert.equal(ribbon.provider, "OpenWhispr");
  assert.equal(ribbon.engine, "parakeet");
  assert.equal(ribbon.runtime, "offline");
  assert.ok(ribbon.supportedLanguages.includes("fr"));
});

test("catalog preserves all Whisper IDs and exposes Sherpa/Parakeet and Orukeet models distinctly", () => {
  const catalog = listRecognitionCatalog();
  const ids = getRecognitionModelIds();

  assert.equal(DEFAULT_RECOGNITION_MODEL, "turbo");
  assert.equal(DEFAULT_IDLE_TIMEOUT_MS, 5000);
  assert.equal(new Set(ids).size, ids.length);

  for (const [id, label] of Object.entries(WHISPER_LABELS)) {
    const entry = resolveRecognitionModel(id);
    assert.ok(entry, `missing whisper model ${id}`);
    assert.equal(entry.engine, "whisper");
    assert.equal(entry.provider, "Whisper");
    assert.equal(entry.label, label);
    assert.equal(entry.language, "multi");
    assert.equal(entry.canImport, true);
    assert.ok(entry.sizeBytes > 0);
  }

  const parakeetV3 = resolveRecognitionModel("parakeet-tdt-0.6b-v3");
  assert.equal(parakeetV3.engine, "parakeet");
  assert.equal(parakeetV3.provider, "NVIDIA");
  assert.equal(parakeetV3.runtime, "offline");
  assert.equal(parakeetV3.language, "multi");
  assert.equal(parakeetV3.supportsAutoLanguage, true);
  assert.equal(parakeetV3.recommended, true);
  assert.equal(parakeetV3.canImport, false);
  assert.ok(parakeetV3.supportedLanguages.includes("fr"));
  assert.ok(parakeetV3.supportedLanguages.includes("en"));
  assert.ok(parakeetV3.sizeBytes > 0);

  const orukeet = resolveRecognitionModel("orukeet-v0.1.0");
  assert.equal(orukeet.engine, "parakeet");
  assert.equal(orukeet.provider, "Oruk");
  assert.equal(orukeet.runtime, "offline");
  assert.equal(orukeet.language, "multi");
  assert.equal(orukeet.supportsAutoLanguage, true);
  assert.equal(orukeet.license, "CC-BY-SA-4.0");
  assert.ok(orukeet.sizeBytes > 0);

  const cohere = resolveRecognitionModel("cohere-transcribe-03-2026");
  assert.equal(cohere.engine, "parakeet");
  assert.equal(cohere.provider, "Cohere");
  assert.equal(cohere.supportsAutoLanguage, false);

  const englishOnly = resolveRecognitionModel("parakeet-tdt-110m-en");
  assert.equal(englishOnly.language, "en");
  assert.equal(englishOnly.supportsAutoLanguage, false);

  assert.equal(resolveRecognitionModel("nonexistent-model"), null);
  assert.ok(catalog.length >= Object.keys(WHISPER_LABELS).length + 2);
});

test("listModels filters Sherpa/Parakeet models by bundled native runtime and OS capability", async () => {
  const onlyOffline = createFakeManagers({ parakeetRuntimes: { offline: true, online: false } });
  const recognition = createCaptionRecognition({
    ...onlyOffline,
    getParakeetCapability: () => ({ supported: true }),
  });

  const models = recognition.listModels();
  assert.ok(models.some((m) => m.id === "turbo" && m.installed === true));
  assert.ok(models.some((m) => m.id === "parakeet-tdt-0.6b-v3" && m.installed === true));
  assert.ok(models.some((m) => m.id === "orukeet-v0.1.0" && m.installed === true));
  assert.ok(!models.some((m) => m.id === "nemotron-3.5-asr-streaming-0.6b"));

  const withUnavailable = recognition.listModels({ includeUnavailable: true });
  const nemotron = withUnavailable.find((m) => m.id === "nemotron-3.5-asr-streaming-0.6b");
  assert.equal(nemotron?.available, false);

  const unsupportedOs = createCaptionRecognition({
    ...createFakeManagers(),
    getParakeetCapability: () => ({
      supported: false,
      code: "PARAKEET_UNSUPPORTED_OS",
      message: "Parakeet requires macOS 15.5 or later.",
    }),
  });
  assert.ok(unsupportedOs.listModels().every((m) => m.engine === "whisper"));
  assert.equal(unsupportedOs.canRun("parakeet-tdt-0.6b-v3").code, "PARAKEET_UNSUPPORTED_OS");
  await assert.rejects(unsupportedOs.download("parakeet-tdt-0.6b-v3"), /macOS 15\.5/);
});

test("downloads delegate to existing main managers and installed status reads shared cache", async () => {
  const installedWhisper = new Set();
  const installedParakeet = new Set();
  const fake = createFakeManagers({ installedWhisper, installedParakeet });
  const recognition = createCaptionRecognition({
    ...fake,
    getParakeetCapability: () => ({ supported: true }),
  });

  assert.equal(recognition.isInstalled("small"), false);
  assert.equal(recognition.isInstalled("parakeet-tdt-0.6b-v3"), false);
  assert.equal(recognition.getWhisperModelsDir(), "/shared/cache/whisper-models");
  assert.equal(recognition.getParakeetModelsDir(), "/shared/cache/parakeet-models");
  assert.equal(recognition.getModelsDir("orukeet-v0.1.0"), "/shared/cache/parakeet-models");

  const progress = () => {};
  await recognition.download("small", progress);
  await recognition.download("parakeet-tdt-0.6b-v3", progress);
  await recognition.download("orukeet-v0.1.0");

  assert.deepEqual(
    fake.calls.mainWhisperDownload.map((c) => c.id),
    ["small"]
  );
  assert.deepEqual(
    fake.calls.mainParakeetDownload.map((c) => c.id),
    ["parakeet-tdt-0.6b-v3", "orukeet-v0.1.0"]
  );
  assert.equal(recognition.isInstalled("small"), true);
  assert.equal(recognition.isInstalled("parakeet-tdt-0.6b-v3"), true);
  assert.equal(recognition.isInstalled("orukeet-v0.1.0"), true);

  await assert.rejects(recognition.download("does-not-exist"), /Unknown recognition model/);
});

test("transcribe routes by model ID, isolates from main dictation, switches engines cleanly", async () => {
  const fake = createFakeManagers({
    whisperResult: { success: true, text: "  Hello world  " },
    parakeetResult: { success: true, text: "  Bonjour le monde  ", warning: "truncated" },
  });
  const recognition = createCaptionRecognition({
    ...fake,
    idleTimeoutMs: 5000,
    getParakeetCapability: () => ({ supported: true }),
  });

  assert.deepEqual(fake.calls.whisperIdleSeconds, [5]);

  const audio = Buffer.from("RIFFfake");
  const wRes = await recognition.transcribe(audio, { model: "turbo", language: "en" });
  assert.deepEqual(wRes, {
    success: true,
    text: "Hello world",
    detectedLanguage: null,
    engine: "whisper",
    model: "turbo",
  });
  assert.equal(fake.calls.captionWhisperTranscribe.length, 1);
  assert.equal(fake.calls.captionWhisperTranscribe[0].options.vadEnabled, true);
  assert.equal(fake.calls.captionWhisperTranscribe[0].options.skipDecoderThresholds, true);

  // Switching to Parakeet stops dedicated caption Whisper, never main managers.
  const pRes = await recognition.transcribe(audio, {
    model: "parakeet-tdt-0.6b-v3",
    language: "auto",
  });
  assert.deepEqual(pRes, {
    success: true,
    text: "Bonjour le monde",
    detectedLanguage: null,
    engine: "parakeet",
    model: "parakeet-tdt-0.6b-v3",
    warning: "truncated",
  });
  assert.equal(fake.calls.captionWhisperStop, 1);
  assert.equal(fake.calls.captionParakeetTranscribe.length, 1);

  // Switching back to Whisper stops dedicated caption Parakeet.
  await recognition.transcribe(audio, { model: "turbo", language: "fr" });
  assert.equal(fake.calls.captionParakeetStop, 1);

  await recognition.stop();
  assert.equal(fake.calls.mainWhisperStop, 0);
  assert.equal(fake.calls.mainParakeetStop, 0);
});

test("dedicated Parakeet server stops after idle timeout and explicit stop prevents stray timers", async () => {
  let resolveInFlight;
  const fake = createFakeManagers({
    parakeetResult: () =>
      new Promise((resolve) => {
        resolveInFlight = () => resolve({ success: true, text: "Test idle" });
      }),
  });
  const recognition = createCaptionRecognition({
    ...fake,
    idleTimeoutMs: 40,
    getParakeetCapability: () => ({ supported: true }),
  });

  // First run: idle timer fires after 40ms.
  const first = recognition.transcribe(Buffer.from("a"), { model: "orukeet-v0.1.0" });
  resolveInFlight();
  assert.equal((await first).text, "Test idle");
  assert.equal(fake.calls.captionParakeetStop, 0);

  await new Promise((r) => setTimeout(r, 90));
  assert.equal(fake.calls.captionParakeetStop, 1);
  assert.equal(fake.calls.mainParakeetStop, 0);

  // Second run: explicit stop while in-flight stops immediately and must not re-arm idle timer.
  const second = recognition.transcribe(Buffer.from("b"), { model: "orukeet-v0.1.0" });
  await recognition.stop();
  assert.equal(fake.calls.captionParakeetStop, 2);
  resolveInFlight();
  await second;
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(fake.calls.captionParakeetStop, 2);
});

test("extractDetectedLanguage captures reliable languages and ignores unreliable/missing values", async () => {
  assert.equal(extractDetectedLanguage({ detected_language: "french" }), "fr");
  assert.equal(
    extractDetectedLanguage({ detected_language: "french", detected_language_probability: 0.98 }),
    "fr"
  );
  assert.equal(
    extractDetectedLanguage({ detected_language: "french", detected_language_probability: 0.4 }),
    null
  );
  assert.equal(extractDetectedLanguage({ detectedLanguage: "pt-BR" }), "pt");
  assert.equal(extractDetectedLanguage({ lang: "<|es|>" }), "es");
  assert.equal(extractDetectedLanguage({ lang: "" }), null);
  assert.equal(extractDetectedLanguage({ language: "auto" }), null);
  assert.equal(extractDetectedLanguage({ language: "multilingual" }), null);
  assert.equal(extractDetectedLanguage({ text: "Bonjour" }), null);

  const fake = createFakeManagers({
    whisperResult: {
      success: true,
      text: "Bonjour tout le monde",
      detected_language: "french",
      detected_language_probability: 0.99,
    },
    parakeetResult: { success: false, code: "NO_SPEECH_DETECTED", message: "No audio detected" },
  });
  const recognition = createCaptionRecognition({
    ...fake,
    getParakeetCapability: () => ({ supported: true }),
  });

  const detected = await recognition.transcribe(Buffer.from("a"), {
    model: "turbo",
    language: "auto",
  });
  assert.equal(detected.detectedLanguage, "fr");

  const silence = await recognition.transcribe(Buffer.from("b"), {
    model: "parakeet-tdt-0.6b-v3",
    language: "auto",
  });
  assert.deepEqual(silence, {
    success: false,
    text: "",
    detectedLanguage: null,
    engine: "parakeet",
    model: "parakeet-tdt-0.6b-v3",
    code: "NO_SPEECH_DETECTED",
    message: "No audio detected",
  });

  await recognition.stop();
});

test("remove unloads the caption sidecars, then deletes one model through the shared manager", async () => {
  const fakes = createFakeManagers();
  const deleted = [];
  const order = [];
  fakes.whisperManager.deleteWhisperModel = async (id) => {
    order.push("delete");
    deleted.push(["whisper", id]);
    return { success: true, model: id, freed_bytes: 3 };
  };
  fakes.parakeetManager.deleteParakeetModel = async (id) => {
    deleted.push(["parakeet", id]);
    return { success: true, model: id, freed_bytes: 5 };
  };
  const stopWhisper = fakes.captionWhisper.stopServer;
  fakes.captionWhisper.stopServer = async () => {
    order.push("unload");
    return stopWhisper();
  };
  const recognition = createCaptionRecognition({
    ...fakes,
    getParakeetCapability: () => ({ supported: true }),
  });

  assert.deepEqual(await recognition.remove("turbo"), {
    success: true,
    model: "turbo",
    engine: "whisper",
    freedBytes: 3,
  });
  assert.deepEqual(order, ["unload", "delete"]);
  assert.ok(fakes.calls.captionParakeetStop >= 1);

  const parakeet = await recognition.remove("parakeet-tdt-0.6b-v3");
  assert.equal(parakeet.success, true);
  assert.equal(parakeet.engine, "parakeet");
  assert.deepEqual(deleted, [
    ["whisper", "turbo"],
    ["parakeet", "parakeet-tdt-0.6b-v3"],
  ]);

  assert.equal((await recognition.remove("tiny")).code, "NOT_INSTALLED");
  assert.equal((await recognition.remove("nope")).code, "UNKNOWN_MODEL");
  fakes.parakeetManager.currentDownloadProcess = { model: "orukeet-v0.1.0" };
  assert.equal((await recognition.remove("orukeet-v0.1.0")).code, "DOWNLOAD_IN_PROGRESS");
  fakes.whisperManager.deleteWhisperModel = async () => ({
    success: false,
    error: "Wait for the active transcription to finish before deleting this model",
  });
  fakes.captionWhisper.isModelDownloaded = () => true;
  const busy = await recognition.remove("base");
  assert.equal(busy.success, false);
  assert.match(busy.error, /active transcription/);
  assert.equal(deleted.length, 2);
});
