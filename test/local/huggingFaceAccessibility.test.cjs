const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const {
  createHuggingFaceAccessibility,
  PIPER_REPO,
  TRANSLATION_PRESETS,
  parseRepoReference,
  modelCardLicenseIsSafe,
  gitBlobSha1,
} = require("../../src/local/huggingFaceAccessibility.cjs");
const { CURATED_VOICES } = require("../../src/local/accessibilityModels.cjs");

const REV = "a".repeat(40);
const PIPER_REV = "b".repeat(40);
const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wl-hfa11y-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const gguf = (size = 1_200_000) => {
  const buf = Buffer.alloc(size, 1);
  buf.write("GGUF", 0, "latin1");
  return buf;
};
const onnx = (size = 1024 * 1024 + 16) => {
  const buf = Buffer.alloc(size, 0);
  buf[0] = 0x08;
  return buf;
};
const voiceConfig = Buffer.from(
  JSON.stringify({
    audio: { sample_rate: 22050 },
    phoneme_id_map: { a: [1] },
    language: { code: "de_DE", family: "de" },
  })
);

// A fake Hub: JSON answers keyed by URL, file bytes keyed by URL.
function fakeHub() {
  const json = new Map();
  const files = new Map();
  const requested = [];
  const fetchJson = async (url) => {
    requested.push(url);
    if (!json.has(url)) throw Object.assign(new Error("HTTP 404"), { statusCode: 404 });
    const value = json.get(url);
    return typeof value === "function" ? value() : structuredClone(value);
  };
  const downloads = [];
  const downloadFile = async (url, dest, options) => {
    downloads.push({ url, options });
    if (!files.has(url)) throw Object.assign(new Error("HTTP 404"), { statusCode: 404 });
    const bytes = files.get(url);
    if (options.expectedSha256 && sha256(bytes) !== options.expectedSha256)
      throw Object.assign(new Error("Model SHA-256 verification failed"), {
        code: "ERR_MODEL_INTEGRITY",
      });
    fs.writeFileSync(dest, bytes);
    return dest;
  };
  return { json, files, requested, downloads, fetchJson, downloadFile };
}

const expandQuery =
  "expand%5B%5D=downloads&expand%5B%5D=likes&expand%5B%5D=createdAt&expand%5B%5D=lastModified&expand%5B%5D=trendingScore&expand%5B%5D=gguf&expand%5B%5D=gated&expand%5B%5D=private&expand%5B%5D=tags";
const summaryUrl = (id) => `https://huggingface.co/api/models/${id}?${expandQuery}`;

function summary(
  id,
  { params, arch = "qwen3", downloads = 10, likes = 1, created, modified, trending = 0 } = {}
) {
  return {
    id,
    downloads,
    likes,
    trendingScore: trending,
    createdAt: created || "2025-01-01T00:00:00.000Z",
    lastModified: modified || "2025-02-01T00:00:00.000Z",
    gguf: params ? { total: params, architecture: arch } : undefined,
    tags: ["gguf", "license:apache-2.0"],
  };
}

function translationRepo(
  hubFake,
  id,
  { license = "apache-2.0", arch = "qwen3", bytes = gguf(), gated = false } = {}
) {
  const info = {
    id,
    sha: REV,
    gated,
    tags: ["gguf", `license:${license}`],
    gguf: { total: 4e9, architecture: arch },
    siblings: [
      { rfilename: "README.md", size: 10 },
      {
        rfilename: "Model-Q4_K_M.gguf",
        size: bytes.length,
        lfs: { sha256: sha256(bytes), size: bytes.length },
      },
      {
        rfilename: "Model-Q8_0-00001-of-00002.gguf",
        size: 5e9,
        lfs: { sha256: "c".repeat(64), size: 5e9 },
      },
      { rfilename: "mmproj-Model-f16.gguf", size: 2e6, lfs: { sha256: "d".repeat(64), size: 2e6 } },
      { rfilename: "Model-nolfs.gguf", size: 2e6 },
    ],
  };
  hubFake.json.set(`https://huggingface.co/api/models/${id}?blobs=true`, info);
  hubFake.json.set(`https://huggingface.co/api/models/${id}/revision/${REV}?blobs=true`, info);
  hubFake.files.set(`https://huggingface.co/${id}/resolve/${REV}/Model-Q4_K_M.gguf`, bytes);
  return info;
}

function make(t, hubFake, extra = {}) {
  const userData = tmp(t);
  const api = createHuggingFaceAccessibility({
    userData,
    fetchJson: hubFake.fetchJson,
    downloadFile: hubFake.downloadFile,
    assertAllowed: () => {},
    ...extra,
  });
  return { api, userData };
}

test("parses repository ids and Hub URLs, refuses other hosts", () => {
  assert.equal(parseRepoReference("Qwen/Qwen3-4B-GGUF"), "Qwen/Qwen3-4B-GGUF");
  assert.equal(
    parseRepoReference("https://huggingface.co/Qwen/Qwen3-4B-GGUF/tree/main"),
    "Qwen/Qwen3-4B-GGUF"
  );
  assert.equal(parseRepoReference("hf.co/Qwen/Qwen3-4B-GGUF"), "Qwen/Qwen3-4B-GGUF");
  assert.equal(parseRepoReference("https://huggingface.co/models/Qwen/X"), "Qwen/X");
  assert.equal(parseRepoReference("https://evil.example/Qwen/X"), null);
  assert.equal(parseRepoReference("http://huggingface.co/Qwen/X"), null);
  assert.equal(parseRepoReference("https://huggingface.co/datasets/a/b"), null);
  assert.equal(parseRepoReference("qwen translation"), null);
});

