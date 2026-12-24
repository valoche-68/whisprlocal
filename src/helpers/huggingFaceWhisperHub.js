// Hugging Face discovery for local Whisper (whisper.cpp GGML) models. Public Hub API only:
// no account, no token, so gated or private repositories are never offered. Every URL is
// built here from validated parts on https://huggingface.co, which the shared network policy
// (src/local/networkPolicy.cjs) already allows along with the Hub's download CDNs.
//
// Only .bin files are listed as installable. GGUF files are counted but never installable
// here: whisper.cpp loads GGML only, and GGUF goes to llama-server (local LLM / translation).
// Downloads are limited to trusted publishers and individually verified mirrors.
const crypto = require("node:crypto");
const { TRUSTED_HF_PUBLISHERS } = require("./registryDownloadTrust");

const HUB_ORIGIN = "https://huggingface.co";
const DEFAULT_WHISPER_REPOS = Object.freeze(["ggerganov/whisper.cpp"]);
// These mirrors are approved for this file only. Its SHA-256 matches ggerganov/whisper.cpp
// at revision 5359861c739e955e79d9a303bcbc70fb988958b1.
const TURBO_Q5_FILE = "ggml-large-v3-turbo-q5_0.bin";
const TURBO_Q5_SHA256 = "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2";
const WHISPER_MIRRORS = new Set([
  "VoiceScribe/whisper-large-v3-turbo-whispercpp",
  "Nicolassuez/whisper.cpp",
]);
const isWhisperMirror = (repo) => WHISPER_MIRRORS.has(repo);
const isWhisperDownloadSource = (repo) => isTrustedPublisher(repo) || isWhisperMirror(repo);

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

// Why a pasted link was refused: the renderer words each reason on its own.
const LINK_REFUSALS = Object.freeze({
  invalid: "This is not a link that can be opened.",
  host: "Only https links to huggingface.co can be opened here.",
  dataset: "This link is a Hugging Face dataset, not a model.",
  space: "This link is a Hugging Face Space (an app), not a model.",
  not_model: "This Hugging Face page is not a model repository.",
  listing: "This is a Hugging Face search page: type the search words here instead.",
  repository: "Paste a link to a model repository (owner/name).",
  view: "Open the model's main page, a folder or one of its files.",
  revision: "The link's branch, tag or commit is not valid.",
  file: "The link's file path is not valid.",
  format: "This file is not a format this category can use.",
});
const LINK_HOSTS = new Set(["huggingface.co", "www.huggingface.co", "hf.co"]);
const NOT_MODEL_ROOTS = Object.freeze({
  datasets: "dataset",
  spaces: "space",
  docs: "not_model",
  collections: "not_model",
  papers: "not_model",
  blog: "not_model",
  posts: "not_model",
  organizations: "not_model",
  settings: "not_model",
  api: "not_model",
  learn: "not_model",
  tasks: "not_model",
  login: "not_model",
  join: "not_model",
  pricing: "not_model",
  enterprise: "not_model",
  chat: "not_model",
});
const FILE_VIEWS = new Set(["blob", "resolve", "raw"]);

function linkError(reason) {
  return Object.assign(hubError("INVALID_LINK", LINK_REFUSALS[reason] || LINK_REFUSALS.invalid), {
    reason: LINK_REFUSALS[reason] ? reason : "invalid",
  });
}

const validSegment = (part) => NAME_PART.test(part) && !part.includes("..");

