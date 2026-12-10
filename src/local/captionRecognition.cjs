"use strict";

const WhisperManager = require("../helpers/whisper");
const ParakeetManager = require("../helpers/parakeet");
const { getParakeetCapability } = require("../helpers/parakeetCapability");
const { getModelRuntime, getModelType } = require("../helpers/parakeetModelInfo");
const { registryData: defaultRegistryData } = require("../models/registryData.js");

const DEFAULT_RECOGNITION_MODEL = "turbo";
const DEFAULT_IDLE_TIMEOUT_MS = 5000;
const MIN_RELIABLE_LANGUAGE_PROBABILITY = 0.6;

const WHISPER_LABELS = Object.freeze({
  tiny: "Whisper Tiny",
  base: "Whisper Base",
  small: "Whisper Small",
  medium: "Whisper Medium",
  large: "Whisper Large v3",
  "large-q5": "Whisper Large v3 Q5",
  turbo: "Whisper Large v3 Turbo",
  "turbo-q5": "Whisper Large v3 Turbo Q5",
});

const PARAKEET_LABELS = Object.freeze({
  "parakeet-tdt-0.6b-v3": "Parakeet TDT 0.6B v3",
});

// Preferred display ordering for bundled Sherpa/Parakeet models: multilingual first.
const PARAKEET_PREFERRED_ORDER = Object.freeze([
  "parakeet-tdt-0.6b-v3",
  "nemotron-3.5-asr-streaming-0.6b",
  "parakeet-unified-en-0.6b",
  "parakeet-tdt-110m-en",
  "nemotron-speech-streaming-en-0.6b",
  "orukeet-v0.1.0",
  "openwhispr-ribbon-1",
  "cohere-transcribe-03-2026",
]);

const NON_LANGUAGE_TOKENS = new Set([
  "",
  "auto",
  "unknown",
  "und",
  "multi",
  "multilingual",
  "none",
  "nospeech",
]);

// Whisper servers emit full English language names in verbose_json (e.g. "french").
const LANGUAGE_NAME_TO_ISO = Object.freeze({
  arabic: "ar",
  bulgarian: "bg",
  chinese: "zh",
  croatian: "hr",
  czech: "cs",
  danish: "da",
  dutch: "nl",
  english: "en",
  estonian: "et",
  finnish: "fi",
  french: "fr",
  german: "de",
  greek: "el",
  hindi: "hi",
  hungarian: "hu",
  italian: "it",
  japanese: "ja",
  korean: "ko",
  latvian: "lv",
  lithuanian: "lt",
  maltese: "mt",
  polish: "pl",
  portuguese: "pt",
  romanian: "ro",
  russian: "ru",
  slovak: "sk",
  slovenian: "sl",
  spanish: "es",
  swedish: "sv",
  turkish: "tr",
  ukrainian: "uk",
  vietnamese: "vi",
});

function resolveSizeBytes(model) {
  if (Number.isFinite(model?.expectedSizeBytes) && model.expectedSizeBytes > 0) {
    return model.expectedSizeBytes;
  }
  if (Number.isFinite(model?.sizeMb) && model.sizeMb > 0) {
    return Math.round(model.sizeMb * 1_000_000);
  }
  return undefined;
}

function normalizeLanguageTag(value) {
  if (typeof value !== "string") return null;
  const cleaned = value.trim().replace(/^<\|/, "").replace(/\|>$/, "").trim().toLowerCase();
  if (NON_LANGUAGE_TOKENS.has(cleaned)) return null;
  if (Object.hasOwn(LANGUAGE_NAME_TO_ISO, cleaned)) {
    return LANGUAGE_NAME_TO_ISO[cleaned];
  }
  const base = cleaned.replace(/_/g, "-").split("-")[0];
  if (NON_LANGUAGE_TOKENS.has(base)) return null;
  return /^[a-z]{2}$/.test(base) ? base : null;
}

function extractDetectedLanguage(rawResult) {
  if (!rawResult || typeof rawResult !== "object") return null;

  const probability =
    rawResult.detectedLanguageProbability ??
    rawResult.detected_language_probability ??
    rawResult.languageProbability;
  if (
    typeof probability === "number" &&
    Number.isFinite(probability) &&
    probability < MIN_RELIABLE_LANGUAGE_PROBABILITY
  ) {
    return null;
  }

  for (const candidate of [
    rawResult.detectedLanguage,
    rawResult.detected_language,
    rawResult.language,
    rawResult.lang,
  ]) {
    const normalized = normalizeLanguageTag(candidate);
    if (normalized) return normalized;
  }

  return null;
}