test("model card licenses: permissive accepted, NC/ND/unknown refused", () => {
  assert.ok(modelCardLicenseIsSafe("## Dataset\n\n* License: CC-BY 4.0\n"));
  assert.ok(modelCardLicenseIsSafe("* License: CC0\n* License: Public Domain"));
  assert.ok(modelCardLicenseIsSafe("* License: MIT"));
  assert.ok(!modelCardLicenseIsSafe("* License: CC BY-NC-SA 4.0"));
  assert.ok(!modelCardLicenseIsSafe("* License: CC-BY 4.0\n* License: CC-BY-ND 4.0"));
  assert.ok(!modelCardLicenseIsSafe("* License: See URL"));
  assert.ok(!modelCardLicenseIsSafe("no license line"));
  // Real Piper cards also name licenses by URL.
  assert.ok(modelCardLicenseIsSafe("* License: http://creativecommons.org/licenses/by/3.0/"));
  assert.ok(modelCardLicenseIsSafe("* License: http://creativecommons.org/licenses/by-sa/4.0/"));
  assert.ok(modelCardLicenseIsSafe("* License: http://unlicense.org"));
  assert.ok(!modelCardLicenseIsSafe("* License: http://creativecommons.org/licenses/by-nc/4.0/"));
  assert.ok(!modelCardLicenseIsSafe("* License: AGPLv3"));
  assert.ok(
    !modelCardLicenseIsSafe(
      "* License: https://www.cstr.ed.ac.uk/projects/blizzard/2013/lessac_blizzard2013/license.html"
    )
  );
});

test("empty translation search returns curated presets with real metadata, sorted and filtered", async (t) => {
  const hubFake = fakeHub();
  const sizes = [1.7e9, 1.9e9, 3.4e9, 4.0e9, 4.3e9, 7.5e9];
  TRANSLATION_PRESETS.forEach((id, i) =>
    hubFake.json.set(summaryUrl(id), summary(id, { params: sizes[i], downloads: 100 - i }))
  );
  const { api } = make(t, hubFake);

  const largest = await api.search("translation", "", "largest", "any");
  assert.equal(largest.success, true);
  assert.deepEqual(
    largest.repos.map((r) => r.parameters),
    [...sizes].sort((a, b) => b - a)
  );
  assert.ok(largest.repos.every((r) => r.trusted && r.url.startsWith("https://huggingface.co/")));

  const small = await api.search("translation", "", "smallest", "small");
  assert.deepEqual(
    small.repos.map((r) => r.parameters),
    [1.7e9, 1.9e9]
  );
  const medium = await api.search("translation", "", "downloads", "medium");
  assert.deepEqual(
    medium.repos.map((r) => r.parameters),
    [3.4e9, 4.0e9, 4.3e9, 7.5e9]
  );
  const large = await api.search("translation", "", "trending", "large");
  assert.deepEqual(large.repos, []);
  // One bounded live category listing besides the presets; its failure keeps the presets.
  const live = hubFake.requested.filter((u) => u.includes("/api/models?"));
  assert.ok(live.length >= 1);
  assert.ok(live.every((u) => !new URL(u).searchParams.has("search")));
});

test("blank translation search merges live category results with presets", async (t) => {
  const hubFake = fakeHub();
  TRANSLATION_PRESETS.forEach((id) =>
    hubFake.json.set(summaryUrl(id), summary(id, { params: 4e9 }))
  );
  const fetchJson = hubFake.fetchJson;
  const { api } = make(t, hubFake, {
    fetchJson: async (url, opts) => {
      if (url.includes("/api/models?")) {
        assert.ok(opts?.signal instanceof AbortSignal);
        const params = new URL(url).searchParams;
        assert.deepEqual(params.getAll("filter"), ["gguf", "translation"]);
        assert.equal(params.get("sort"), "trendingScore");
        return [
          summary("LiquidAI/LFM2-350M-ENJP-MT-GGUF", { params: 354483968, trending: 9 }),
          summary("tencent/HY-MT1.5-1.8B-GGUF", { params: 1791080448, trending: 8 }),
        ];
      }
      return fetchJson(url, opts);
    },
  });
  const res = await api.search("translation", "", "trending", "small");
  assert.deepEqual(
    res.repos.map((r) => [r.id, r.trusted]),
    [
      ["LiquidAI/LFM2-350M-ENJP-MT-GGUF", true],
      ["tencent/HY-MT1.5-1.8B-GGUF", false],
    ]
  );
  assert.equal(res.repos[0].parameters, 354483968);
});

test("list resolves main or a simple tag to the commit it pins", async (t) => {
  const hubFake = fakeHub();
  const info = translationRepo(hubFake, "Qwen/Test-GGUF");
  hubFake.json.set(
    `https://huggingface.co/api/models/Qwen/Test-GGUF/revision/main?blobs=true`,
    info
  );
  hubFake.json.set(
    `https://huggingface.co/api/models/Qwen/Test-GGUF/revision/v1.0.0?blobs=true`,
    info
  );
  const { api } = make(t, hubFake);
  assert.equal((await api.list("translation", "Qwen/Test-GGUF", "main")).revision, REV);
  assert.equal((await api.list("translation", "Qwen/Test-GGUF", "v1.0.0")).revision, REV);
  for (const bad of ["../x", "a/b", "-x", "v1..0", "x".repeat(80)])
    assert.equal((await api.list("translation", "Qwen/Test-GGUF", bad)).code, "INVALID_REVISION");
  const res = await api.download("translation", {
    repo: "Qwen/Test-GGUF",
    path: "Model-Q4_K_M.gguf",
    revision: "main",
  });
  assert.equal(res.success, true);
  assert.ok(hubFake.downloads[0].url.includes(`/resolve/${REV}/`));
});

