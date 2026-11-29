const test = require("node:test");
const assert = require("node:assert/strict");
const hub = require("../../src/helpers/huggingFaceWhisperHub");
const { isAllowed } = require("../../src/local/networkPolicy.cjs");
const { registryData } = require("../../src/models/registryData.js");

const MODELS = registryData.whisperModels;
const SHA = "a".repeat(40);
const LFS = (size) => ({ sha256: "b".repeat(64), size });

test("builds only Hugging Face URLs the shared network policy allows", () => {
  const urls = [
    hub.searchUrl("whisper ggml"),
    hub.repoInfoUrl("ggerganov/whisper.cpp"),
    hub.resolveUrl("ggerganov/whisper.cpp", SHA, "ggml-base.bin"),
  ];
  for (const url of urls) {
    assert.equal(new URL(url).origin, "https://huggingface.co");
    assert.equal(isAllowed(url), true, url);
  }
  assert.equal(
    hub.resolveUrl("ggerganov/whisper.cpp", SHA, "dir/ggml-base.bin"),
    `https://huggingface.co/ggerganov/whisper.cpp/resolve/${SHA}/dir/ggml-base.bin`
  );
});

test("rejects repo ids, revisions and paths that could leave the repository", () => {
  for (const bad of ["../x", "a/../b", "a/b/c", "a", "/a/b", "a/b?x=1", "a/b#c", "a /b", ""])
    assert.equal(hub.isValidRepoId(bad), false, bad);
  assert.throws(() => hub.resolveUrl("a/b", "main", "ggml-base.bin"), /revision/);
  for (const bad of ["../ggml.bin", "a/../b.bin", "/abs.bin", "a\\b.bin", "a//b.bin", ""])
    assert.equal(hub.isValidFilePath(bad), false, bad);
});

test("opens pasted Hugging Face repositories and links to an exact revision and file", () => {
  assert.deepEqual(hub.parseHubQuery("whisper small"), { query: "whisper small" });
  assert.deepEqual(hub.parseHubQuery("ggerganov/whisper.cpp"), { repo: "ggerganov/whisper.cpp" });
  assert.deepEqual(hub.parseHubQuery("huggingface.co/rhasspy/piper-voices/tree/v1.0.0"), {
    repo: "rhasspy/piper-voices",
    revision: "v1.0.0",
  });
  assert.deepEqual(
    hub.parseHubQuery(
      `https://huggingface.co/ggerganov/whisper.cpp/blob/${SHA}/ggml-base.bin?download=true`
    ),
    { repo: "ggerganov/whisper.cpp", revision: SHA, path: "ggml-base.bin" }
  );
  for (const bad of [
    "http://huggingface.co/author/model",
    "https://huggingface.co.example.com/author/model",
    "https://evil@huggingface.co/author/model",
    "https://huggingface.co/author/model/blob/main/folder%2Fmain.bin",
    "https://huggingface.co/spaces/owner/model",
  ])
    assert.throws(() => hub.parseHubQuery(bad), { code: "INVALID_LINK" });
});

test("speech discovery preserves Hub sorting and requires matching GGML file metadata", () => {
  const fields = {
    trending: "trendingScore",
    likes: "likes",
    popular: "downloads",
    created: "createdAt",
    recent: "lastModified",
  };
  for (const [sort, field] of Object.entries(fields)) {
    const params = new URL(hub.discoveryUrl("whisper", sort)).searchParams;
    assert.equal(params.get("sort"), field);
    assert.ok(params.getAll("expand[]").includes("siblings"));
  }
  const siblings = [{ rfilename: "ggml-base.bin" }];
  assert.deepEqual(
    hub
      .discoverWhisperRepos(
        [
          { id: "someone/whisper-ggml", siblings },
          { id: "someone/gguf", siblings: [{ rfilename: "speech.gguf" }] },
          { id: "secret/whisper", gated: "auto", siblings },
          { id: "ggerganov/whisper.cpp", siblings },
        ],
        MODELS
      )
      .map((repo) => repo.id),
    ["someone/whisper-ggml", "ggerganov/whisper.cpp"]
  );
});

