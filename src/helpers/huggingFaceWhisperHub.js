// Hugging Face discovery for local Whisper (whisper.cpp GGML) models. Public Hub API only:
// no account, no token, so gated or private repositories are never offered. Every URL is
// built here from validated parts on https://huggingface.co, which the shared network policy
// (src/local/networkPolicy.cjs) already allows along with the Hub's download CDNs.
//
// Only .bin files are listed as installable. GGUF files are counted but never installable
// here: whisper.cpp loads GGML only, and GGUF goes to llama-server (local LLM / translation).
// Downloads are limited to the registry's trusted Hugging Face publishers, the same list
// that guards catalog downloads (registryDownloadTrust.js); other repos can be opened on the
// Hub, downloaded by the user and brought in with Import.
const { TRUSTED_HF_PUBLISHERS } = require("./registryDownloadTrust");

const HUB_ORIGIN = "https://huggingface.co";
const DEFAULT_WHISPER_REPOS = Object.freeze(["ggerganov/whisper.cpp"]);
const MAX_SEARCH_RESULTS = 20;
const MAX_QUERY_LENGTH = 80;
const MAX_FILES = 200;
const HUB_SORT_FIELDS = Object.freeze({
  trending: "trendingScore",
  likes: "likes",
  popular: "downloads",
  created: "createdAt",
  recent: "lastModified",
});
const NAME_PART = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,94}[A-Za-z0-9])?$/;
const REVISION = /^[a-f0-9]{40}$/;
const SHA256 = /^[a-f0-9]{64}$/;

function hubError(code, message) {
  return Object.assign(new Error(message), { code });
}

function isValidRepoId(value) {
  if (typeof value !== "string" || value.length > 193) return false;
  const parts = value.split("/");
  return parts.length === 2 && parts.every((part) => NAME_PART.test(part) && !part.includes(".."));
}

function isTrustedPublisher(repoId) {
  return isValidRepoId(repoId) && TRUSTED_HF_PUBLISHERS.has(repoId.split("/")[0]);
}

// A repo file path: plain segments, no traversal, a .bin or .gguf leaf.
function isValidFilePath(value) {
  if (typeof value !== "string" || !value || value.length > 300) return false;
  const segments = value.split("/");
  return segments.every((segment) => NAME_PART.test(segment) && !segment.includes(".."));
}

function encodePath(filePath) {
  return filePath.split("/").map(encodeURIComponent).join("/");
}

function searchUrl(query) {
  const params = new URLSearchParams({
    search: query,
    pipeline_tag: "automatic-speech-recognition",
    limit: String(MAX_SEARCH_RESULTS),
    sort: "downloads",
    direction: "-1",
  });
  return `${HUB_ORIGIN}/api/models?${params}`;
}

function repoInfoUrl(repoId, revision) {
  if (!isValidRepoId(repoId)) throw hubError("INVALID_REPO", "Invalid Hugging Face repository");
  if (
    revision !== undefined &&
    (typeof revision !== "string" || !NAME_PART.test(revision) || revision.includes(".."))
  )
    throw hubError("INVALID_REVISION", "Invalid Hugging Face revision");
  const [owner, name] = repoId.split("/");
  const version = revision ? `/revision/${encodeURIComponent(revision)}` : "";
  return `${HUB_ORIGIN}/api/models/${encodeURIComponent(owner)}/${encodeURIComponent(name)}${version}?blobs=true`;
}

function resolveUrl(repoId, revision, filePath) {
  if (!isValidRepoId(repoId)) throw hubError("INVALID_REPO", "Invalid Hugging Face repository");
  if (!REVISION.test(revision || "")) throw hubError("INVALID_REVISION", "Invalid revision");
  if (!isValidFilePath(filePath)) throw hubError("INVALID_FILE", "Invalid file path");
  const [owner, name] = repoId.split("/");
  return `${HUB_ORIGIN}/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/resolve/${revision}/${encodePath(filePath)}`;
}

function repoPageUrl(repoId) {
  if (!isValidRepoId(repoId)) return null;
  return `${HUB_ORIGIN}/${repoId}`;
}

function normalizeQuery(query) {
  if (typeof query !== "string") return "";
  return query
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, MAX_QUERY_LENGTH);
}