test("translation search queries translation-tagged GGUF repos and drops incompatible ones", async (t) => {
  const hubFake = fakeHub();
  const { api } = make(t, hubFake);
  hubFake.json.set = hubFake.json.set.bind(hubFake.json);
  const results = [
    summary("tencent/HY-MT-7B-GGUF", {
      params: 7.5e9,
      likes: 50,
      created: "2026-03-01T00:00:00.000Z",
    }),
    summary("bartowski/Small-MT-GGUF", {
      params: 1.2e9,
      likes: 80,
      created: "2025-06-01T00:00:00.000Z",
    }),
    summary("google/madlad-gguf", { params: 3e9, arch: "t5", likes: 99 }),
    summary("someone/NoMeta-GGUF", { likes: 120 }),
    { id: "x/gated", gated: "auto", gguf: { total: 1e9, architecture: "llama" } },
  ];
  const fetchJson = hubFake.fetchJson;
  let searchUrl;
  const wrapped = make(t, hubFake, {
    fetchJson: async (url, opts) => {
      if (url.includes("/api/models?")) {
        searchUrl = new URL(url);
        return structuredClone(results);
      }
      return fetchJson(url, opts);
    },
  }).api;
  const res = await wrapped.search("translation", "mt", "likes", "any");
  assert.equal(res.success, true);
  assert.deepEqual(searchUrl.searchParams.getAll("filter"), ["gguf", "translation"]);
  assert.equal(searchUrl.searchParams.get("sort"), "likes");
  assert.equal(searchUrl.searchParams.get("search"), "mt");
  assert.deepEqual(
    res.repos.map((r) => r.id),
    ["bartowski/Small-MT-GGUF", "tencent/HY-MT-7B-GGUF"]
  );
  assert.deepEqual(
    res.repos.map((r) => r.trusted),
    [true, false]
  );

  const created = await wrapped.search("translation", "mt", "created");
  assert.equal(created.repos[0].id, "tencent/HY-MT-7B-GGUF");
  const smallOnly = await wrapped.search("translation", "mt", "popular", "small");
  assert.deepEqual(
    smallOnly.repos.map((r) => r.id),
    ["bartowski/Small-MT-GGUF"]
  );
  void api;
});

test("search validates kind, sort and parameter range", async (t) => {
  const { api } = make(t, fakeHub());
  assert.equal((await api.search("whisper", "")).code, "INVALID_KIND");
  assert.equal((await api.search("translation", "", "best")).code, "INVALID_SORT");
  assert.equal((await api.search("voice", "", "largest")).code, "INVALID_SORT");
  assert.equal((await api.search("translation", "", "likes", "huge")).code, "INVALID_PARAMETERS");
});

test("a repository URL query looks that repository up", async (t) => {
  const hubFake = fakeHub();
  hubFake.json.set(
    summaryUrl("Qwen/Qwen3-4B-GGUF"),
    summary("Qwen/Qwen3-4B-GGUF", { params: 4e9 })
  );
  const { api } = make(t, hubFake);
  const res = await api.search("translation", "https://huggingface.co/Qwen/Qwen3-4B-GGUF", "likes");
  assert.deepEqual(
    res.repos.map((r) => r.id),
    ["Qwen/Qwen3-4B-GGUF"]
  );
  assert.equal(res.repos[0].parameters, 4e9);
});

test("Hub requests are bounded by a timeout", async (t) => {
  const { api } = make(t, fakeHub(), {
    // Hangs until aborted; the timer keeps the event loop alive like a real socket.
    fetchJson: (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        const pending = setTimeout(() => {}, 10000);
        signal.addEventListener("abort", () => {
          clearTimeout(pending);
          aborted = true;
          reject(new Error("aborted"));
        });
      }),
    fetchTimeoutMs: 30,
  });
  let aborted = false;
  const res = await api.search("translation", "https://huggingface.co/Qwen/X", "likes");
  assert.equal(res.success, false);
  assert.equal(res.code, "TIMEOUT");
  assert.equal(aborted, true);
});

test("network policy refusals are reported", async (t) => {
  const { api } = make(t, fakeHub(), {
    assertAllowed: () => {
      throw Object.assign(new Error("blocked"), { code: "NETWORK_POLICY" });
    },
  });
  const res = await api.list("translation", "Qwen/X");
  assert.deepEqual(res, { success: false, code: "NETWORK_POLICY", error: "blocked" });
});

test("translation listing marks only compatible single-file GGUF as downloadable", async (t) => {
  const hubFake = fakeHub();
  translationRepo(hubFake, "Qwen/Test-GGUF");
  const { api } = make(t, hubFake);
  const res = await api.list("translation", "Qwen/Test-GGUF");
  assert.equal(res.success, true);
  assert.equal(res.revision, REV);
  assert.equal(res.url, "https://huggingface.co/Qwen/Test-GGUF");
  const byPath = Object.fromEntries(res.files.map((f) => [f.path, f]));
  assert.equal(byPath["Model-Q4_K_M.gguf"].downloadable, true);
  assert.equal(
    byPath["Model-Q4_K_M.gguf"].slot,
    `Model-Q4_K_M-${sha256(gguf()).slice(0, 12)}.gguf`
  );
  assert.equal(byPath["Model-Q4_K_M.gguf"].language, "multi");
  assert.equal(byPath["Model-Q8_0-00001-of-00002.gguf"].reason, "split");
  assert.equal(byPath["mmproj-Model-f16.gguf"].reason, "projector");
  assert.equal(byPath["Model-nolfs.gguf"].reason, "unverifiable");
  assert.equal(res.files[0].path, "Model-Q4_K_M.gguf");
  assert.ok(!("README.md" in byPath));
  assert.ok(!JSON.stringify(res).includes("_sha256"));
});

test("translation listing refuses unsafe licenses, untrusted publishers, encoders and gated repos", async (t) => {
  const hubFake = fakeHub();
  translationRepo(hubFake, "Qwen/NC-GGUF", { license: "cc-by-nc-4.0" });
  translationRepo(hubFake, "someone/Open-GGUF");
  translationRepo(hubFake, "google/T5-GGUF", { arch: "t5" });
  translationRepo(hubFake, "google/Gated-GGUF", { gated: "manual" });
  const { api } = make(t, hubFake);
  const reason = async (repo) =>
    (await api.list("translation", repo)).files.find((f) => f.path === "Model-Q4_K_M.gguf").reason;
  assert.equal(await reason("Qwen/NC-GGUF"), "license");
  assert.equal(await reason("someone/Open-GGUF"), "untrusted");
  assert.equal(await reason("google/T5-GGUF"), "architecture");
  assert.equal((await api.list("translation", "google/Gated-GGUF")).code, "REPO_UNAVAILABLE");
  assert.equal((await api.list("translation", "../etc")).code, "INVALID_REPO");
  assert.equal((await api.list("translation", "Qwen/NC-GGUF", "bad/ref")).code, "INVALID_REVISION");
});