test("trust follows the registry's Hugging Face publisher list", () => {
  assert.equal(hub.isTrustedPublisher("ggerganov/whisper.cpp"), true);
  assert.equal(hub.isTrustedPublisher("someone/whisper-ggml"), false);
});

test("search results drop private repos, mark trust and put trusted publishers first", () => {
  const repos = hub.parseSearchResults([
    { id: "someone/whisper-ggml", downloads: 900 },
    { id: "secret/repo", private: true },
    { id: "ggerganov/whisper.cpp", downloads: 10 },
    { id: "../bad" },
  ]);
  assert.deepEqual(
    repos.map((r) => [r.id, r.trusted]),
    [
      ["ggerganov/whisper.cpp", true],
      ["someone/whisper-ggml", false],
    ]
  );
});

test("repo listing keeps .bin files, counts GGUF, and explains what cannot be installed", () => {
  const listing = hub.parseRepoFiles(
    {
      id: "ggerganov/whisper.cpp",
      sha: SHA,
      siblings: [
        { rfilename: "ggml-base.bin", lfs: LFS(147951465) },
        { rfilename: "ggml-base.en.bin", lfs: LFS(147964211) },
        { rfilename: "ggml-tiny-q5_1.bin", lfs: LFS(32152673) },
        { rfilename: "ggml-large-v2.bin", lfs: LFS(3094623691) },
        { rfilename: "my-finetune.bin", lfs: LFS(147951465) },
        { rfilename: "ggml-small-encoder.mlmodelc.zip", lfs: LFS(1000) },
        { rfilename: "run.exe", lfs: LFS(1000) },
        { rfilename: "model.gguf", lfs: LFS(1000) },
        { rfilename: "ggml-small.bin" },
        { rfilename: "README.md" },
      ],
    },
    MODELS,
    new Set(["base"])
  );
  assert.equal(listing.revision, SHA);
  assert.equal(listing.ggufCount, 1);
  const byPath = Object.fromEntries(listing.files.map((f) => [f.path, f]));
  assert.deepEqual(
    Object.keys(byPath).sort(),
    [
      "ggml-base.bin",
      "ggml-base.en.bin",
      "ggml-large-v2.bin",
      "ggml-small.bin",
      "ggml-tiny-q5_1.bin",
      "my-finetune.bin",
    ].sort()
  );
  assert.equal(byPath["ggml-base.bin"].downloadable, true);
  assert.equal(byPath["ggml-base.bin"].slot, "base");
  assert.equal(byPath["ggml-base.bin"].installed, true);
  assert.equal(byPath["ggml-base.en.bin"].reason, "english-only");
  assert.equal(byPath["ggml-small.bin"].reason, "unverifiable");
  assert.equal(byPath["ggml-tiny-q5_1.bin"].reason, "quantization");
  assert.equal(byPath["ggml-large-v2.bin"].reason, "variant");
  // Unknown file name, trusted publisher: the header decides at download time.
  assert.equal(byPath["my-finetune.bin"].downloadable, true);
  assert.equal(byPath["my-finetune.bin"].slot, null);
});

test("untrusted publishers are listed but never downloadable; gated repos are refused", () => {
  const listing = hub.parseRepoFiles(
    {
      id: "someone/whisper-ggml",
      sha: SHA,
      siblings: [{ rfilename: "ggml-base.bin", lfs: LFS(147951465) }],
    },
    MODELS
  );
  assert.equal(listing.trusted, false);
  assert.equal(listing.files[0].downloadable, false);
  assert.equal(listing.files[0].reason, "untrusted");
  assert.throws(
    () => hub.parseRepoFiles({ id: "a/b", sha: SHA, gated: "auto", siblings: [] }, MODELS),
    (error) => error.code === "REPO_UNAVAILABLE"
  );
});