function parakeetProviderLabel(model) {
  if (typeof model?.organization?.name === "string" && model.organization.name.trim()) {
    return model.organization.name.trim();
  }
  if (model?.modelType === "cohere-transcribe") return "Cohere";
  return "NVIDIA";
}

function normalizeCatalogLanguage(model) {
  const supported = Array.isArray(model?.supportedLanguages) ? model.supportedLanguages : [];
  if (model?.language === "multilingual" || model?.language === "multi" || supported.length > 1) {
    return "multi";
  }
  if (typeof model?.language === "string" && model.language.trim()) {
    return model.language.trim().toLowerCase();
  }
  return supported[0] ? String(supported[0]).toLowerCase() : "multi";
}

function buildWhisperDescriptor(id, model) {
  const sizeBytes = resolveSizeBytes(model);
  return {
    id,
    engine: "whisper",
    provider: "Whisper",
    runtime: "whisper",
    label: WHISPER_LABELS[id],
    language: "multi",
    supportedLanguages: null,
    supportsAutoLanguage: true,
    ...(typeof model?.size === "string" ? { size: model.size } : {}),
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
    ...(typeof model?.description === "string" ? { description: model.description } : {}),
    recommended: id === DEFAULT_RECOGNITION_MODEL,
    canImport: true,
  };
}

function buildParakeetDescriptor(id, model) {
  const runtime =
    model?.runtime === "online" || model?.runtime === "offline"
      ? model.runtime
      : getModelRuntime(id);
  const modelType = typeof model?.modelType === "string" ? model.modelType : getModelType(id);
  const supportedLanguages = Array.isArray(model?.supportedLanguages)
    ? [...model.supportedLanguages]
    : null;
  const language = normalizeCatalogLanguage(model);
  const sizeBytes = resolveSizeBytes(model);
  const supportsAutoLanguage =
    modelType !== "cohere-transcribe" &&
    language === "multi" &&
    (!supportedLanguages || supportedLanguages.length > 1);

  return {
    id,
    engine: "parakeet",
    provider: parakeetProviderLabel(model),
    runtime,
    label: PARAKEET_LABELS[id] || model?.name || id,
    language,
    supportedLanguages,
    supportsAutoLanguage,
    ...(typeof model?.size === "string" ? { size: model.size } : {}),
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
    ...(typeof model?.description === "string" ? { description: model.description } : {}),
    ...(typeof model?.license === "string" ? { license: model.license } : {}),
    recommended: id === "parakeet-tdt-0.6b-v3" || model?.recommended === true,
    canImport: false,
  };
}

function listRecognitionCatalog(registry = defaultRegistryData) {
  const entries = [];
  const seen = new Set();

  const whisperModels = registry?.whisperModels || {};
  for (const [id, model] of Object.entries(whisperModels)) {
    if (!Object.hasOwn(WHISPER_LABELS, id) || !model || model.retired) continue;
    entries.push(buildWhisperDescriptor(id, model));
    seen.add(id);
  }

  const parakeetModels = registry?.parakeetModels || {};
  const parakeetIds = [
    ...PARAKEET_PREFERRED_ORDER.filter((id) => Object.hasOwn(parakeetModels, id)),
    ...Object.keys(parakeetModels).filter((id) => !PARAKEET_PREFERRED_ORDER.includes(id)),
  ];

  for (const id of parakeetIds) {
    const model = parakeetModels[id];
    if (!model || model.retired || seen.has(id)) continue;
    entries.push(buildParakeetDescriptor(id, model));
    seen.add(id);
  }

  return entries;
}

function getRecognitionModelIds(registry = defaultRegistryData) {
  return listRecognitionCatalog(registry).map((entry) => entry.id);
}

function resolveRecognitionModel(modelId, registry = defaultRegistryData) {
  if (typeof modelId !== "string" || !modelId) return null;
  return listRecognitionCatalog(registry).find((entry) => entry.id === modelId) || null;
}