test("translation download installs a verified pinned GGUF once", async (t) => {
  const hubFake = fakeHub();
  const bytes = gguf();
  translationRepo(hubFake, "Qwen/Test-GGUF", { bytes });
  const { api, userData } = make(t, hubFake);
  const res = await api.download("translation", {
    repo: "Qwen/Test-GGUF",
    path: "Model-Q4_K_M.gguf",
    revision: REV,
  });
  const fileName = `Model-Q4_K_M-${sha256(bytes).slice(0, 12)}.gguf`;
  assert.deepEqual(res, { success: true, model: fileName, fileName });
  const dir = path.join(userData, "accessibility", "translation");
  const installed = path.join(dir, fileName);
  assert.ok(fs.readFileSync(installed).equals(bytes));
  assert.equal(fs.statSync(installed).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir), [fileName]);
  const dl = hubFake.downloads[0];
  assert.equal(dl.url, `https://huggingface.co/Qwen/Test-GGUF/resolve/${REV}/Model-Q4_K_M.gguf`);
  assert.equal(dl.options.expectedSha256, sha256(bytes));
  assert.equal(dl.options.expectedSize, bytes.length);
  assert.ok(dl.options.timeout > 0);

  const listed = await api.list("translation", "Qwen/Test-GGUF");
  assert.equal(listed.files.find((f) => f.path === "Model-Q4_K_M.gguf").installed, true);
  const again = await api.download("translation", {
    repo: "Qwen/Test-GGUF",
    path: "Model-Q4_K_M.gguf",
  });
  assert.equal(again.code, "ALREADY_INSTALLED");
});

test("translations from two repos with the same filename can be installed and removed independently", async (t) => {
  const hubFake = fakeHub();
  const first = gguf();
  const second = gguf();
  second[100] = 2;
  translationRepo(hubFake, "Qwen/First", { bytes: first });
  translationRepo(hubFake, "Qwen/Second", { bytes: second });
  const { api, userData } = make(t, hubFake);
  const dir = path.join(userData, "accessibility", "translation");
  const download = (repo) => api.download("translation", { repo, path: "Model-Q4_K_M.gguf" });
  const listing = async (repo) => (await api.list("translation", repo)).files[0];
  const a = await download("Qwen/First");
  const bListing = await listing("Qwen/Second");
  assert.equal(bListing.installed, false);
  assert.notEqual(bListing.slot, a.model);
  const b = await download("Qwen/Second");
  assert.equal(b.model, bListing.slot);
  assert.deepEqual(fs.readFileSync(path.join(dir, b.model)), second);
  fs.unlinkSync(path.join(dir, (await listing("Qwen/Second")).slot));
  assert.deepEqual(fs.readFileSync(path.join(dir, a.model)), first);
  assert.equal((await listing("Qwen/First")).installed, true);
  assert.equal((await listing("Qwen/Second")).installed, false);
});

test("legacy translation names match only by size and cached content, including after replacement", async (t) => {
  const hubFake = fakeHub();
  const first = gguf();
  const second = gguf();
  second[100] = 2;
  translationRepo(hubFake, "Qwen/First", { bytes: first });
  translationRepo(hubFake, "Qwen/Second", { bytes: second });
  const { api, userData } = make(t, hubFake);
  const dir = path.join(userData, "accessibility", "translation");
  fs.mkdirSync(dir, { recursive: true });
  const name = "Model-Q4_K_M.gguf";
  const legacy = path.join(dir, name);
  const listing = async (repo) => (await api.list("translation", repo)).files[0];
  const reads = t.mock.method(fs, "createReadStream");
  fs.writeFileSync(legacy, first.subarray(0, 500));
  assert.equal((await listing("Qwen/First")).installed, false);
  assert.equal(reads.mock.callCount(), 0);
  fs.writeFileSync(legacy, first);
  const [a, b] = await Promise.all([listing("Qwen/First"), listing("Qwen/Second")]);
  assert.equal(a.installed, true);
  assert.equal(a.slot, name);
  assert.equal(a.downloadSlot, `Model-Q4_K_M-${sha256(first).slice(0, 12)}.gguf`);
  assert.equal(b.installed, false);
  assert.notEqual(b.slot, name);
  const again = await api.download("translation", { repo: "Qwen/First", path: name });
  assert.equal(again.code, "ALREADY_INSTALLED");
  assert.equal(hubFake.downloads.length, 0);
  assert.equal(reads.mock.callCount(), 1);
  fs.writeFileSync(legacy + ".replacement", second);
  fs.renameSync(legacy + ".replacement", legacy);
  assert.equal((await listing("Qwen/First")).installed, false);
  assert.equal((await listing("Qwen/Second")).installed, true);
  assert.equal(reads.mock.callCount(), 2);
  const fresh = await api.download("translation", { repo: "Qwen/First", path: name });
  assert.equal(fresh.success, true);
  assert.equal(fresh.model, a.downloadSlot);
  assert.deepEqual(fs.readFileSync(legacy), second);
});