function parseHubQuery(query) {
  const input = typeof query === "string" ? query.trim() : "";
  if (isValidRepoId(input)) return { repo: input };
  const looksLikeLink = /^(?:[\w+.-]+:\/\/|(?:www\.)?huggingface\.co\/)/i.test(input);
  if (!looksLikeLink) return { query: normalizeQuery(input) };
  try {
    if (input.length > 1024) throw new Error("URL too long");
    const url = new URL(/^https:\/\//i.test(input) ? input : `https://${input}`);
    if (url.origin !== HUB_ORIGIN || url.username || url.password)
      throw new Error("Invalid origin");
    const [owner, name, view, revision, ...file] = url.pathname
      .replace(/^\/|\/$/g, "")
      .split("/")
      .map(decodeURIComponent);
    const repo = `${owner}/${name ?? ""}`;
    if (!isValidRepoId(repo)) throw new Error("Invalid repository");
    if (!view) return { repo };
    if (
      !["tree", "blob", "resolve"].includes(view) ||
      !NAME_PART.test(revision ?? "") ||
      revision.includes("..")
    )
      throw new Error("Invalid revision");
    const filePath = file.join("/");
    if (
      (file.length && !file.every((part) => NAME_PART.test(part) && !part.includes(".."))) ||
      (view !== "tree" && !isValidFilePath(filePath))
    )
      throw new Error("Invalid file path");
    return { repo, revision, ...(view !== "tree" && { path: filePath }) };
  } catch {
    throw hubError("INVALID_LINK", "Enter a public Hugging Face model link or repository name.");
  }
}

function discoveryUrl(query, sort) {
  const params = new URLSearchParams({
    search: query || "ggml",
    pipeline_tag: "automatic-speech-recognition",
    limit: "48",
    sort: HUB_SORT_FIELDS[sort] ?? HUB_SORT_FIELDS.trending,
    direction: "-1",
  });
  for (const field of [
    "siblings",
    "gated",
    "private",
    "disabled",
    "downloads",
    "likes",
    "createdAt",
    "lastModified",
  ])
    params.append("expand[]", field);
  return `${HUB_ORIGIN}/api/models?${params}`;
}

function discoverWhisperRepos(raw, whisperModels) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  return raw
    .flatMap((item) => {
      const id = item?.id;
      const files = item?.siblings;
      if (
        !isValidRepoId(id) ||
        seen.has(id) ||
        item.gated ||
        item.private ||
        item.disabled ||
        !Array.isArray(files) ||
        !files.some(
          (file) =>
            isValidFilePath(file?.rfilename) &&
            file.rfilename.toLowerCase().endsWith(".bin") &&
            guessSlotFromFileName(file.rfilename, whisperModels).status !== "unsupported"
        )
      )
        return [];
      seen.add(id);
      return [
        {
          id,
          url: repoPageUrl(id),
          downloads: Number.isFinite(item.downloads) ? item.downloads : undefined,
          likes: Number.isFinite(item.likes) ? item.likes : undefined,
          createdAt: typeof item.createdAt === "string" ? item.createdAt : undefined,
          lastModified: typeof item.lastModified === "string" ? item.lastModified : undefined,
          trusted: isTrustedPublisher(id),
        },
      ];
    })
    .slice(0, MAX_SEARCH_RESULTS);
}

// A file name hint only (the header decides at download time): ggml-<family>[.en][-q…].bin
function guessSlotFromFileName(fileName, whisperModels = {}) {
  const leaf = fileName.split("/").pop().toLowerCase();
  const exact = Object.entries(whisperModels).find(
    ([, model]) => model?.fileName?.toLowerCase() === leaf
  );
  if (exact) return { status: "match", size: exact[0] };
  if (!leaf.endsWith(".bin")) return { status: "unsupported", reason: "format" };
  if (/(^|[-_.])en([-_.]|$)/.test(leaf.replace(/\.bin$/, "")))
    return { status: "unsupported", reason: "english-only" };
  if (/encoder|coreml|openvino|silero|vad/.test(leaf))
    return { status: "unsupported", reason: "variant" };
  // whisper.cpp's own naming: an architecture with no slot, or a quantization of one.
  const named =
    /^ggml-(tiny|base|small|medium|large-v1|large-v2|large-v3|large-v3-turbo|large)(?:-(q\d_\d|q\d_k|f16|f32))?\.bin$/.exec(
      leaf
    );
  if (named) {
    if (["large-v1", "large-v2", "large"].includes(named[1]))
      return { status: "unsupported", reason: "variant" };
    return { status: "unsupported", reason: "quantization" };
  }
  return { status: "unknown" };
}