function createAbortError(message = "Caption transcription cancelled") {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

function createCaptionRecognition(options = {}) {
  const {
    whisperManager = null,
    parakeetManager = null,
    cuda = null,
    vulkan = null,
    registryData = defaultRegistryData,
    idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
    sidecarName = "accessibility-whisper",
    captionWhisper: injectedWhisper = null,
    captionParakeet: injectedParakeet = null,
    getParakeetCapability: checkParakeetCapability = getParakeetCapability,
  } = options;

  const effectiveIdleTimeoutMs =
    Number.isInteger(idleTimeoutMs) && idleTimeoutMs >= 0 ? idleTimeoutMs : DEFAULT_IDLE_TIMEOUT_MS;

  const captionWhisper = injectedWhisper || new WhisperManager({ sidecarName });
  if (
    (cuda || vulkan || !injectedWhisper) &&
    typeof captionWhisper.setGpuBinaryManagers === "function"
  ) {
    captionWhisper.setGpuBinaryManagers({ cuda, vulkan });
  }
  if (typeof captionWhisper.serverManager?.setIdleTimeoutSeconds === "function") {
    const idleSeconds =
      effectiveIdleTimeoutMs === 0 ? 0 : Math.max(1, Math.ceil(effectiveIdleTimeoutMs / 1000));
    captionWhisper.serverManager.setIdleTimeoutSeconds(idleSeconds);
  }

  const captionParakeet =
    injectedParakeet || new ParakeetManager({ sidecarName: "accessibility-parakeet" });

  let activeEngine = null;
  let parakeetActiveTranscriptions = 0;
  let parakeetIdleTimer = null;
  let parakeetStopPromise = null;
  let whisperStopPromise = null;
  let stopGeneration = 0;

  function clearParakeetIdleTimer() {
    if (parakeetIdleTimer) {
      clearTimeout(parakeetIdleTimer);
      parakeetIdleTimer = null;
    }
  }

  function stopParakeet() {
    clearParakeetIdleTimer();
    if (parakeetStopPromise) return parakeetStopPromise;
    const pending = Promise.resolve()
      .then(() => captionParakeet.stopServer?.())
      .finally(() => {
        if (parakeetStopPromise === pending) parakeetStopPromise = null;
        if (activeEngine === "parakeet") activeEngine = null;
      });
    parakeetStopPromise = pending;
    return pending;
  }

  function stopWhisper() {
    if (whisperStopPromise) return whisperStopPromise;
    const pending = Promise.resolve()
      .then(() => captionWhisper.stopServer?.())
      .finally(() => {
        if (whisperStopPromise === pending) whisperStopPromise = null;
        if (activeEngine === "whisper") activeEngine = null;
      });
    whisperStopPromise = pending;
    return pending;
  }

  function armParakeetIdleTimer() {
    clearParakeetIdleTimer();
    if (effectiveIdleTimeoutMs <= 0 || parakeetActiveTranscriptions > 0) return;
    const timer = setTimeout(() => {
      if (parakeetIdleTimer !== timer) return;
      parakeetIdleTimer = null;
      if (parakeetActiveTranscriptions > 0) return;
      void stopParakeet().catch(() => {});
    }, effectiveIdleTimeoutMs);
    timer.unref?.();
    parakeetIdleTimer = timer;
  }

  function resolveModel(modelId) {
    return resolveRecognitionModel(modelId, registryData);
  }

  function isEntryAvailable(entry) {
    if (!entry) return false;
    if (entry.engine === "whisper") {
      return Boolean(captionWhisper.serverManager?.isAvailable?.());
    }
    const capability = checkParakeetCapability();
    if (!capability?.supported) return false;
    return Boolean(captionParakeet.serverManager?.isAvailable?.(entry.runtime));
  }

  function isEntryInstalled(entry) {
    if (!entry) return false;
    try {
      return entry.engine === "whisper"
        ? Boolean(captionWhisper.isModelDownloaded(entry.id))
        : Boolean(captionParakeet.isModelDownloaded(entry.id));
    } catch {
      return false;
    }
  }

  function isAvailable(modelId) {
    return isEntryAvailable(resolveModel(modelId));
  }

  function isInstalled(modelId) {
    return isEntryInstalled(resolveModel(modelId));
  }

  function canRun(modelId) {
    const entry = resolveModel(modelId);
    if (!entry) {
      return { ok: false, code: "UNKNOWN_MODEL", message: `Unknown recognition model: ${modelId}` };
    }
    if (entry.engine === "parakeet") {
      const capability = checkParakeetCapability();
      if (!capability?.supported) {
        return {
          ok: false,
          code: capability?.code || "PARAKEET_UNSUPPORTED",
          message:
            capability?.message ||
            `${entry.label} is not supported on this operating system version.`,
        };
      }
      if (!captionParakeet.serverManager?.isAvailable?.(entry.runtime)) {
        return {
          ok: false,
          code: "RUNTIME_UNAVAILABLE",
          message: `The bundled sherpa-onnx ${entry.runtime} runtime is unavailable.`,
        };
      }
    } else if (!captionWhisper.serverManager?.isAvailable?.()) {
      return {
        ok: false,
        code: "RUNTIME_UNAVAILABLE",
        message: "The bundled whisper-server runtime is unavailable.",
      };
    }

    if (!isEntryInstalled(entry)) {
      return {
        ok: false,
        code: "MODEL_NOT_INSTALLED",
        message:
          entry.engine === "whisper"
            ? "Download a Whisper model in Settings."
            : `Download ${entry.label} in Settings.`,
      };
    }

    return { ok: true, model: entry };
  }

  function listModels({ includeUnavailable = false } = {}) {
    const results = [];
    for (const entry of listRecognitionCatalog(registryData)) {
      const available = isEntryAvailable(entry);
      if (entry.engine === "parakeet" && !available && !includeUnavailable) {
        continue;
      }
      results.push({
        ...entry,
        available,
        installed: isEntryInstalled(entry),
      });
    }
    return results;
  }

  async function download(modelId, progressCallback = null) {
    const entry = resolveModel(modelId);
    if (!entry) {
      throw new Error(`Unknown recognition model: ${modelId}`);
    }

    if (entry.engine === "whisper") {
      const downloader = whisperManager || captionWhisper;
      return downloader.downloadWhisperModel(entry.id, progressCallback);
    }

    const capability = checkParakeetCapability();
    if (!capability?.supported) {
      throw new Error(
        capability?.message || `${entry.label} is not supported on this operating system version.`
      );
    }
    if (!captionParakeet.serverManager?.isAvailable?.(entry.runtime)) {
      throw new Error(`The bundled sherpa-onnx ${entry.runtime} runtime is unavailable.`);
    }

    const downloader = parakeetManager || captionParakeet;
    return downloader.downloadParakeetModel(entry.id, progressCallback);
  }

  async function transcribe(audio, transcribeOptions = {}) {
    const {
      model,
      language = "auto",
      signal,
      vadEnabled = true,
      skipDecoderThresholds = true,
    } = transcribeOptions;

    if (signal?.aborted) {
      throw createAbortError();
    }

    const readiness = canRun(model);
    if (!readiness.ok) {
      throw Object.assign(new Error(readiness.message), { code: readiness.code });
    }
    const entry = readiness.model;

    if (entry.engine === "whisper") {
      const runGeneration = stopGeneration;
      if (activeEngine === "parakeet" || parakeetIdleTimer || parakeetStopPromise) {
        await stopParakeet().catch(() => {});
      }
      if (whisperStopPromise) {
        await whisperStopPromise.catch(() => {});
      }
      if (signal?.aborted || stopGeneration !== runGeneration) throw createAbortError();

      activeEngine = "whisper";
      const raw = await captionWhisper.transcribeLocalWhisper(audio, {
        model: entry.id,
        language: language || "auto",
        includeLanguage: language === "auto",
        vadEnabled,
        skipDecoderThresholds,
        signal,
      });
      return normalizeTranscriptionResult(raw, entry);
    }

    // Dedicated Parakeet / Sherpa path with 5-second idle unloading.
    const runGeneration = stopGeneration;
    if (activeEngine === "whisper" || whisperStopPromise) {
      await stopWhisper().catch(() => {});
    }

    clearParakeetIdleTimer();
    parakeetActiveTranscriptions += 1;
    try {
      if (parakeetStopPromise) {
        await parakeetStopPromise.catch(() => {});
      }
      if (signal?.aborted || stopGeneration !== runGeneration) throw createAbortError();

      activeEngine = "parakeet";
      const raw = await captionParakeet.transcribeLocalParakeet(audio, {
        model: entry.id,
        language: language || "auto",
        signal,
      });
      return normalizeTranscriptionResult(raw, entry);
    } finally {
      parakeetActiveTranscriptions -= 1;
      if (parakeetActiveTranscriptions === 0 && stopGeneration === runGeneration) {
        armParakeetIdleTimer();
      }
    }
  }

  async function stop() {
    stopGeneration += 1;
    clearParakeetIdleTimer();
    await Promise.allSettled([stopWhisper(), stopParakeet()]);
    activeEngine = null;
  }

  // Deletes one installed recognition model through the app's normal delete path
  // (the shared dictation manager, so its installed-model record and, for Whisper,
  // its own server unload stay consistent). The caption sidecars are unloaded first
  // so neither keeps the files mapped. Only this model's file or folder is removed.
  async function remove(modelId) {
    const entry = resolveModel(modelId);
    if (!entry) {
      return {
        success: false,
        code: "UNKNOWN_MODEL",
        error: `Unknown recognition model: ${modelId}`,
      };
    }
    const deleter =
      entry.engine === "whisper"
        ? whisperManager || captionWhisper
        : parakeetManager || captionParakeet;
    if (deleter.currentDownloadProcess?.model === entry.id) {
      return {
        success: false,
        code: "DOWNLOAD_IN_PROGRESS",
        error: "Cancel the model download before deleting it",
      };
    }
    if (!isEntryInstalled(entry)) {
      return { success: false, code: "NOT_INSTALLED", error: "Model not found" };
    }
    await stop();
    const result =
      entry.engine === "whisper"
        ? await deleter.deleteWhisperModel(entry.id)
        : await deleter.deleteParakeetModel(entry.id);
    if (!result?.success) {
      return {
        success: false,
        code: result?.code || "DELETE_FAILED",
        error: result?.error || "The model could not be deleted",
      };
    }
    return { success: true, model: entry.id, engine: entry.engine, freedBytes: result.freed_bytes };
  }

  function getWhisperModelsDir() {
    return captionWhisper.getModelsDir();
  }

  function getParakeetModelsDir() {
    return captionParakeet.getModelsDir();
  }

  function getModelsDir(modelId) {
    const entry = modelId ? resolveModel(modelId) : null;
    return entry?.engine === "parakeet" ? getParakeetModelsDir() : getWhisperModelsDir();
  }

  function getStatus() {
    return {
      activeEngine,
      idleTimeoutMs: effectiveIdleTimeoutMs,
      whisper: captionWhisper.getServerStatus?.() ?? null,
      parakeet: captionParakeet.getServerStatus?.() ?? null,
    };
  }

  return {
    listModels,
    resolveModel,
    isAvailable,
    isInstalled,
    canRun,
    download,
    remove,
    transcribe,
    stop,
    dispose: stop,
    getWhisperModelsDir,
    getParakeetModelsDir,
    getModelsDir,
    getStatus,
  };
}

function normalizeTranscriptionResult(raw, entry) {
  const detectedLanguage = extractDetectedLanguage(raw);
  if (raw && raw.success && typeof raw.text === "string" && raw.text.trim()) {
    return {
      success: true,
      text: raw.text.trim(),
      detectedLanguage,
      engine: entry.engine,
      model: entry.id,
      ...(raw.warning ? { warning: raw.warning } : {}),
    };
  }
  return {
    success: false,
    text: "",
    detectedLanguage: null,
    engine: entry.engine,
    model: entry.id,
    ...(raw?.code ? { code: raw.code } : {}),
    ...(raw?.error ? { error: raw.error } : {}),
    ...(raw?.message ? { message: raw.message } : {}),
  };
}

module.exports = {
  DEFAULT_RECOGNITION_MODEL,
  DEFAULT_IDLE_TIMEOUT_MS,
  WHISPER_LABELS,
  createCaptionRecognition,
  listRecognitionCatalog,
  getRecognitionModelIds,
  resolveRecognitionModel,
  extractDetectedLanguage,
  normalizeLanguageTag,
};