test("language uses the text-generation category and exposes installed GGUFs to the model manager", async (t) => {
  const { buildGguf, TYPE, LLAMA_3_2_3B_ENTRIES } = require("../helpers/harness/ggufFixtures");
  const { listImportedModels } = require("../../src/helpers/localGgufModels");
  const modelBytes = Buffer.concat([
    buildGguf(
      [...LLAMA_3_2_3B_ENTRIES, { key: "tokenizer.ggml.model", type: TYPE.STRING, value: "llama" }],
      { tensorCount: 1 }
    ),
    Buffer.alloc(1_000_000),
  ]);
  const hubFake = fakeHub();
  const repo = "Qwen/Example-GGUF";
  const file = "Model-Q4_K_M.gguf";
  translationRepo(hubFake, repo, { bytes: modelBytes });
  const languageModelsDir = tmp(t);
  const { api } = make(t, hubFake, {
    languageModelsDir,
    fetchJson: (url, options) => {
      if (!url.includes("/api/models?")) return hubFake.fetchJson(url, options);
      assert.deepEqual(new URL(url).searchParams.getAll("filter"), ["gguf", "text-generation"]);
      return Promise.resolve([summary(repo, { params: 2e9 })]);
    },
  });
  assert.equal((await api.search("language", "Example", "largest", "small")).repos[0].id, repo);
  const listing = await api.list("language", repo);
  assert.equal(listing.files.find((entry) => entry.path === file).downloadable, true);
  const result = await api.download("language", { repo, path: file, revision: listing.revision });
  assert.equal(result.success, true, result.error);
  const [installed] = listImportedModels(languageModelsDir);
  assert.equal(installed.id, result.model);
  assert.deepEqual(fs.readFileSync(path.join(languageModelsDir, installed.fileName)), modelBytes);
  const refreshed = await api.list("language", repo);
  assert.equal(refreshed.files.find((entry) => entry.path === file).installed, true);
  assert.equal((await api.download("language", { repo, path: file })).code, "ALREADY_INSTALLED");
});

test("translation download refuses untrusted, unsupported and corrupted files", async (t) => {
  const hubFake = fakeHub();
  translationRepo(hubFake, "Qwen/Test-GGUF");
  translationRepo(hubFake, "someone/Open-GGUF");
  const { api, userData } = make(t, hubFake);
  assert.equal(
    (await api.download("translation", { repo: "someone/Open-GGUF", path: "Model-Q4_K_M.gguf" }))
      .code,
    "UNTRUSTED_PUBLISHER"
  );
  const split = await api.download("translation", {
    repo: "Qwen/Test-GGUF",
    path: "Model-Q8_0-00001-of-00002.gguf",
  });
  assert.equal(split.code, "UNSUPPORTED_TRANSLATION_MODEL");
  assert.equal(split.reason, "split");
  assert.equal(
    (await api.download("translation", { repo: "Qwen/Test-GGUF", path: "../x.gguf" })).code,
    "INVALID_FILE"
  );

  // Hub serves other bytes than the listed checksum.
  hubFake.files.set(
    `https://huggingface.co/Qwen/Test-GGUF/resolve/${REV}/Model-Q4_K_M.gguf`,
    gguf(1_200_001)
  );
  const bad = await api.download("translation", {
    repo: "Qwen/Test-GGUF",
    path: "Model-Q4_K_M.gguf",
  });
  assert.equal(bad.success, false);
  assert.equal(bad.code, "ERR_MODEL_INTEGRITY");
  const dir = path.join(userData, "accessibility", "translation");
  assert.deepEqual(fs.existsSync(dir) ? fs.readdirSync(dir) : [], []);
});

test("translation download rejects a non-GGUF payload even with a matching checksum", async (t) => {
  const hubFake = fakeHub();
  const notGguf = Buffer.alloc(1_200_000, 7);
  translationRepo(hubFake, "Qwen/Test-GGUF", { bytes: notGguf });
  const { api, userData } = make(t, hubFake);
  const res = await api.download("translation", {
    repo: "Qwen/Test-GGUF",
    path: "Model-Q4_K_M.gguf",
  });
  assert.equal(res.code, "INVALID_MODEL");
  assert.deepEqual(fs.readdirSync(path.join(userData, "accessibility", "translation")), []);
});

// ---- voices ----

function piperRepo(
  hubFake,
  { card = "# Model card\n\n* License: CC-BY 4.0\n", config = voiceConfig } = {}
) {
  const bytes = onnx();
  const cardBytes = Buffer.from(card);
  const dir = "de/de_DE/test/medium";
  const curated = CURATED_VOICES[0];
  const curatedPath = /\/resolve\/[^/]+\/(.+)$/.exec(new URL(curated.onnx.url).pathname)[1];
  const info = { id: PIPER_REPO, sha: PIPER_REV, siblings: [] };
  hubFake.json.set(`https://huggingface.co/api/models/${PIPER_REPO}?blobs=true`, info);
  hubFake.json.set(
    `https://huggingface.co/api/models/${PIPER_REPO}/revision/${PIPER_REV}?blobs=true`,
    info
  );
  hubFake.json.set(`https://huggingface.co/${PIPER_REPO}/resolve/${PIPER_REV}/voices.json`, {
    "de_DE-test-medium": {
      language: { code: "de_DE" },
      files: {
        [`${dir}/de_DE-test-medium.onnx`]: { size_bytes: bytes.length },
        [`${dir}/de_DE-test-medium.onnx.json`]: { size_bytes: config.length },
        [`${dir}/MODEL_CARD`]: { size_bytes: cardBytes.length },
      },
    },
    [curated.id]: {
      language: { code: curated.locale },
      files: {
        [curatedPath]: { size_bytes: curated.onnx.size },
        [`${curatedPath}.json`]: { size_bytes: curated.config.size },
      },
    },
    "../evil": { files: { "../evil.onnx": { size_bytes: 1 } } },
  });
  hubFake.json.set(`https://huggingface.co/api/models/${PIPER_REPO}/tree/${PIPER_REV}/${dir}`, [
    {
      type: "file",
      path: `${dir}/MODEL_CARD`,
      size: cardBytes.length,
      oid: gitBlobSha1(cardBytes),
    },
    {
      type: "file",
      path: `${dir}/de_DE-test-medium.onnx`,
      size: bytes.length,
      lfs: { oid: sha256(bytes), size: bytes.length },
    },
    {
      type: "file",
      path: `${dir}/de_DE-test-medium.onnx.json`,
      size: config.length,
      oid: gitBlobSha1(config),
    },
  ]);
  const base = `https://huggingface.co/${PIPER_REPO}/resolve/${PIPER_REV}/${dir}`;
  hubFake.files.set(`${base}/MODEL_CARD`, cardBytes);
  hubFake.files.set(`${base}/de_DE-test-medium.onnx`, bytes);
  hubFake.files.set(`${base}/de_DE-test-medium.onnx.json`, config);
  return { dir, bytes, curated, curatedPath, base };
}