function parseSearchResults(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const repos = [];
  for (const item of raw) {
    const id = typeof item?.id === "string" ? item.id : item?.modelId;
    if (!isValidRepoId(id) || seen.has(id) || item?.private === true) continue;
    seen.add(id);
    repos.push({
      id,
      downloads: Number.isFinite(item.downloads) ? item.downloads : 0,
      likes: Number.isFinite(item.likes) ? item.likes : 0,
      gated: Boolean(item.gated),
      trusted: isTrustedPublisher(id),
      url: repoPageUrl(id),
    });
  }
  // Trusted publishers first, then the Hub's own download order.
  return repos.sort((a, b) => Number(b.trusted) - Number(a.trusted));
}

function parseRepoFiles(raw, whisperModels = {}, installedSizes = new Set()) {
  if (!raw || typeof raw !== "object" || !isValidRepoId(raw.id))
    throw hubError("INVALID_RESPONSE", "Unexpected answer from Hugging Face");
  if (raw.private === true || Boolean(raw.gated) || raw.disabled === true)
    throw hubError("REPO_UNAVAILABLE", "This repository needs a Hugging Face account");
  if (!REVISION.test(raw.sha || ""))
    throw hubError("INVALID_RESPONSE", "Unexpected answer from Hugging Face");

  const trusted = isTrustedPublisher(raw.id);
  const files = [];
  let ggufCount = 0;
  for (const sibling of Array.isArray(raw.siblings) ? raw.siblings : []) {
    const filePath = sibling?.rfilename;
    if (!isValidFilePath(filePath)) continue;
    const lower = filePath.toLowerCase();
    if (lower.endsWith(".gguf")) {
      ggufCount += 1;
      continue;
    }
    if (!lower.endsWith(".bin")) continue;
    const sha256 = typeof sibling.lfs?.sha256 === "string" ? sibling.lfs.sha256 : null;
    const sizeBytes = Number.isFinite(sibling.lfs?.size)
      ? sibling.lfs.size
      : Number.isFinite(sibling.size)
        ? sibling.size
        : null;
    const guess = guessSlotFromFileName(filePath, whisperModels);
    const slot = guess.status === "match" ? guess.size : null;
    const expected = slot ? whisperModels[slot]?.expectedSizeBytes : null;
    const sizeMatches =
      !expected || !sizeBytes || (sizeBytes / expected >= 0.6 && sizeBytes / expected <= 1.4);
    let reason = null;
    if (guess.status === "unsupported") reason = guess.reason;
    else if (!sha256 || !SHA256.test(sha256)) reason = "unverifiable";
    else if (slot && !sizeMatches) reason = "variant";
    else if (!trusted) reason = "untrusted";
    files.push({
      path: filePath,
      sizeBytes,
      sha256: sha256 && SHA256.test(sha256) ? sha256 : null,
      slot: reason === "variant" ? null : slot,
      installed: Boolean(slot && installedSizes.has(slot)),
      downloadable: reason === null,
      reason,
    });
    if (files.length >= MAX_FILES) break;
  }
  files.sort(
    (a, b) =>
      Number(b.downloadable) - Number(a.downloadable) || (a.sizeBytes ?? 0) - (b.sizeBytes ?? 0)
  );
  return {
    repo: raw.id,
    revision: raw.sha,
    trusted,
    url: repoPageUrl(raw.id),
    files,
    ggufCount,
  };
}

module.exports = {
  HUB_ORIGIN,
  DEFAULT_WHISPER_REPOS,
  isValidRepoId,
  isValidFilePath,
  isTrustedPublisher,
  normalizeQuery,
  parseHubQuery,
  discoveryUrl,
  discoverWhisperRepos,
  searchUrl,
  repoInfoUrl,
  resolveUrl,
  repoPageUrl,
  guessSlotFromFileName,
  parseSearchResults,
  parseRepoFiles,
};
