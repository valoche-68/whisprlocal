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
//   browseVoices({ query?, revision?, path? }) -> list's envelope for the official Piper
//     voices, verified installable or installed only, plus `exhaustive: false` when cut short
//   download(kind, { repo, path, revision? }) -> { success, model?, fileName?, error?, code? }
const fs = require("node:fs");
const { fileIdentity } = require("./translationFile.cjs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const hub = require("../helpers/huggingFaceWhisperHub");
const { TRUSTED_HF_PUBLISHERS } = require("../helpers/registryDownloadTrust");
const {
  TEXT_ARCHITECTURES,
  ggufFileRefusal,
  stageImportedModel,
} = require("../helpers/localGgufModels");
const { CURATED_VOICES, validateVoiceConfig } = require("./accessibilityModels.cjs");

const HUB_ORIGIN = hub.HUB_ORIGIN;
const KINDS = new Set(["translation", "language", "voice"]);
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
// Voice browsing: each check is one tree read and one MODEL_CARD download.
const MAX_VOICE_CHECKS = 12;
const VOICE_CHECK_CONCURRENCY = 3;
const MAX_VOICE_CHECK_CACHE = 1000;
// Browsing translation and language models: results per page, Hub pages read and repos
// listed per call, and listings run at once.
const BROWSE_PAGE_SIZE = 12;
const BROWSE_MAX_PAGES = 4;
const BROWSE_MAX_CHECKS = 18;
const BROWSE_CONCURRENCY = 6;
const REVISION = /^[a-f0-9]{40}$/;
// What a caller may ask for: a commit, "main" or a simple tag/branch. Always resolved to
// the commit the Hub reports, which every download URL is then pinned to.
const REVISION_REF = /^(?:[a-f0-9]{40}|[A-Za-z0-9](?:[A-Za-z0-9._-]{0,62}[A-Za-z0-9])?)$/;
const isRevisionRef = (value) =>
  typeof value === "string" && REVISION_REF.test(value) && !value.includes("..");
const SHA256 = /^[a-f0-9]{64}$/;
const SHA1 = /^[a-f0-9]{40}$/;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/;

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
  if (kind !== "voice" && parameters) repo.parameters = parameters;
  const createdAt = isoDate(raw.createdAt);
  const lastModified = isoDate(raw.lastModified);
  if (createdAt) repo.createdAt = createdAt;
  if (lastModified) repo.lastModified = lastModified;
  Object.defineProperty(repo, "_trending", {
    value: Number.isFinite(raw.trendingScore) ? raw.trendingScore : 0,
  });
  Object.defineProperty(repo, "_compatible", {
    value:
      kind !== "voice"
        ? TEXT_ARCHITECTURES.has(architectureOf(raw))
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
  // Optional: (url, { signal }) -> { data, link } where link is the Link header, so
  // browsing can follow the Hub's own next-page cursor. Without it, one page is shown.
  fetchJsonPage,
  downloadFile,
  languageModelsDir,
  checkDiskSpace = async () => ({ ok: true }),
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

  const readPage =
    typeof fetchJsonPage === "function"
      ? fetchJsonPage
      : async (url, options) => ({ data: await fetchJson(url, options), link: null });

  // Bounded: every Hub request is policy-checked and given up after fetchTimeoutMs.
  async function getJson(url) {
    return bounded(url, fetchJson);
  }

  async function getPage(url) {
    return bounded(url, readPage);
  }

  async function bounded(url, fetcher) {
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
      return await Promise.race([fetcher(url, { signal: controller.signal }), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchTo(url, dest, { size, sha256, signal, onProgress }) {
    assertAllowed(url);
    await downloadFile(url, dest, {
      timeout: downloadTimeoutMs,
      expectedSize: size || 0,
      ...(signal ? { signal } : {}),
      ...(onProgress ? { onProgress } : {}),
      ...(sha256 ? { expectedSha256: sha256 } : {}),
    });
    const stat = await fsp.stat(dest);
    if (size && stat.size !== size)
      throw coded("CHECKSUM_MISMATCH", "The downloaded file has an unexpected size");
  }

  async function fetchGitBlob(url, dest, { size, oid, max, signal }) {
    if (!SHA1.test(oid || "") || !Number.isInteger(size) || size <= 0 || size > max)
      throw coded("UNVERIFIABLE", "This file cannot be verified");
    await fetchTo(url, dest, { size, signal });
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
      const bucket = kind !== "voice" ? (parameters ?? "any") : "any";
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
          const live = getJson(liveSearchUrl(kind, text, sortKey)).then((raw) => {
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
        ...(kind !== "voice" &&
        (bucket !== "any" || sortKey === "largest" || sortKey === "smallest")
          ? { exhaustive: false }
          : {}),
      };
    } catch (error) {
      return failure(error);
    }
  }

  function liveSearchUrl(kind, text, sortKey) {
    const params = new URLSearchParams({
      sort: SORTS[sortKey],
      direction: "-1",
      limit: String(SEARCH_LIMIT),
    });
    if (text || kind === "voice") params.set("search", text || "piper");
    for (const tag of kind === "voice"
      ? ["text-to-speech", "onnx"]
      : ["gguf", kind === "language" ? "text-generation" : "translation"])
      params.append("filter", tag);
    for (const field of SEARCH_EXPAND) params.append("expand[]", field);
    return `${HUB_ORIGIN}/api/models?${params}`;
  }

  // ---- browse (compatible only, paged) ----

  const NOT_COMPATIBLE_LISTING = new Set(["REPO_UNAVAILABLE", "INVALID_RESPONSE", "INVALID_REPO"]);

  // Translation and language models a user can install here, page by page in the Hub's own
  // order for `sort`: trusted publishers, a llama.cpp chat architecture, in the size range,
  // with at least one verified downloadable GGUF (each repo listed at its pinned commit).
  // Presets lead only the default trending view, marked `recommended`.
  //   browse(kind, query, sort, parameters, cursor?) ->
  //     { success, repos: [{ ...summary, listing }], nextCursor?, exhaustive?, sortedWithinPage? }
  // The Hub cannot sort by size: "largest"/"smallest" read it by downloads and order each
  // page by size (`sortedWithinPage: true`).
  async function browse(kind, query, sort = "trending", parameters = "any", cursor) {
    try {
      if (kind !== "translation" && kind !== "language")
        return { success: false, code: "INVALID_KIND", error: "Invalid kind" };
      const sortKey = sort ?? "trending";
      if (!Object.hasOwn(SORTS, sortKey))
        return { success: false, code: "INVALID_SORT", error: "Invalid sort" };
      const bucket = parameters ?? "any";
      if (!Object.hasOwn(PARAMETER_BUCKETS, bucket))
        return { success: false, code: "INVALID_PARAMETERS", error: "Invalid parameter range" };
      const text = hub.normalizeQuery(query);
      const context = { k: kind, q: text, s: sortKey, p: bucket };
      const start =
        cursor == null ? { c: null, o: 0 } : hub.cursorPosition(hub.decodeCursor(cursor, context));
      const inRange = (repo) =>
        bucket === "any" || (repo.parameters != null && PARAMETER_BUCKETS[bucket](repo.parameters));
      const eligible = (repo) => Boolean(repo && repo._compatible && repo.trusted && inRange(repo));
      const presets = sortKey === "trending" && !text ? TRANSLATION_PRESETS : [];
      const verify = async (candidate) => {
        let repo = candidate;
        if (typeof candidate === "string") {
          try {
            repo = await repoSummary(kind, candidate);
          } catch (error) {
            if ([401, 403, 404].includes(error?.statusCode)) return null;
            throw error;
          }
          if (repo) Object.defineProperty(repo, "_recommended", { value: true });
        }
        if (!eligible(repo)) return null;
        const listing = await list(kind, repo.id);
        if (!listing.success) {
          if (NOT_COMPATIBLE_LISTING.has(listing.code)) return null;
          throw coded(listing.code, listing.error);
        }
        const files = listing.files.filter((file) => file.downloadable);
        if (!files.length) return null;
        return {
          ...repo,
          ...(repo._recommended ? { recommended: true } : {}),
          listing: { ...listing, files },
        };
      };
      const baseUrl = liveSearchUrl(kind, text, sortKey);
      const page = await hub.collectHubPage({
        start,
        lead: cursor == null ? presets : [],
        fetchPage: (hubCursor) => hub.readHubPage(getPage, baseUrl, hubCursor),
        accept: (item) => {
          const repo = summarize(kind, item);
          return eligible(repo) && !presets.includes(repo.id) ? repo : null;
        },
        verify,
        pageSize: BROWSE_PAGE_SIZE,
        maxPages: BROWSE_MAX_PAGES,
        maxVerifications: BROWSE_MAX_CHECKS,
        concurrency: BROWSE_CONCURRENCY,
      });
      const bySize = sortKey === "largest" || sortKey === "smallest";
      const lead = page.results.filter((repo) => repo.recommended);
      const rest = page.results.filter((repo) => !repo.recommended);
      return {
        success: true,
        repos: bySize ? [...sortRepos(lead, sortKey), ...sortRepos(rest, sortKey)] : page.results,
        ...(page.next ? { nextCursor: hub.encodeCursor({ x: context, ...page.next }) } : {}),
        ...(page.exhaustive ? {} : { exhaustive: false }),
        ...(bySize ? { sortedWithinPage: true } : {}),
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

  // Older translation downloads and manual imports share an unqualified filename.
  // Keep their saved IDs intact, but only offer removal for the matching Hub bytes.
  const legacyDigests = new Map();
  async function verifiedLegacyIdentity(name, size, sha256) {
    const file = path.join(translationDir, name);
    try {
      const stat = await fsp.lstat(file, { bigint: true });
      if (!stat.isFile() || stat.size !== BigInt(size)) return false;
      const identity = fileIdentity(stat);
      let cached = legacyDigests.get(name);
      if (cached?.identity !== identity) {
        const digest = (async () => {
          const hash = crypto.createHash("sha256");
          for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
          if (fileIdentity(await fsp.lstat(file, { bigint: true })) !== identity) return null;
          return hash.digest("hex");
        })();
        cached = { identity, digest };
        legacyDigests.set(name, cached);
        digest.catch(() => {
          if (legacyDigests.get(name) === cached) legacyDigests.delete(name);
        });
      }
      return (await cached.digest) === sha256 && identity;
    } catch {
      return false;
    }
  }

  async function ggufFiles(kind, raw, requestedPath) {
    const trusted = isTrusted(kind, raw.id);
    const license = licenseOf(raw);
    const architecture = architectureOf(raw);
    const directory =
      kind === "language"
        ? languageModelsDir && path.join(languageModelsDir, "imported")
        : translationDir;
    const entries = directory
      ? await fsp.readdir(directory, { withFileTypes: true }).catch(() => [])
      : [];
    const installed = new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name));
    const files = [];
    for (const sibling of Array.isArray(raw.siblings) ? raw.siblings : []) {
      const filePath = sibling?.rfilename;
      if (requestedPath && filePath !== requestedPath) continue;
      if (!hub.isValidFilePath(filePath) || !filePath.toLowerCase().endsWith(".gguf")) continue;
      const leaf = filePath.split("/").pop().toLowerCase();
      const sha256 = SHA256.test(sibling.lfs?.sha256 || "") ? sibling.lfs.sha256 : null;
      const sizeBytes = Number.isFinite(sibling.lfs?.size)
        ? sibling.lfs.size
        : Number.isFinite(sibling.size)
          ? sibling.size
          : null;
      const reason =
        ggufFileRefusal(leaf) ||
        (!TEXT_ARCHITECTURES.has(architecture) ? "architecture" : null) ||
        (!sha256 || !sizeBytes ? "unverifiable" : null) ||
        (sizeBytes < MIN_GGUF_BYTES || sizeBytes > MAX_GGUF_BYTES ? "size" : null) ||
        (!SAFE_LICENSES.has(license) ? "license" : null) ||
        (!trusted ? "untrusted" : null);
      const name = translationInstallName(filePath);
      const downloadSlot = sha256 ? name.replace(/\.gguf$/, `-${sha256.slice(0, 12)}.gguf`) : name;
      const legacy =
        kind === "translation" &&
        !reason &&
        !installed.has(downloadSlot) &&
        installed.has(name) &&
        (await verifiedLegacyIdentity(name, sizeBytes, sha256));
      const file = {
        path: filePath,
        downloadable: reason === null,
        installed: !reason && (Boolean(legacy) || installed.has(downloadSlot)),
        slot: legacy ? name : downloadSlot,
        ...(legacy ? { downloadSlot, legacyIdentity: legacy } : {}),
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
        // Lower-case words a browse query can match: key, locale, language and country names.
        terms: [
          key,
          voice.language?.code,
          voice.language?.family,
          voice.language?.name_native,
          voice.language?.name_english,
          voice.language?.country_english,
          voice.name,
          curated?.name,
        ]
          .filter((v) => typeof v === "string" && v.length <= 100)
          .map((v) => v.toLowerCase().replace(/-/g, "_")),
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
      if (kind !== "voice") files = await ggufFiles(kind, raw);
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

  // ---- voice browsing ----

  // Verdicts per pinned commit and voice: { ok } or { reason }. Network failures are not
  // kept, so a later browse checks the voice again.
  const voiceChecks = new Map();

  const VERIFY_REASONS = {
    LICENSE_UNSUPPORTED: "license",
    UNVERIFIABLE: "unverifiable",
    CHECKSUM_MISMATCH: "checksum",
  };

  function checkVoice(revision, voice, scratch) {
    const cacheKey = `${revision}\0${voice.key}`;
    if (voiceChecks.has(cacheKey)) return voiceChecks.get(cacheKey);
    const pending = (async () => {
      const cardDest = path.join(scratch(), `${crypto.randomBytes(6).toString("hex")}.card`);
      try {
        await verifyOfficialVoice(revision, voice, cardDest, AbortSignal.timeout(fetchTimeoutMs));
        return { ok: true };
      } catch (error) {
        const reason = VERIFY_REASONS[error?.code];
        if (!reason) throw error;
        return { reason };
      } finally {
        await fsp.rm(cardDest, { force: true }).catch(() => {});
      }
    })();
    voiceChecks.set(cacheKey, pending);
    if (voiceChecks.size > MAX_VOICE_CHECK_CACHE)
      voiceChecks.delete(voiceChecks.keys().next().value);
    pending.catch(() => voiceChecks.delete(cacheKey));
    return pending;
  }

  // Runs fn over items, at most `limit` at a time; settles like Promise.allSettled.
  async function settleBounded(items, limit, fn) {
    const results = new Array(items.length);
    let next = 0;
    const worker = async () => {
      while (next < items.length) {
        const i = next++;
        try {
          results[i] = { status: "fulfilled", value: await fn(items[i]) };
        } catch (reason) {
          results[i] = { status: "rejected", reason };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return results;
  }

  function voiceMatches(voice, words) {
    return words.every((word) => voice.terms.some((term) => term.includes(word)));
  }

  // Official Piper voices only, at a pinned commit. Without `path`: every official voice
  // (blank query) or those whose key, locale or language name match every word of
  // `query`, curated first, then installed, then the rest by key. Only voices that are
  // installed or pass verification (checksums and MODEL_CARD license) are listed, page by
  // page: a page checks at most MAX_VOICE_CHECKS voices and answers `nextCursor` while
  // voices remain (a blank query's first page checks none: curated and installed only).
  // The cursor keeps the commit, so every page reads the same voices.json.
  // `exhaustive: false` when a check could not finish (that voice is skipped).
  // With `path`: that one voice, refused files carrying their reason.
  async function browseVoices({ query, revision, path: filePath, cursor } = {}) {
    let scratchDir = null;
    const scratch = () => {
      if (!scratchDir) {
        scratchDir = path.join(voicesDir, `.browse-${crypto.randomBytes(6).toString("hex")}`);
        fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
      }
      return scratchDir;
    };
    try {
      if (revision != null && !isRevisionRef(revision))
        return { success: false, code: "INVALID_REVISION", error: "Invalid revision" };
      if (filePath != null && !validVoicePath(filePath))
        return { success: false, code: "INVALID_FILE", error: "Invalid Hugging Face file" };
      const words = hub
        .normalizeQuery(query)
        .toLowerCase()
        .replace(/-/g, "_")
        .split(/\s+/)
        .filter(Boolean);
      // A cursor continues the same query at the commit its first page pinned.
      let start = 0;
      let pinned = null;
      if (cursor != null) {
        if (filePath != null) throw hub.cursorError();
        const payload = hub.decodeCursor(cursor, { k: "voice", q: words.join(" ") });
        const requested = payload.rr ?? null;
        if (
          !REVISION.test(payload.r || "") ||
          !Number.isInteger(payload.o) ||
          payload.o < 0 ||
          payload.o > MAX_VOICES ||
          (requested !== null && !isRevisionRef(requested)) ||
          (revision != null && revision !== requested)
        )
          throw hub.cursorError();
        revision = requested;
        pinned = payload.r;
        start = payload.o;
      }
      const raw = await repoInfo(PIPER_REPO, pinned ?? revision ?? null);
      const voices = await officialVoices(raw.sha);
      const envelope = (files, extra = {}) => ({
        success: true,
        repo: raw.id,
        url: `${HUB_ORIGIN}/${raw.id}`,
        revision: raw.sha,
        files,
        ...extra,
      });
      // Curated voices install from their shipped pins only when no revision is asked for,
      // as in downloadVoice; anything else is verified first.
      const preverified = (voice) => Boolean(voice.curated) && revision == null;

      if (filePath != null) {
        const voice = voices.find((v) => v.onnxPath === filePath);
        if (!voice)
          return envelope([
            { path: filePath, downloadable: false, installed: false, reason: "not_found" },
          ]);
        const file = voiceFile(voice, true);
        if (file.downloadable && !file.installed && !preverified(voice)) {
          const verdict = await checkVoice(raw.sha, voice, scratch);
          if (verdict.reason) Object.assign(file, { downloadable: false, reason: verdict.reason });
        }
        if (preverified(voice)) file.revision = null;
        return envelope([file]);
      }

      const rank = (v) => (v.curated ? 0 : voiceInstalled(v.id) ? 1 : 2);
      const curatedOrder = (v) => CURATED_VOICES.indexOf(v.curated);
      const candidates = voices
        .filter((v) => !words.length || voiceMatches(v, words))
        .map((voice) => ({ voice, file: voiceFile(voice, true) }))
        .filter(({ file }) => file.installed || file.downloadable)
        .sort(
          (a, b) =>
            rank(a.voice) - rank(b.voice) ||
            curatedOrder(a.voice) - curatedOrder(b.voice) ||
            a.voice.key.localeCompare(b.voice.key)
        );

      const shown = [];
      const toCheck = [];
      let exhaustive = true;
      // A blank first page opens at once: curated and installed voices, no checks.
      const free = (entry) => preverified(entry.voice) || entry.file.installed;
      const budget =
        cursor == null && !words.length && candidates.length && free(candidates[0])
          ? 0
          : MAX_VOICE_CHECKS;
      let next = start;
      for (; next < candidates.length; next++) {
        const entry = candidates[next];
        if (preverified(entry.voice)) {
          entry.file.revision = null;
          shown.push(entry);
        } else if (entry.file.installed) shown.push(entry);
        else if (toCheck.length < budget) toCheck.push(entry);
        else break;
      }
      const verdicts = await settleBounded(toCheck, VOICE_CHECK_CONCURRENCY, (entry) =>
        checkVoice(raw.sha, entry.voice, scratch)
      );
      verdicts.forEach((result, i) => {
        if (result.status === "rejected") exhaustive = false;
        else if (result.value.ok) shown.push(toCheck[i]);
      });
      // A query whose every check failed on the network says so instead of "no voices".
      if (toCheck.length && verdicts.every((r) => r.status === "rejected") && !shown.length)
        throw verdicts[0].reason;
      shown.sort((a, b) => candidates.indexOf(a) - candidates.indexOf(b));
      return envelope(
        shown.map(({ file }) => file),
        {
          ...(next < candidates.length
            ? {
                nextCursor: hub.encodeCursor({
                  x: { k: "voice", q: words.join(" ") },
                  r: raw.sha,
                  rr: revision ?? null,
                  o: next,
                }),
              }
            : {}),
          ...(exhaustive ? {} : { exhaustive: false }),
        }
      );
    } catch (error) {
      return failure(error);
    } finally {
      if (scratchDir) await fsp.rm(scratchDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  // ---- download ----

  async function claim(key, dest) {
    if (inFlight.has(key))
      throw coded("DOWNLOAD_IN_PROGRESS", "This model is already being downloaded");
    if (fs.existsSync(dest)) throw coded("ALREADY_INSTALLED", "This model is already installed");
    inFlight.add(key);
  }

  async function downloadGguf(kind, repoId, filePath, revision, onProgress) {
    if (!hub.isValidFilePath(filePath)) throw coded("INVALID_FILE", "Invalid Hugging Face file");
    if (!isTrusted(kind, repoId))
      throw coded(
        "UNTRUSTED_PUBLISHER",
        "Downloads are limited to trusted Hugging Face publishers"
      );
    const raw = await repoInfo(repoId, revision);
    const [file] = await ggufFiles(kind, raw, filePath);
    if (!file || !file.downloadable || !file._sha256)
      throw coded(
        kind === "language" ? "UNSUPPORTED_MODEL" : "UNSUPPORTED_TRANSLATION_MODEL",
        "This file cannot be installed as a text model",
        { reason: file?.reason || "format" }
      );
    if (kind === "language") {
      const key = "language:" + file.slot;
      const dest = path.join(languageModelsDir, "imported", file.slot);
      await claim(key, dest);
      try {
        return await stageImportedModel(languageModelsDir, file.slot, async (temp) => {
          const space = await checkDiskSpace(path.dirname(temp), file.sizeBytes);
          if (!space.ok) throw coded("INSUFFICIENT_DISK_SPACE", "Not enough space for this model");
          await fetchTo(resolveUrl(raw.id, raw.sha, file.path), temp, {
            size: file.sizeBytes,
            sha256: file._sha256,
            onProgress,
          });
        });
      } finally {
        inFlight.delete(key);
      }
    }
    // A verified legacy file could disappear between listing and claiming a slot.
    // A new installation always uses the digest-qualified name.
    if (file.installed) throw coded("ALREADY_INSTALLED", "This model is already installed");
    const dest = path.join(translationDir, file.slot);
    const key = `translation:${file.slot}`;
    await claim(key, dest);
    const temp = path.join(translationDir, `.hub-${crypto.randomBytes(6).toString("hex")}.part`);
    try {
      await fsp.mkdir(translationDir, { recursive: true, mode: 0o700 });
      await fetchTo(resolveUrl(raw.id, raw.sha, file.path), temp, {
        size: file.sizeBytes,
        sha256: file._sha256,
        onProgress,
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

  // Checks an official voice at a pinned commit against the Hub's checksums and its
  // MODEL_CARD license; the verified card is left at cardDest. Resolves to the tree
  // entries of the model and config, throws UNVERIFIABLE, CHECKSUM_MISMATCH or
  // LICENSE_UNSUPPORTED (or a network error).
  async function verifyOfficialVoice(revision, voice, cardDest, signal) {
    const dir = voice.onnxPath.split("/").slice(0, -1).join("/");
    const tree = await getJson(
      `${HUB_ORIGIN}/api/models/${repoPath(PIPER_REPO)}/tree/${revision}/${encodeFilePath(dir)}`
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
      resolveUrl(PIPER_REPO, revision, voice.cardPath),
      cardDest,
      {
        size: card.size,
        oid: card.oid,
        max: MAX_CARD_BYTES,
        signal,
      }
    );
    if (!modelCardLicenseIsSafe(cardBytes.toString("utf8")))
      throw coded("LICENSE_UNSUPPORTED", "This voice's license does not allow use here");
    return { onnx, config };
  }

  async function downloadVoice(repoId, filePath, revision, onProgress) {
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
        await fetchTo(voice.curated.onnx.url, onnxDest, { ...voice.curated.onnx, onProgress });
      } else {
        const { onnx, config } = await verifyOfficialVoice(
          raw.sha,
          voice,
          path.join(staging, "MODEL_CARD")
        );
        await fetchGitBlob(resolveUrl(PIPER_REPO, raw.sha, voice.configPath), configDest, {
          size: config.size,
          oid: config.oid,
          max: MAX_CONFIG_BYTES,
        });
        await fetchTo(resolveUrl(PIPER_REPO, raw.sha, voice.onnxPath), onnxDest, {
          size: onnx.lfs.size,
          sha256: onnx.lfs.oid,
          onProgress,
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

  async function download(kind, request, onProgress) {
    try {
      if (!KINDS.has(kind)) return { success: false, code: "INVALID_KIND", error: "Invalid kind" };
      const repoId = parseRepoReference(request?.repo);
      if (!repoId || typeof request?.path !== "string")
        return { success: false, code: "INVALID_FILE", error: "Invalid Hugging Face file" };
      const revision = request.revision ?? null;
      if (revision !== null && !isRevisionRef(revision))
        return { success: false, code: "INVALID_REVISION", error: "Invalid revision" };
      return kind !== "voice"
        ? await downloadGguf(kind, repoId, request.path, revision, onProgress)
        : await downloadVoice(repoId, request.path, revision, onProgress);
    } catch (error) {
      const result = failure(error);
      if (error?.reason) result.reason = error.reason;
      return result;
    }
  }

  return { search, browse, list, browseVoices, download };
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