test("voice search always offers the official Piper repository", async (t) => {
  const hubFake = fakeHub();
  hubFake.json.set(summaryUrl(PIPER_REPO), {
    id: PIPER_REPO,
    likes: 926,
    downloads: 5,
    gguf: undefined,
  });
  const { api } = make(t, hubFake);
  const res = await api.search("voice", "", "likes");
  assert.equal(res.success, true);
  assert.deepEqual(
    res.repos.map((r) => [r.id, r.trusted]),
    [[PIPER_REPO, true]]
  );
  assert.ok(!("parameters" in res.repos[0]));
});

test("official voice listing comes from voices.json at the pinned revision", async (t) => {
  const hubFake = fakeHub();
  const { dir, curated, curatedPath } = piperRepo(hubFake);
  const { api } = make(t, hubFake);
  const res = await api.list("voice", "https://huggingface.co/rhasspy/piper-voices");
  assert.equal(res.success, true);
  assert.equal(res.revision, PIPER_REV);
  assert.equal(res.files.length, 2);
  const test1 = res.files.find((f) => f.path === `${dir}/de_DE-test-medium.onnx`);
  assert.equal(test1.downloadable, true);
  assert.equal(test1.slot, "de_DE-test-medium");
  assert.equal(test1.language, "de_DE");
  assert.equal(test1.installed, false);
  const cur = res.files.find((f) => f.path === curatedPath);
  assert.equal(cur.slot, curated.id);
});

test("official voice download verifies every file and installs the pair", async (t) => {
  const hubFake = fakeHub();
  const { dir, bytes, base } = piperRepo(hubFake);
  const { api, userData } = make(t, hubFake);
  const res = await api.download("voice", {
    repo: PIPER_REPO,
    path: `${dir}/de_DE-test-medium.onnx`,
  });
  assert.deepEqual(res, {
    success: true,
    model: "de_DE-test-medium",
    fileName: "de_DE-test-medium.onnx",
  });
  const voicesDir = path.join(userData, "accessibility", "voices");
  assert.deepEqual(fs.readdirSync(voicesDir), ["de_DE-test-medium"]);
  const installedDir = path.join(voicesDir, "de_DE-test-medium");
  assert.deepEqual(fs.readdirSync(installedDir).sort(), [
    "MODEL_CARD",
    "de_DE-test-medium.onnx",
    "de_DE-test-medium.onnx.json",
    "source.json",
  ]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(installedDir, "source.json"), "utf8")), {
    url: `https://huggingface.co/${PIPER_REPO}/blob/${PIPER_REV}/${dir}/MODEL_CARD`,
  });
  assert.match(fs.readFileSync(path.join(installedDir, "MODEL_CARD"), "utf8"), /CC-BY 4\.0/);
  assert.ok(
    fs
      .readFileSync(path.join(voicesDir, "de_DE-test-medium", "de_DE-test-medium.onnx"))
      .equals(bytes)
  );
  const onnxDl = hubFake.downloads.find((d) => d.url === `${base}/de_DE-test-medium.onnx`);
  assert.equal(onnxDl.options.expectedSha256, sha256(bytes));
  assert.equal(
    (await api.download("voice", { repo: PIPER_REPO, path: `${dir}/de_DE-test-medium.onnx` })).code,
    "ALREADY_INSTALLED"
  );
  const listed = await api.list("voice", PIPER_REPO);
  assert.equal(listed.files.find((f) => f.slot === "de_DE-test-medium").installed, true);
});

test("voice download refuses non-commercial licenses and tampered configs", async (t) => {
  const hubFake = fakeHub();
  const { dir } = piperRepo(hubFake, { card: "* License: CC BY-NC 4.0\n" });
  const { api, userData } = make(t, hubFake);
  const res = await api.download("voice", {
    repo: PIPER_REPO,
    path: `${dir}/de_DE-test-medium.onnx`,
  });
  assert.equal(res.code, "LICENSE_UNSUPPORTED");
  assert.ok(!hubFake.downloads.some((d) => d.url.endsWith(".onnx")));
  assert.deepEqual(fs.readdirSync(path.join(userData, "accessibility", "voices")), []);

  const other = fakeHub();
  const { dir: dir2, base } = piperRepo(other);
  other.files.set(
    `${base}/de_DE-test-medium.onnx.json`,
    Buffer.from(voiceConfig.toString().replace("22050", "22051"))
  );
  const second = make(t, other).api;
  const tampered = await second.download("voice", {
    repo: PIPER_REPO,
    path: `${dir2}/de_DE-test-medium.onnx`,
  });
  assert.equal(tampered.code, "CHECKSUM_MISMATCH");
});

test("curated voices download from their shipped pins", async (t) => {
  const hubFake = fakeHub();
  const { curated, curatedPath } = piperRepo(hubFake);
  const { api } = make(t, hubFake);
  const res = await api.download("voice", { repo: PIPER_REPO, path: curatedPath });
  // The fake Hub has no bytes for the pinned URLs: the attempt proves which URLs and pins were used.
  assert.equal(res.success, false);
  assert.equal(hubFake.downloads[0].url, curated.config.url);
  assert.equal(hubFake.downloads[0].options.expectedSha256, curated.config.sha256);
});

test("voices are only installed from the official repository", async (t) => {
  const hubFake = fakeHub();
  hubFake.json.set("https://huggingface.co/api/models/someone/voices?blobs=true", {
    id: "someone/voices",
    sha: REV,
    siblings: [
      { rfilename: "v.onnx", size: 2e6, lfs: { sha256: "e".repeat(64), size: 2e6 } },
      { rfilename: "v.onnx.json", size: 500 },
      { rfilename: "lonely.onnx", size: 2e6 },
    ],
  });
  const { api } = make(t, hubFake);
  const listed = await api.list("voice", "someone/voices");
  assert.deepEqual(listed.files, [
    {
      path: "v.onnx",
      downloadable: false,
      installed: false,
      reason: "untrusted",
      sizeBytes: 2e6 + 500,
    },
  ]);
  const res = await api.download("voice", { repo: "someone/voices", path: "v.onnx" });
  assert.equal(res.code, "UNTRUSTED_PUBLISHER");
});

