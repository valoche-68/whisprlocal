"use strict";
// Hugging Face discovery and installs for local accessibility models: translation (one
// compatible llama.cpp GGUF file) and read-aloud voices (official Piper .onnx +
// .onnx.json pairs). Public Hub API only: no account, no token, so gated or private
// repositories are never offered.
//
// Trust rules:
// - Translation downloads come only from the registry's trusted publishers, at a pinned
//   commit, with the Hub's LFS SHA-256 and size, from single-file GGUF repos whose
//   architecture llama.cpp can run as a chat model, under a license from SAFE_LICENSES.
// - Voice downloads come only from the official rhasspy/piper-voices repository: the
//   curated voices with their shipped pins, or a voice listed in the official voices.json
//   at a pinned commit, verified with the Hub's checksums (LFS SHA-256 for the model, git
//   blob SHA-1 for the small config and model card) and whose MODEL_CARD names only
//   safe dataset licenses. Such an install keeps its verified MODEL_CARD and a
//   source.json ({ url }: the card's blob URL at the pinned commit) for attribution.
// Other repositories can be browsed (and opened on the Hub) but never installed here.
//
// Contract: every method resolves to an envelope and never throws.
//   search(kind, query, sort, parameters) -> { success, repos: [...] }
//   list(kind, repo, revision?)            -> { success, repo, url, revision, files: [...] }
//   download(kind, { repo, path, revision? }) -> { success, model?, fileName?, error?, code? }
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const hub = require("../helpers/huggingFaceWhisperHub");
const { TRUSTED_HF_PUBLISHERS } = require("../helpers/registryDownloadTrust");
const { CURATED_VOICES, validateVoiceConfig } = require("./accessibilityModels.cjs");

const HUB_ORIGIN = hub.HUB_ORIGIN;
const KINDS = new Set(["translation", "voice"]);
const PIPER_REPO = "rhasspy/piper-voices";
const VOICE_PUBLISHERS = new Set(["rhasspy"]);

// Multilingual instruction models the app already offers for translation (see the
// translators table in accessibility.cjs and TRANSLATION_RECOMMENDED).
const TRANSLATION_PRESETS = Object.freeze([
  "Qwen/Qwen3-1.7B-GGUF",
  "bartowski/Qwen_Qwen3.5-2B-GGUF",
  "mistralai/Ministral-3-3B-Instruct-2512-GGUF",
  "Qwen/Qwen3-4B-GGUF",
  "bartowski/Qwen_Qwen3.5-4B-GGUF",
  "bartowski/google_gemma-4-E4B-it-GGUF",
]);

// Hub license ids accepted for translation models.
const SAFE_LICENSES = new Set([
  "apache-2.0",
  "mit",
  "bsd-2-clause",
  "bsd-3-clause",
  "cc0-1.0",
  "cc-by-4.0",
  "cc-by-sa-4.0",
  "gemma",
]);

// Text decoder families available in the bundled llama-server. Hub GGUF metadata also
// covers audio, embeddings and vision weights, so the format alone is insufficient.
const TRANSLATION_ARCHITECTURES = new Set([
  "llama",
  "qwen2",
  "qwen2moe",
  "qwen3",
  "qwen3moe",
  "qwen35",
  "qwen35moe",
  "gemma",
  "gemma2",
  "gemma3",
  "gemma4",
  "mistral3",
  "mistral4",
  "hy_v3",
  "hy_v4",
  "plamo2",
  "plamo3",
  "lfm2",
  "lfm2moe",
  "lfm3",
  "cohere2",
  "phi3",
  "phi4",
  "deepseek2",
  "deepseek3",
]);

const SORTS = Object.freeze({
  trending: "trendingScore",
  likes: "likes",
  downloads: "downloads",
  popular: "downloads",
  created: "createdAt",
  recent: "lastModified",
  largest: "downloads",
  smallest: "downloads",
});
const PARAMETER_BUCKETS = Object.freeze({
  any: () => true,
  small: (n) => n < 3e9,
  medium: (n) => n >= 3e9 && n <= 8e9,
  large: (n) => n > 8e9,
});
const SEARCH_EXPAND = [
  "downloads",
  "likes",
  "createdAt",
  "lastModified",
  "trendingScore",
  "gguf",
  "gated",
  "private",
  "tags",
];