// Text typed in the explorer: words to search, an "owner/name" id, or a link to a model,
// a folder or a file on huggingface.co. A link that cannot be opened throws INVALID_LINK
// with a `reason` (see LINK_REFUSALS); it is never followed, only read for its parts.
function parseHubQuery(query) {
  const input = typeof query === "string" ? query.trim() : "";
  if (isValidRepoId(input)) return { repo: input };
  const looksLikeLink = /^(?:[a-z][\w+.-]*:\/\/|(?:www\.)?(?:huggingface\.co|hf\.co)(?:[/?#]|$))/i.test(
    input
  );
  if (!looksLikeLink) return { query: normalizeQuery(input) };
  if (input.length > 1024) throw linkError("invalid");
  let url;
  try {
    url = new URL(/^[a-z][\w+.-]*:\/\//i.test(input) ? input : `https://${input}`);
  } catch {
    throw linkError("invalid");
  }
  if (
    url.protocol !== "https:" ||
    !LINK_HOSTS.has(url.hostname.toLowerCase()) ||
    url.port ||
    url.username ||
    url.password
  )
    throw linkError("host");
  let parts;
  try {
    parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    throw linkError("invalid");
  }
  if (!parts.length || (parts[0] === "models" && parts.length === 1)) throw linkError("listing");
  if (Object.hasOwn(NOT_MODEL_ROOTS, parts[0])) throw linkError(NOT_MODEL_ROOTS[parts[0]]);
  const [owner, name, view, revision, ...file] = parts;
  const repo = `${owner}/${name ?? ""}`;
  if (!isValidRepoId(repo)) throw linkError("repository");
  if (!view) return { repo };
  if (view !== "tree" && !FILE_VIEWS.has(view)) throw linkError("view");
  if (!revision || !validSegment(revision)) throw linkError("revision");
  const filePath = file.join("/");
  if (file.length && !file.every(validSegment)) throw linkError("file");
  if (view === "tree") return { repo, revision };
  if (!isValidFilePath(filePath)) throw linkError("file");
  return { repo, revision, path: filePath };
}

// The file extensions each explorer category can install from a pasted file link.
const LINK_FORMATS = Object.freeze({
  whisper: [".bin"],
  translation: [".gguf"],
  language: [".gguf"],
  voice: [".onnx"],
});

// Refuses a pasted file link whose format the category can never use, before any request.
function assertLinkFormat(kind, parsed) {
  if (!parsed?.path) return parsed;
  const formats = LINK_FORMATS[kind];
  const lower = parsed.path.toLowerCase();
  if (!formats || !formats.some((ext) => lower.endsWith(ext))) throw linkError("format");
  return parsed;
}

// ---- pagination ----
//
// The Hub pages /api/models with an opaque cursor it hands back in a `Link: <…>; rel="next"`
// header. The renderer never sees a URL: it gets our own cursor, a signed token naming the
// search it belongs to (category, words, sort, size range), the Hub's cursor for the page
// being read and how many of that page's entries were already taken. A cursor is only ever
// turned back into a query parameter on a URL built here, and only for the same search.
const CURSOR_KEY = crypto.randomBytes(32);
const MAX_CURSOR_LENGTH = 4096;
const HUB_CURSOR = /^[A-Za-z0-9+/_=-]{1,2048}$/;

function cursorError() {
  return hubError("INVALID_CURSOR", "This list can no longer be continued: search again.");
}

function encodeCursor(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const mac = crypto.createHmac("sha256", CURSOR_KEY).update(body).digest("base64url");
  return `${body}.${mac}`;
}

// The payload of a cursor this process signed, if it names exactly `context`.
function decodeCursor(cursor, context) {
  if (typeof cursor !== "string" || !cursor || cursor.length > MAX_CURSOR_LENGTH)
    throw cursorError();
  const [body, mac, extra] = cursor.split(".");
  if (extra !== undefined || !body || !mac) throw cursorError();
  const expected = crypto.createHmac("sha256", CURSOR_KEY).update(body).digest();
  let given;
  try {
    given = Buffer.from(mac, "base64url");
  } catch {
    throw cursorError();
  }
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected))
    throw cursorError();
  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    throw cursorError();
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw cursorError();
  for (const [key, value] of Object.entries(context))
    if (payload.x?.[key] !== value) throw cursorError();
  return payload;
}

// A cursor position: the Hub's page cursor (null for the first page) and an offset in it.
function cursorPosition(payload) {
  const { c = null, o = 0 } = payload || {};
  if ((c !== null && !(typeof c === "string" && HUB_CURSOR.test(c))) ||
      !Number.isInteger(o) || o < 0 || o > 1000)
    throw cursorError();
  return { c, o };
}

const normalizedParams = (url) =>
  [...url.searchParams]
    .filter(([key]) => key !== "cursor")
    .map(([key, value]) => `${key.replace(/\[\]$/, "")}=${value}`)
    .sort();

// The Hub's cursor for the next page, from a Link header answering `requestUrl`. Only a
// next link to the same /api/models listing with the very same parameters counts (the Hub
// writes `expand[]` as `expand`); anything else is { cursor: null, invalid: true }.
function nextHubCursor(linkHeader, requestUrl) {
  if (typeof linkHeader !== "string" || !linkHeader) return { cursor: null, invalid: false };
  if (linkHeader.length > 8192) return { cursor: null, invalid: true };
  const next = linkHeader
    .split(/,(?=\s*<)/)
    .map((part) => /^\s*<([^>]*)>\s*((?:;[^;]*)*)$/.exec(part))
    .find((match) => match && /;\s*rel\s*=\s*"?next"?\s*(?:;|$)/i.test(match[2]));
  if (!next) return { cursor: null, invalid: false };
  try {
    const url = new URL(next[1]);
    const request = new URL(requestUrl);
    const cursor = url.searchParams.getAll("cursor");
    if (
      url.origin !== HUB_ORIGIN ||
      url.username ||
      url.password ||
      url.hash ||
      url.pathname !== "/api/models" ||
      url.pathname !== request.pathname ||
      cursor.length !== 1 ||
      !HUB_CURSOR.test(cursor[0]) ||
      normalizedParams(url).join("&") !== normalizedParams(request).join("&")
    )
      return { cursor: null, invalid: true };
    return { cursor: cursor[0], invalid: false };
  } catch {
    return { cursor: null, invalid: true };
  }
}

// `url` (built here) for the Hub page `cursor` names.
function withHubCursor(url, cursor) {
  if (cursor === null) return url;
  if (!HUB_CURSOR.test(cursor)) throw cursorError();
  const next = new URL(url);
  next.searchParams.set("cursor", cursor);
  return next.toString();
}

// One /api/models page: `fetchJsonPage(url)` answers { data, link } (link: the Link header).
async function readHubPage(fetchJsonPage, baseUrl, cursor) {
  const url = withHubCursor(baseUrl, cursor);
  const answer = await fetchJsonPage(url);
  if (!Array.isArray(answer?.data))
    throw hubError("INVALID_RESPONSE", "Unexpected answer from Hugging Face");
  const next = nextHubCursor(answer.link, url);
  return { items: answer.data, next: next.cursor, invalidNext: next.invalid };
}

// Reads Hub pages from `start` until `pageSize` entries are verified, keeping the Hub's
// order. `accept(item)` is a cheap check (null drops the entry), `verify(candidate)` the
// network one (null: not installable here; a throw: unknown, the entry is skipped and the
// page marked not exhaustive). Bounded per call by `maxPages` Hub pages and
// `maxVerifications` checks. Returns { results, next: position | null, exhaustive }.
async function collectHubPage({
  start = { c: null, o: 0 },
  fetchPage,
  accept,
  verify,
  pageSize = 12,
  maxPages = 4,
  maxVerifications = 18,
  concurrency = 6,
  lead = [],
}) {
  const results = [];
  const failures = [];
  let verifications = 0;
  let attempted = 0;
  let cutShort = false;
  const settle = async (batch) => {
    const settled = await Promise.allSettled(batch.map((entry) => verify(entry.candidate)));
    verifications += batch.length;
    attempted += batch.length;
    return settled.map((outcome, i) => ({ ...batch[i], outcome }));
  };
  // The Hub's order can shift between requests: an entry already shown is not shown again.
  const seen = new Set();
  const keep = (outcome) => {
    if (outcome.status === "rejected") failures.push(outcome.reason);
    else if (outcome.value && !seen.has(outcome.value.id ?? outcome.value)) {
      seen.add(outcome.value.id ?? outcome.value);
      results.push(outcome.value);
    }
  };
  const finish = (next) => {
    if (failures.length && !results.length && failures.length === attempted) throw failures[0];
    return { results, next, exhaustive: failures.length === 0 && !cutShort };
  };

  // Entries shown ahead of the Hub's (the first page only).
  for (let i = 0; i < lead.length; i += concurrency)
    for (const { outcome } of await settle(lead.slice(i, i + concurrency).map((candidate) => ({ candidate }))))
      keep(outcome);

  let cursor = start.c;
  let offset = start.o;
  for (let pages = 0; ; pages++) {
    if (pages >= maxPages || results.length >= pageSize) return finish({ c: cursor, o: offset });
    const page = await fetchPage(cursor);
    const items = Array.isArray(page?.items) ? page.items : [];
    // A next link that failed validation ends the listing early: say it may be incomplete.
    if (page?.invalidNext) cutShort = true;
    const after = (position) =>
      position < items.length ? { c: cursor, o: position } : page.next ? { c: page.next, o: 0 } : null;
    let i = Math.min(offset, items.length);
    while (i < items.length) {
      const batch = [];
      let j = i;
      while (j < items.length && batch.length < concurrency) {
        const candidate = accept(items[j]);
        if (candidate) {
          if (verifications + batch.length >= maxVerifications) break;
          batch.push({ candidate, position: j });
        }
        j++;
      }
      if (!batch.length) {
        if (j >= items.length) break;
        return finish(after(j));
      }
      for (const { outcome, position } of await settle(batch)) {
        keep(outcome);
        if (results.length >= pageSize) return finish(after(position + 1));
      }
      i = j;
    }
    if (!page.next) return finish(null);
    cursor = page.next;
    offset = 0;
  }
}

function discoveryUrl(query, sort) {
  const field = HUB_SORT_FIELDS[sort ?? "trending"];
  if (!Object.hasOwn(HUB_SORT_FIELDS, sort ?? "trending"))
    throw hubError("INVALID_SORT", "Invalid sort");
  const params = new URLSearchParams({
    search: query || "ggml",
    pipeline_tag: "automatic-speech-recognition",
    limit: "48",
    sort: field,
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
    else if (
      !trusted &&
      !(isWhisperMirror(raw.id) && filePath === TURBO_Q5_FILE && sha256 === TURBO_Q5_SHA256)
    )
      reason = "untrusted";
    files.push({
      path: filePath,
      sizeBytes,
      sha256: sha256 && SHA256.test(sha256) ? sha256 : null,
      slot: reason === "variant" ? null : slot,
      installed: reason === null && Boolean(slot && installedSizes.has(slot)),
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
    downloads: raw.downloads,
    likes: raw.likes,
    createdAt: raw.createdAt,
    lastModified: raw.lastModified,
    files,
    ggufCount,
  };
}

module.exports = {
  HUB_ORIGIN,
  DEFAULT_WHISPER_REPOS,
  WHISPER_MIRRORS,
  isWhisperDownloadSource,
  isValidRepoId,
  isValidFilePath,
  isTrustedPublisher,
  normalizeQuery,
  parseHubQuery,
  assertLinkFormat,
  LINK_REFUSALS,
  cursorError,
  encodeCursor,
  decodeCursor,
  cursorPosition,
  nextHubCursor,
  withHubCursor,
  readHubPage,
  collectHubPage,
  HUB_SORT_FIELDS,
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