test("requires an absolute userData and both network functions", () => {
  assert.throws(() =>
    createHuggingFaceAccessibility({ userData: "rel", fetchJson() {}, downloadFile() {} })
  );
  assert.throws(() => createHuggingFaceAccessibility({ userData: "/tmp/x", fetchJson() {} }));
});

// ---- browse: compatible only, paged with the Hub's Link cursor ----

// Serves `pages` of /api/models like the Hub: each answer carries a Link to the next page
// with the same parameters (written `expand`, as the Hub does) and an opaque cursor.
function pagedHub(hubFake, pages, { link } = {}) {
  const listings = [];
  const fetchJsonPage = async (url, options) => {
    const request = new URL(url);
    if (request.pathname !== "/api/models")
      return { data: await hubFake.fetchJson(url, options), link: null };
    listings.push(request);
    const cursor = request.searchParams.get("cursor");
    const index = cursor ? Number(Buffer.from(cursor, "base64").toString().slice(4)) : 0;
    const next = new URL(`${request.origin}${request.pathname}`);
    for (const [key, value] of request.searchParams)
      if (key !== "cursor") next.searchParams.append(key.replace(/\[\]$/, ""), value);
    next.searchParams.set("cursor", Buffer.from(`page${index + 1}`).toString("base64"));
    const header = index + 1 < pages.length ? (link ? link(next) : `<${next}>; rel="next"`) : null;
    return { data: structuredClone(pages[index]), link: header };
  };
  return { fetchJsonPage, listings };
}

test("translation browse pages compatible, verified repos in the Hub's order", async (t) => {
  const hubFake = fakeHub();
  const ids = Array.from({ length: 20 }, (_, i) => `Qwen/Mt-${String(i).padStart(2, "0")}-GGUF`);
  for (const [i, id] of ids.entries())
    translationRepo(hubFake, id, { license: i === 4 || i === 15 ? "cc-by-nc-4.0" : "apache-2.0" });
  const noise = [
    summary("someone/Mt-untrusted-GGUF", { params: 4e9 }),
    summary("Qwen/Mt-encoder-GGUF", { params: 4e9, arch: "bert" }),
    { ...summary("Qwen/Mt-gated-GGUF", { params: 4e9 }), gated: "auto" },
  ];
  const raw = ids.map((id) => summary(id, { params: 4e9 }));
  const pages = [
    [...raw.slice(0, 7), noise[0]],
    [noise[1], ...raw.slice(7, 14)],
    [...raw.slice(14), noise[2]],
  ];
  const paged = pagedHub(hubFake, pages);
  const { api } = make(t, hubFake, { fetchJsonPage: paged.fetchJsonPage });

  const first = await api.browse("translation", "mt", "likes", "any");
  assert.equal(first.success, true, first.error);
  assert.equal(first.repos.length, 12);
  assert.equal(typeof first.nextCursor, "string");
  assert.ok(!("exhaustive" in first));
  assert.equal(paged.listings[0].searchParams.get("sort"), "likes");
  assert.equal(paged.listings[0].searchParams.get("search"), "mt");
  assert.deepEqual(paged.listings[0].searchParams.getAll("filter"), ["gguf", "translation"]);
  assert.ok(first.repos.every((r) => r.listing.files.every((f) => f.downloadable)));
  assert.ok(first.repos.every((r) => r.listing.revision === REV));

  const second = await api.browse("translation", "mt", "likes", "any", first.nextCursor);
  assert.equal(second.success, true, second.error);
  assert.equal(second.nextCursor, undefined);
  assert.deepEqual(
    [...first.repos, ...second.repos].map((r) => r.id),
    ids.filter((_, i) => i !== 4 && i !== 15),
    "Hub order kept, refused licenses and incompatible repos left out, nothing repeated"
  );
  // Never a listing of a repo that cannot be installed here.
  const listed = hubFake.requested.filter((u) => u.includes("?blobs=true"));
  assert.ok(listed.every((u) => u.includes("/Qwen/Mt-") && !/untrusted|encoder|gated/.test(u)));
  // Each page was read with a cursor the Hub handed out, on the URL built here.
  assert.ok(paged.listings.slice(1).every((u) => u.searchParams.get("cursor")));
  assert.ok(paged.listings.every((u) => u.origin === "https://huggingface.co"));
});

test("translation browse cursors belong to their exact search", async (t) => {
  const hubFake = fakeHub();
  const ids = Array.from({ length: 14 }, (_, i) => `Qwen/Mt-${i}-GGUF`);
  for (const id of ids) translationRepo(hubFake, id);
  const paged = pagedHub(
    hubFake,
    [ids.slice(0, 7), ids.slice(7)].map((p) => p.map((id) => summary(id, { params: 4e9 })))
  );
  const { api } = make(t, hubFake, { fetchJsonPage: paged.fetchJsonPage });
  const first = await api.browse("translation", "mt", "likes", "any");
  assert.equal(typeof first.nextCursor, "string");
  const [body, mac] = first.nextCursor.split(".");
  const forged = Buffer.from(
    JSON.stringify({ ...JSON.parse(Buffer.from(body, "base64url")), c: "ZXZpbA==" })
  ).toString("base64url");
  for (const args of [
    ["language", "mt", "likes", "any", first.nextCursor],
    ["translation", "mtx", "likes", "any", first.nextCursor],
    ["translation", "mt", "created", "any", first.nextCursor],
    ["translation", "mt", "likes", "small", first.nextCursor],
    ["translation", "mt", "likes", "any", `${forged}.${mac}`],
    ["translation", "mt", "likes", "any", "https://evil.example/api/models"],
    ["translation", "mt", "likes", "any", 42],
  ])
    assert.equal((await api.browse(...args)).code, "INVALID_CURSOR", String(args));
  assert.equal((await api.browse("voice", "x")).code, "INVALID_KIND");
  assert.equal((await api.browse("translation", "x", "best")).code, "INVALID_SORT");
  assert.equal((await api.browse("translation", "x", "likes", "huge")).code, "INVALID_PARAMETERS");
});