const FETCH_TIMEOUT_MS = 15000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const SEARCH_LIMIT = 50;
const MAX_RESULTS = 30;
const MAX_FILES = 300;
const MAX_VOICES = 2000;
const MIN_GGUF_BYTES = 1_000_000;
const MAX_GGUF_BYTES = 16 * 1024 ** 3;
const MIN_VOICE_BYTES = 1024 * 1024;
const MAX_VOICE_BYTES = 512 * 1024 * 1024;
const MAX_CONFIG_BYTES = 2 * 1024 * 1024;
const MAX_CARD_BYTES = 64 * 1024;
const REVISION = /^[a-f0-9]{40}$/;
// What a caller may ask for: a commit, "main" or a simple tag/branch. Always resolved to
// the commit the Hub reports, which every download URL is then pinned to.
const REVISION_REF = /^(?:[a-f0-9]{40}|[A-Za-z0-9](?:[A-Za-z0-9._-]{0,62}[A-Za-z0-9])?)$/;
const isRevisionRef = (value) =>
  typeof value === "string" && REVISION_REF.test(value) && !value.includes("..");
const SHA256 = /^[a-f0-9]{64}$/;
const SHA1 = /^[a-f0-9]{40}$/;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/;
const SPLIT_GGUF = /-\d{5}-of-\d{5}\.gguf$/i;