test("a next link to anything but the same Hub listing ends browsing, flagged", async (t) => {
  for (const link of [
    (next) => `<${next.toString().replace("huggingface.co", "evil.example")}>; rel="next"`,
    (next) => `<${next.toString().replace("/api/models", "/api/datasets")}>; rel="next"`,
    (next) => `<${next.toString().replace("search=mt", "search=other")}>; rel="next"`,
    (next) => `<${next}&cursor=again>; rel="next"`,
    (next) => `<${next.toString().replace(/cursor=[^&]+/, "cursor=%3Cscript%3E")}>; rel="next"`,
  ]) {
    const hubFake = fakeHub();
    const ids = Array.from({ length: 4 }, (_, i) => `Qwen/Mt-${i}-GGUF`);
    for (const id of ids) translationRepo(hubFake, id);
    const paged = pagedHub(
      hubFake,
      [ids.slice(0, 2), ids.slice(2)].map((p) => p.map((id) => summary(id, { params: 4e9 }))),
      { link }
    );
    const { api } = make(t, hubFake, { fetchJsonPage: paged.fetchJsonPage });
    const res = await api.browse("translation", "mt", "likes", "any");
    assert.equal(res.success, true);
    assert.deepEqual(
      res.repos.map((r) => r.id),
      ids.slice(0, 2)
    );
    assert.equal(res.nextCursor, undefined);
    assert.equal(res.exhaustive, false);
    assert.equal(paged.listings.length, 1, "the refused link is never followed");
  }
});

test("blank translation browse leads with presets once, then the Hub's stream", async (t) => {
  const hubFake = fakeHub();
  for (const id of TRANSLATION_PRESETS) {
    hubFake.json.set(summaryUrl(id), summary(id, { params: 4e9 }));
    translationRepo(hubFake, id);
  }
  const live = Array.from({ length: 8 }, (_, i) => `LiquidAI/Live-${i}-GGUF`);
  for (const id of live) translationRepo(hubFake, id);
  const raw = (id) => summary(id, { params: 4e9 });
  const paged = pagedHub(hubFake, [
    [raw(TRANSLATION_PRESETS[0]), ...live.slice(0, 7).map(raw)],
    [raw(TRANSLATION_PRESETS[1]), raw(live[7])],
  ]);
  const { api } = make(t, hubFake, { fetchJsonPage: paged.fetchJsonPage });
  const first = await api.browse("translation", "", "trending", "any");
  assert.deepEqual(
    first.repos.map((r) => [r.id, Boolean(r.recommended)]),
    [...TRANSLATION_PRESETS.map((id) => [id, true]), ...live.slice(0, 6).map((id) => [id, false])]
  );
  assert.equal(paged.listings[0].searchParams.get("sort"), "trendingScore");
  assert.ok(!paged.listings[0].searchParams.has("search"));
  assert.equal(typeof first.nextCursor, "string");
  const second = await api.browse("translation", "", "trending", "any", first.nextCursor);
  assert.deepEqual(
    second.repos.map((r) => r.id),
    live.slice(6)
  );
  assert.ok(second.repos.every((r) => !r.recommended));
  assert.equal(second.nextCursor, undefined);
});

test("browse filters the size range exactly and says size sorts are per page", async (t) => {
  const hubFake = fakeHub();
  const sizes = { "Qwen/A-GGUF": 1e9, "Qwen/B-GGUF": 5e9, "Qwen/C-GGUF": 2e9, "Qwen/D-GGUF": null };
  for (const id of Object.keys(sizes)) translationRepo(hubFake, id);
  const paged = pagedHub(hubFake, [
    Object.entries(sizes).map(([id, params]) => summary(id, { params })),
  ]);
  const { api } = make(t, hubFake, { fetchJsonPage: paged.fetchJsonPage });
  const small = await api.browse("translation", "x", "largest", "small");
  assert.deepEqual(
    small.repos.map((r) => r.id),
    ["Qwen/C-GGUF", "Qwen/A-GGUF"]
  );
  assert.equal(small.sortedWithinPage, true);
  assert.ok(!("exhaustive" in small));
  assert.equal(paged.listings[0].searchParams.get("sort"), "downloads");
  const trending = await api.browse("translation", "x", "trending", "any");
  assert.deepEqual(
    trending.repos.map((r) => r.id),
    ["Qwen/A-GGUF", "Qwen/B-GGUF", "Qwen/C-GGUF"]
  );
  assert.ok(!("sortedWithinPage" in trending));
});

test("browse skips repos whose listing fails and reports a Hub that fails entirely", async (t) => {
  const hubFake = fakeHub();
  translationRepo(hubFake, "Qwen/Ok-GGUF");
  const raw = [
    summary("Qwen/Ok-GGUF", { params: 4e9 }),
    summary("Qwen/Down-GGUF", { params: 4e9 }),
  ];
  const fetchJson = async (url, options) => {
    if (url.includes("Down-GGUF"))
      throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    return hubFake.fetchJson(url, options);
  };
  const paged = pagedHub({ ...hubFake, fetchJson }, [raw]);
  const { api } = make(t, hubFake, { fetchJson, fetchJsonPage: paged.fetchJsonPage });
  const res = await api.browse("translation", "x", "likes");
  assert.deepEqual(
    res.repos.map((r) => r.id),
    ["Qwen/Ok-GGUF"]
  );
  assert.equal(res.exhaustive, false);

  const down = pagedHub({ ...hubFake, fetchJson }, [[raw[1]]]);
  const failing = make(t, hubFake, { fetchJson, fetchJsonPage: down.fetchJsonPage }).api;
  const failed = await failing.browse("translation", "x", "likes");
  assert.equal(failed.success, false);
  assert.equal(failed.code, "ECONNRESET");
  assert.ok(!("repos" in failed), "a Hub that fails entirely is not an empty result");
});