function coded(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

function failure(error) {
  if (error?.code === "NETWORK_POLICY")
    return { success: false, code: "NETWORK_POLICY", error: error.message };
  if ([401, 403, 404].includes(error?.statusCode))
    return {
      success: false,
      code: "REPO_UNAVAILABLE",
      error: "This repository is not publicly available",
    };
  if (error?.isAbort) return { success: false, code: "DOWNLOAD_CANCELLED", error: "Cancelled" };
  const code = typeof error?.code === "string" && /^[A-Z_]+$/.test(error.code) ? error.code : null;
  return {
    success: false,
    code: code || "HUB_UNAVAILABLE",
    error: (code && error?.message) || "Hugging Face could not be reached",
  };
}

const isTrusted = (kind, repoId) =>
  hub.isValidRepoId(repoId) &&
  (kind === "voice" ? VOICE_PUBLISHERS : TRUSTED_HF_PUBLISHERS).has(repoId.split("/")[0]);

function repoPath(repoId) {
  if (!hub.isValidRepoId(repoId)) throw coded("INVALID_REPO", "Invalid Hugging Face repository");
  return repoId.split("/").map(encodeURIComponent).join("/");
}

const encodeFilePath = (filePath) => filePath.split("/").map(encodeURIComponent).join("/");

function resolveUrl(repoId, revision, filePath) {
  if (!REVISION.test(revision || "")) throw coded("INVALID_REVISION", "Invalid revision");
  return `${HUB_ORIGIN}/${repoPath(repoId)}/resolve/${revision}/${encodeFilePath(filePath)}`;
}

function infoUrl(repoId, revision, { blobs = false, expand = null } = {}) {
  const base = revision
    ? `${HUB_ORIGIN}/api/models/${repoPath(repoId)}/revision/${encodeURIComponent(revision)}`
    : `${HUB_ORIGIN}/api/models/${repoPath(repoId)}`;
  const params = new URLSearchParams();
  if (blobs) params.set("blobs", "true");
  for (const field of expand || []) params.append("expand[]", field);
  const query = params.toString();
  return query ? `${base}?${query}` : base;
}

// "owner/name", "https://huggingface.co/owner/name[/...]" or "hf.co/owner/name".
function parseRepoReference(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (hub.isValidRepoId(text)) return text;
  let url;
  try {
    url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  if (url.protocol !== "https:" || !["huggingface.co", "hf.co"].includes(host)) return null;
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts[0] === "models") parts.shift();
  if (parts.length < 2 || ["datasets", "spaces", "api"].includes(parts[0])) return null;
  const id = `${parts[0]}/${parts[1]}`;
  return hub.isValidRepoId(id) ? id : null;
}

function licenseOf(raw) {
  const card = raw?.cardData?.license;
  if (typeof card === "string") return card.toLowerCase();
  const tag = (Array.isArray(raw?.tags) ? raw.tags : []).find(
    (t) => typeof t === "string" && t.startsWith("license:")
  );
  return tag ? tag.slice("license:".length).toLowerCase() : null;
}

function parametersOf(raw) {
  const value = raw?.gguf?.total ?? raw?.safetensors?.total;
  return Number.isFinite(value) && value > 0 ? value : null;
}

function architectureOf(raw) {
  const value = raw?.gguf?.architecture;
  return typeof value === "string" ? value.toLowerCase() : null;
}

function isoDate(value) {
  if (typeof value !== "string") return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

function summarize(kind, raw) {
  const id = typeof raw?.id === "string" ? raw.id : raw?.modelId;
  if (!hub.isValidRepoId(id) || raw?.private === true || raw?.disabled === true) return null;
  if (raw?.gated && raw.gated !== false) return null;
  const parameters = parametersOf(raw);
  const repo = {
    id,
    url: `${HUB_ORIGIN}/${id}`,
    downloads: Number.isFinite(raw.downloads) ? raw.downloads : 0,
    likes: Number.isFinite(raw.likes) ? raw.likes : 0,
    trusted: isTrusted(kind, id),
  };
  if (kind === "translation" && parameters) repo.parameters = parameters;
  const createdAt = isoDate(raw.createdAt);
  const lastModified = isoDate(raw.lastModified);
  if (createdAt) repo.createdAt = createdAt;
  if (lastModified) repo.lastModified = lastModified;
  Object.defineProperty(repo, "_trending", {
    value: Number.isFinite(raw.trendingScore) ? raw.trendingScore : 0,
  });
  Object.defineProperty(repo, "_compatible", {
    value:
      kind === "translation"
        ? TRANSLATION_ARCHITECTURES.has(architectureOf(raw))
        : id === PIPER_REPO || /piper/i.test(id) || raw.tags?.includes("piper"),
  });
  return repo;
}

function sortRepos(repos, sort) {
  const time = (value) => (value ? Date.parse(value) : 0);
  const keys = {
    trending: (r) => r._trending,
    likes: (r) => r.likes,
    downloads: (r) => r.downloads,
    popular: (r) => r.downloads,
    created: (r) => time(r.createdAt),
    recent: (r) => time(r.lastModified),
  };
  if (sort === "largest" || sort === "smallest") {
    const sign = sort === "largest" ? -1 : 1;
    return repos.sort((a, b) => {
      if (!a.parameters || !b.parameters) return Number(!a.parameters) - Number(!b.parameters);
      return sign * (a.parameters - b.parameters) || b.downloads - a.downloads;
    });
  }
  const key = keys[sort];
  return repos.sort((a, b) => key(b) - key(a) || b.downloads - a.downloads);
}

// Git's object id for a blob: what the Hub reports for files stored outside LFS.
function gitBlobSha1(buffer) {
  return crypto.createHash("sha1").update(`blob ${buffer.length}\0`).update(buffer).digest("hex");
}

// Every "License:" line of a Piper MODEL_CARD must name a license that allows use.
function modelCardLicenseIsSafe(text) {
  const lines = [...String(text).matchAll(/^\s*[*-]?\s*License:\s*(.+?)\s*$/gim)].map((m) => m[1]);
  if (!lines.length) return false;
  const unsafe = /\b(nc|nd|non[- ]?commercial|no[- ]?deriv|research|unknown|proprietary|see)\b/i;
  const safe =
    /\b(cc0|cc[- ]?by(?:[- ]sa)?(?:[- ]?\d(?:\.\d)?)?|public[- ]domain|unlicense|mit|apache|bsd|creative commons attribution)\b|creativecommons\.org\/(?:licenses\/by(?:-sa)?\/|publicdomain\/zero\/)/i;
  return lines.every((line) => !unsafe.test(line) && safe.test(line));
}

function translationInstallName(filePath) {
  const leaf = filePath.split("/").pop();
  const label = leaf
    .replace(/\.gguf$/i, "")
    .replace(/[^a-z0-9_.-]/gi, "_")
    .replace(/^[._-]+/, "")
    .slice(0, 80);
  return `${label || "model"}.gguf`;
}

// Hub path of a curated voice's model, decoded from its pinned URL.
function curatedVoiceByPath(filePath) {
  return CURATED_VOICES.find((voice) => {
    const match = /\/resolve\/[^/]+\/(.+)$/.exec(new URL(voice.onnx.url).pathname);
    return match && decodeURIComponent(match[1]) === filePath;
  });
}

function validVoicePath(filePath) {
  return (
    typeof filePath === "string" &&
    filePath.length <= 300 &&
    filePath.endsWith(".onnx") &&
    filePath.split("/").every((s) => s && s !== "." && s !== ".." && !/[\\\0]/.test(s))
  );
}

function createHuggingFaceAccessibility({
  userData,
  fetchJson,
  downloadFile,
  assertAllowed = require("./networkPolicy.cjs").assertAllowed,
  fetchTimeoutMs = FETCH_TIMEOUT_MS,
  downloadTimeoutMs = DOWNLOAD_TIMEOUT_MS,
} = {}) {
  if (!userData || !path.isAbsolute(userData)) throw new Error("userData must be an absolute path");
  if (typeof fetchJson !== "function" || typeof downloadFile !== "function")
    throw new Error("fetchJson and downloadFile are required");
  const translationDir = path.join(userData, "accessibility", "translation");
  const voicesDir = path.join(userData, "accessibility", "voices");
  const inFlight = new Set();

  // Bounded: every Hub request is policy-checked and given up after fetchTimeoutMs.
  async function getJson(url) {
    assertAllowed(url);
    const controller = new AbortController();
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        // Settle as a timeout before the abort makes fetchJson reject on its own.
        reject(coded("TIMEOUT", "Hugging Face took too long to answer"));
        controller.abort();
      }, fetchTimeoutMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([fetchJson(url, { signal: controller.signal }), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchTo(url, dest, { size, sha256 }) {
    assertAllowed(url);
    await downloadFile(url, dest, {
      timeout: downloadTimeoutMs,
      expectedSize: size || 0,
      ...(sha256 ? { expectedSha256: sha256 } : {}),
    });
    const stat = await fsp.stat(dest);
    if (size && stat.size !== size)
      throw coded("CHECKSUM_MISMATCH", "The downloaded file has an unexpected size");
  }

  async function fetchGitBlob(url, dest, { size, oid, max }) {
    if (!SHA1.test(oid || "") || !Number.isInteger(size) || size <= 0 || size > max)
      throw coded("UNVERIFIABLE", "This file cannot be verified");
    await fetchTo(url, dest, { size });
    const bytes = await fsp.readFile(dest);
    if (gitBlobSha1(bytes) !== oid)
      throw coded("CHECKSUM_MISMATCH", "The downloaded file failed verification");
    return bytes;
  }

  // ---- search ----

  async function repoSummary(kind, repoId) {
    return summarize(kind, await getJson(infoUrl(repoId, null, { expand: SEARCH_EXPAND })));
  }

  async function search(kind, query, sort = "trending", parameters = "any") {
    try {
      if (!KINDS.has(kind)) return { success: false, code: "INVALID_KIND", error: "Invalid kind" };
      const sortKey = sort ?? "trending";
      if (!Object.hasOwn(SORTS, sortKey) || (kind === "voice" && /est$/.test(sortKey)))
        return { success: false, code: "INVALID_SORT", error: "Invalid sort" };
      const bucket = kind === "translation" ? (parameters ?? "any") : "any";
      if (!Object.hasOwn(PARAMETER_BUCKETS, bucket))
        return { success: false, code: "INVALID_PARAMETERS", error: "Invalid parameter range" };
      const text = hub.normalizeQuery(query);
      const reference = parseRepoReference(text);

      let repos = [];
      if (reference) {
        repos = [await repoSummary(kind, reference)];
      } else {
        const presets =
          kind === "voice"
            ? [PIPER_REPO]
            : TRANSLATION_PRESETS.filter(
                (id) => !text || id.toLowerCase().includes(text.toLowerCase())
              );
        const lookups = presets.map((id) => repoSummary(kind, id).catch(() => null));
        // Live category results, blank query included, so the list can be explored on open.
        let found = [];
        {
          const params = new URLSearchParams({
            sort: SORTS[sortKey],
            direction: "-1",
            limit: String(SEARCH_LIMIT),
          });
          if (text || kind === "voice") params.set("search", text || "piper");
          for (const tag of kind === "voice" ? ["text-to-speech", "onnx"] : ["gguf", "translation"])
            params.append("filter", tag);
          for (const field of SEARCH_EXPAND) params.append("expand[]", field);
          const live = getJson(`${HUB_ORIGIN}/api/models?${params}`).then((raw) => {
            if (!Array.isArray(raw))
              throw coded("INVALID_RESPONSE", "Unexpected answer from Hugging Face");
            return raw.slice(0, SEARCH_LIMIT).map((item) => summarize(kind, item));
          });
          // A blank query still answers with the presets if the live listing fails.
          found = text ? await live : await live.catch(() => []);
        }
        const fromPresets = await Promise.all(lookups);
        if (!text && fromPresets.every((r) => !r) && !found.some(Boolean))
          throw coded("HUB_UNAVAILABLE", "Hugging Face could not be reached");
        repos = [...fromPresets, ...found];
      }
      const seen = new Set();
      const filter = PARAMETER_BUCKETS[bucket];
      repos = repos.filter((repo) => {
        if (!repo || seen.has(repo.id) || !repo._compatible) return false;
        seen.add(repo.id);
        return bucket === "any" || (repo.parameters != null && filter(repo.parameters));
      });
      return {
        success: true,
        repos: sortRepos(repos, sortKey).slice(0, MAX_RESULTS),
        ...(kind === "translation" &&
        (bucket !== "any" || sortKey === "largest" || sortKey === "smallest")
          ? { exhaustive: false }
          : {}),
      };
    } catch (error) {
      return failure(error);
    }
  }

  // ---- list ----

  async function repoInfo(repoId, revision) {
    if (revision != null && !isRevisionRef(revision))
      throw coded("INVALID_REVISION", "Invalid revision");
    const raw = await getJson(infoUrl(repoId, revision, { blobs: true }));
    if (!raw || typeof raw !== "object" || raw.id !== repoId || !REVISION.test(raw.sha || ""))
      throw coded("INVALID_RESPONSE", "Unexpected answer from Hugging Face");
    if (raw.private === true || (raw.gated && raw.gated !== false) || raw.disabled === true)
      throw coded("REPO_UNAVAILABLE", "This repository needs a Hugging Face account");
    if (revision && REVISION.test(revision) && raw.sha !== revision)
      throw coded("INVALID_RESPONSE", "Unexpected answer from Hugging Face");
    return raw;
  }

  function translationFiles(raw) {
    const trusted = isTrusted("translation", raw.id);
    const license = licenseOf(raw);
    const architecture = architectureOf(raw);
    const files = [];
    for (const sibling of Array.isArray(raw.siblings) ? raw.siblings : []) {
      const filePath = sibling?.rfilename;
      if (!hub.isValidFilePath(filePath) || !filePath.toLowerCase().endsWith(".gguf")) continue;
      const leaf = filePath.split("/").pop().toLowerCase();
      const sha256 = SHA256.test(sibling.lfs?.sha256 || "") ? sibling.lfs.sha256 : null;
      const sizeBytes = Number.isFinite(sibling.lfs?.size)
        ? sibling.lfs.size
        : Number.isFinite(sibling.size)
          ? sibling.size
          : null;
      let reason = null;
      if (SPLIT_GGUF.test(leaf)) reason = "split";
      else if (/mmproj|projector/.test(leaf)) reason = "projector";
      else if (/imatrix|draft|lora/.test(leaf)) reason = "auxiliary";
      else if (!TRANSLATION_ARCHITECTURES.has(architecture)) reason = "architecture";
      else if (!sha256 || !sizeBytes) reason = "unverifiable";
      else if (sizeBytes < MIN_GGUF_BYTES || sizeBytes > MAX_GGUF_BYTES) reason = "size";
      else if (!license || !SAFE_LICENSES.has(license)) reason = "license";
      else if (!trusted) reason = "untrusted";
      const slot = translationInstallName(filePath);
      const file = {
        path: filePath,
        downloadable: reason === null,
        installed: fs.existsSync(path.join(translationDir, slot)),
        slot,
        language: "multi",
      };
      if (reason) file.reason = reason;
      if (sizeBytes) file.sizeBytes = sizeBytes;
      Object.defineProperty(file, "_sha256", { value: sha256 });
      files.push(file);
      if (files.length >= MAX_FILES) break;
    }
    return files.sort(
      (a, b) =>
        Number(b.downloadable) - Number(a.downloadable) || (a.sizeBytes ?? 0) - (b.sizeBytes ?? 0)
    );
  }

  // Official voices.json: one entry per voice with its files and sizes.
  async function officialVoices(revision) {
    const raw = await getJson(resolveUrl(PIPER_REPO, revision, "voices.json"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      throw coded("INVALID_RESPONSE", "Unexpected answer from Hugging Face");
    const voices = [];
    for (const [key, voice] of Object.entries(raw).slice(0, MAX_VOICES)) {
      const files = voice?.files && typeof voice.files === "object" ? voice.files : {};
      const onnxPath = Object.keys(files).find((p) => p.endsWith(`/${key}.onnx`));
      if (!onnxPath || !validVoicePath(onnxPath)) continue;
      const configPath = `${onnxPath}.json`;
      const onnxSize = files[onnxPath]?.size_bytes;
      const configSize = files[configPath]?.size_bytes;
      if (!Number.isInteger(onnxSize) || !Number.isInteger(configSize)) continue;
      const curated = curatedVoiceByPath(onnxPath);
      voices.push({
        key,
        id: curated?.id || key,
        onnxPath,
        configPath,
        cardPath: Object.keys(files).find((p) => p.endsWith("/MODEL_CARD")) || null,
        onnxSize,
        configSize,
        language: typeof voice.language?.code === "string" ? voice.language.code : null,
        curated,
      });
    }
    return voices;
  }

  function voiceInstalled(id) {
    return (
      SAFE_ID.test(id) &&
      fs.existsSync(path.join(voicesDir, id, `${id}.onnx`)) &&
      fs.existsSync(path.join(voicesDir, id, `${id}.onnx.json`))
    );
  }

  function voiceFile(voice, trusted) {
    let reason = null;
    if (!SAFE_ID.test(voice.id)) reason = "name";
    else if (voice.onnxSize < MIN_VOICE_BYTES || voice.onnxSize > MAX_VOICE_BYTES) reason = "size";
    else if (voice.configSize > MAX_CONFIG_BYTES) reason = "size";
    else if (!trusted) reason = "untrusted";
    else if (!voice.curated && !voice.cardPath) reason = "license";
    const file = {
      path: voice.onnxPath,
      downloadable: reason === null,
      installed: voiceInstalled(voice.id),
      slot: voice.id,
      sizeBytes: voice.onnxSize + voice.configSize,
    };
    if (reason) file.reason = reason;
    if (voice.language) file.language = voice.language;
    return file;
  }

  // A third-party repo: show its .onnx/.onnx.json pairs, never installable here.
  function otherVoiceFiles(raw) {
    const siblings = Array.isArray(raw.siblings) ? raw.siblings : [];
    const sizes = new Map(
      siblings
        .filter((s) => typeof s?.rfilename === "string")
        .map((s) => [s.rfilename, s.lfs?.size ?? s.size])
    );
    const files = [];
    for (const [filePath, size] of sizes) {
      if (!validVoicePath(filePath) || !sizes.has(`${filePath}.json`)) continue;
      const file = {
        path: filePath,
        downloadable: false,
        installed: false,
        reason: "untrusted",
      };
      const total = (size || 0) + (sizes.get(`${filePath}.json`) || 0);
      if (total) file.sizeBytes = total;
      files.push(file);
      if (files.length >= MAX_FILES) break;
    }
    return files;
  }

  async function list(kind, repo, revision) {
    try {
      if (!KINDS.has(kind)) return { success: false, code: "INVALID_KIND", error: "Invalid kind" };
      const repoId = parseRepoReference(repo);
      if (!repoId)
        return { success: false, code: "INVALID_REPO", error: "Invalid Hugging Face repository" };
      const raw = await repoInfo(repoId, revision ?? null);
      let files;
      if (kind === "translation") files = translationFiles(raw);
      else if (repoId === PIPER_REPO)
        files = (await officialVoices(raw.sha)).map((voice) => voiceFile(voice, true));
      else files = otherVoiceFiles(raw);
      return {
        success: true,
        repo: raw.id,
        url: `${HUB_ORIGIN}/${raw.id}`,
        revision: raw.sha,
        files,
      };
    } catch (error) {
      return failure(error);
    }
  }

  // ---- download ----

  async function claim(key, dest) {
    if (inFlight.has(key))
      throw coded("DOWNLOAD_IN_PROGRESS", "This model is already being downloaded");
    if (fs.existsSync(dest)) throw coded("ALREADY_INSTALLED", "This model is already installed");
    inFlight.add(key);
  }

  async function downloadTranslation(repoId, filePath, revision) {
    if (!hub.isValidFilePath(filePath)) throw coded("INVALID_FILE", "Invalid Hugging Face file");
    if (!isTrusted("translation", repoId))
      throw coded(
        "UNTRUSTED_PUBLISHER",
        "Downloads are limited to trusted Hugging Face publishers"
      );
    const raw = await repoInfo(repoId, revision);
    const file = translationFiles(raw).find((entry) => entry.path === filePath);
    if (!file || !file.downloadable || !file._sha256)
      throw coded(
        "UNSUPPORTED_TRANSLATION_MODEL",
        "This file cannot be installed as a translation model",
        { reason: file?.reason || "format" }
      );
    const dest = path.join(translationDir, file.slot);
    const key = `translation:${file.slot}`;
    await claim(key, dest);
    const temp = path.join(translationDir, `.hub-${crypto.randomBytes(6).toString("hex")}.part`);
    try {
      await fsp.mkdir(translationDir, { recursive: true, mode: 0o700 });
      await fetchTo(resolveUrl(raw.id, raw.sha, file.path), temp, {
        size: file.sizeBytes,
        sha256: file._sha256,
      });
      const handle = await fsp.open(temp, "r");
      try {
        const header = Buffer.alloc(4);
        await handle.read(header, 0, 4, 0);
        if (header.toString("latin1") !== "GGUF")
          throw coded("INVALID_MODEL", "This file is not a GGUF model");
      } finally {
        await handle.close();
      }
      await fsp.chmod(temp, 0o600);
      try {
        await fsp.link(temp, dest); // never replaces a file that appeared meanwhile
      } catch (error) {
        if (error.code === "EEXIST")
          throw coded("ALREADY_INSTALLED", "This model is already installed");
        throw error;
      }
      return { success: true, model: file.slot, fileName: file.slot };
    } finally {
      inFlight.delete(key);
      await fsp.rm(temp, { force: true }).catch(() => {});
      await fsp.rm(`${temp}.tmp`, { force: true }).catch(() => {});
    }
  }

  async function downloadVoice(repoId, filePath, revision) {
    if (repoId !== PIPER_REPO)
      throw coded(
        "UNTRUSTED_PUBLISHER",
        "Voices are installed only from the official Piper voices"
      );
    if (!validVoicePath(filePath)) throw coded("INVALID_FILE", "Invalid Hugging Face file");
    const raw = await repoInfo(repoId, revision);
    const voice = (await officialVoices(raw.sha)).find((v) => v.onnxPath === filePath);
    const listed = voice && voiceFile(voice, true);
    if (!listed?.downloadable)
      throw coded("UNSUPPORTED_VOICE", "This file cannot be installed as a voice", {
        reason: listed?.reason || "format",
      });
    const id = voice.id;
    const dest = path.join(voicesDir, id);
    const key = `voice:${id}`;
    await claim(key, dest);
    const staging = path.join(voicesDir, `.${id}.${crypto.randomBytes(6).toString("hex")}.part`);
    const onnxDest = path.join(staging, `${id}.onnx`);
    const configDest = path.join(staging, `${id}.onnx.json`);
    const useCurated = voice.curated && !revision;
    try {
      await fsp.mkdir(staging, { recursive: true, mode: 0o700 });
      if (useCurated) {
        // Shipped pins: exact URL, size and SHA-256 for both files.
        await fetchTo(voice.curated.config.url, configDest, voice.curated.config);
        await fetchTo(voice.curated.onnx.url, onnxDest, voice.curated.onnx);
      } else {
        const dir = filePath.split("/").slice(0, -1).join("/");
        const tree = await getJson(
          `${HUB_ORIGIN}/api/models/${repoPath(PIPER_REPO)}/tree/${raw.sha}/${encodeFilePath(dir)}`
        );
        const entry = (p) => (Array.isArray(tree) ? tree : []).find((t) => t?.path === p);
        const onnx = entry(voice.onnxPath);
        const config = entry(voice.configPath);
        const card = voice.cardPath && entry(voice.cardPath);
        if (!onnx || !config || !card) throw coded("UNVERIFIABLE", "This voice cannot be verified");
        if (
          !SHA256.test(onnx.lfs?.oid || "") ||
          onnx.lfs.size !== voice.onnxSize ||
          config.size !== voice.configSize
        )
          throw coded("UNVERIFIABLE", "This voice cannot be verified");
        const cardBytes = await fetchGitBlob(
          resolveUrl(PIPER_REPO, raw.sha, voice.cardPath),
          path.join(staging, "MODEL_CARD"),
          { size: card.size, oid: card.oid, max: MAX_CARD_BYTES }
        );
        if (!modelCardLicenseIsSafe(cardBytes.toString("utf8")))
          throw coded("LICENSE_UNSUPPORTED", "This voice's license does not allow use here");
        await fetchGitBlob(resolveUrl(PIPER_REPO, raw.sha, voice.configPath), configDest, {
          size: config.size,
          oid: config.oid,
          max: MAX_CONFIG_BYTES,
        });
        await fetchTo(resolveUrl(PIPER_REPO, raw.sha, voice.onnxPath), onnxDest, {
          size: onnx.lfs.size,
          sha256: onnx.lfs.oid,
        });
      }
      try {
        validateVoiceConfig(await fsp.readFile(configDest, "utf8"));
      } catch (error) {
        throw coded("INVALID_VOICE", error.message);
      }
      const head = Buffer.alloc(1);
      const handle = await fsp.open(onnxDest, "r");
      try {
        await handle.read(head, 0, 1, 0);
      } finally {
        await handle.close();
      }
      if (head[0] !== 0x08) throw coded("INVALID_VOICE", "This file is not an ONNX model");
      if (!useCurated) {
        // CC-BY voices need credit: keep the verified card and where it came from.
        const source = `${HUB_ORIGIN}/${repoPath(PIPER_REPO)}/blob/${raw.sha}/${encodeFilePath(voice.cardPath)}`;
        await fsp.writeFile(
          path.join(staging, "source.json"),
          `${JSON.stringify({ url: source })}\n`,
          {
            mode: 0o600,
            flag: "wx",
          }
        );
        await fsp.chmod(path.join(staging, "MODEL_CARD"), 0o600);
      }
      for (const file of [onnxDest, configDest]) await fsp.chmod(file, 0o600);
      if (fs.existsSync(dest)) throw coded("ALREADY_INSTALLED", "This voice is already installed");
      await fsp.rename(staging, dest);
      return { success: true, model: id, fileName: `${id}.onnx` };
    } finally {
      inFlight.delete(key);
      await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function download(kind, request) {
    try {
      if (!KINDS.has(kind)) return { success: false, code: "INVALID_KIND", error: "Invalid kind" };
      const repoId = parseRepoReference(request?.repo);
      if (!repoId || typeof request?.path !== "string")
        return { success: false, code: "INVALID_FILE", error: "Invalid Hugging Face file" };
      const revision = request.revision ?? null;
      if (revision !== null && !isRevisionRef(revision))
        return { success: false, code: "INVALID_REVISION", error: "Invalid revision" };
      return kind === "translation"
        ? await downloadTranslation(repoId, request.path, revision)
        : await downloadVoice(repoId, request.path, revision);
    } catch (error) {
      const result = failure(error);
      if (error?.reason) result.reason = error.reason;
      return result;
    }
  }

  return { search, list, download };
}

module.exports = {
  createHuggingFaceAccessibility,
  PIPER_REPO,
  TRANSLATION_PRESETS,
  SAFE_LICENSES,
  parseRepoReference,
  modelCardLicenseIsSafe,
  gitBlobSha1,
  translationInstallName,
};
