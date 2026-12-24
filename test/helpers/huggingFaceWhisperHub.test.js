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
    new Set(["base", "small"])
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
  assert.equal(byPath["ggml-small.bin"].installed, false);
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
    MODELS,
    new Set(["base"])
  );
  assert.equal(listing.trusted, false);
  assert.equal(listing.files[0].downloadable, false);
  assert.equal(listing.files[0].installed, false);
  assert.equal(listing.files[0].reason, "untrusted");
  assert.throws(
    () => hub.parseRepoFiles({ id: "a/b", sha: SHA, gated: "auto", siblings: [] }, MODELS),
    (error) => error.code === "REPO_UNAVAILABLE"
  );
});

// ---- pasted links: specific refusals ----

test("a refused link says why, before any request", () => {
  const cases = {
    "http://huggingface.co/author/model": "host",
    "https://huggingface.co.example.com/author/model": "host",
    "https://evil@huggingface.co/author/model": "host",
    "https://huggingface.co:8443/author/model": "host",
    "ftp://huggingface.co/author/model": "host",
    "https://github.com/ggerganov/whisper.cpp": "host",
    "https://huggingface.co/datasets/owner/data": "dataset",
    "https://huggingface.co/spaces/owner/model": "space",
    "huggingface.co/docs/hub/index": "not_model",
    "https://huggingface.co/collections/owner/x": "not_model",
    "https://huggingface.co/models?search=whisper": "listing",
    "https://huggingface.co/": "listing",
    "https://huggingface.co/owner": "repository",
    "https://huggingface.co/owner/bad..name": "repository",
    "https://huggingface.co/owner/model/discussions/4": "view",
    "https://huggingface.co/owner/model/commits/main": "view",
    "https://huggingface.co/owner/model/blob": "revision",
    "https://huggingface.co/owner/model/tree/a%2Fb": "revision",
    "https://huggingface.co/author/model/blob/main/folder%2Fmain.bin": "file",
    "https://huggingface.co/author/model/blob/main": "file",
    "https://huggingface.co/owner/model/blob/main/%E0%A4%A": "invalid",
  };
  for (const [input, reason] of Object.entries(cases)) {
    assert.throws(
      () => hub.parseHubQuery(input),
      (error) =>
        error.code === "INVALID_LINK" &&
        error.reason === reason &&
        error.message === hub.LINK_REFUSALS[reason],
      input
    );
  }
  // Accepted forms: hf.co, www., raw file views, folders.
  assert.deepEqual(hub.parseHubQuery("https://hf.co/owner/model"), { repo: "owner/model" });
  assert.deepEqual(hub.parseHubQuery("www.huggingface.co/owner/model/raw/main/a/b.onnx"), {
    repo: "owner/model",
    revision: "main",
    path: "a/b.onnx",
  });
  assert.deepEqual(hub.parseHubQuery("https://huggingface.co/owner/model/tree/main/en"), {
    repo: "owner/model",
    revision: "main",
  });
  // Plain words that merely mention a host stay a search.
  assert.deepEqual(hub.parseHubQuery("huggingface whisper"), { query: "huggingface whisper" });
});

test("a pasted file link must be a format the category can install", () => {
  const link = (file) => hub.parseHubQuery(`https://huggingface.co/o/m/blob/main/${file}`);
  assert.doesNotThrow(() => hub.assertLinkFormat("whisper", link("ggml-base.bin")));
  assert.doesNotThrow(() => hub.assertLinkFormat("translation", link("m-Q4_K_M.gguf")));
  assert.doesNotThrow(() => hub.assertLinkFormat("language", link("m-Q4_K_M.GGUF")));
  assert.doesNotThrow(() => hub.assertLinkFormat("voice", link("de/x.onnx")));
  assert.doesNotThrow(() => hub.assertLinkFormat("voice", { repo: "o/m", revision: "main" }));
  for (const [kind, file] of [
    ["whisper", "model.gguf"],
    ["translation", "ggml-base.bin"],
    ["voice", "de/x.onnx.json"],
    ["language", "model.safetensors"],
    ["unknown", "x.bin"],
  ])
    assert.throws(() => hub.assertLinkFormat(kind, link(file)), {
      code: "INVALID_LINK",
      reason: "format",
    });
});

// ---- pagination ----

test("cursors are signed and bound to the search that made them", () => {
  const context = { k: "whisper", q: "ggml", s: "likes" };
  const cursor = hub.encodeCursor({ x: context, c: "YWJj", o: 3 });
  assert.deepEqual(hub.cursorPosition(hub.decodeCursor(cursor, context)), { c: "YWJj", o: 3 });
  const [body, mac] = cursor.split(".");
  const tampered = Buffer.from(
    JSON.stringify({ x: context, c: "https://evil.example/", o: 3 })
  ).toString("base64url");
  for (const [bad, ctx] of [
    [cursor, { ...context, q: "other" }],
    [cursor, { ...context, s: "created" }],
    [cursor, { ...context, k: "voice" }],
    [`${tampered}.${mac}`, context],
    [`${body}.${mac}.x`, context],
    [`${body}x.${mac}`, context],
    [body, context],
    ["", context],
    ["a".repeat(5000), context],
    [null, context],
    [{}, context],
  ])
    assert.throws(() => hub.decodeCursor(bad, ctx), { code: "INVALID_CURSOR" });
  for (const position of [{ c: "a b" }, { c: 5 }, { o: -1 }, { o: 1.5 }, { o: 5000 }])
    assert.throws(() => hub.cursorPosition(position), { code: "INVALID_CURSOR" });
  assert.deepEqual(hub.cursorPosition({}), { c: null, o: 0 });
});

test("only the Hub's next link for the same listing yields a cursor", () => {
  // As the Hub writes it: expand[] becomes expand, the cursor is appended.
  const request = hub.discoveryUrl("ggml", "likes");
  const next = new URL(request);
  const answer = new URL(`${next.origin}${next.pathname}`);
  for (const [key, value] of next.searchParams) answer.searchParams.append(key.replace("[]", ""), value);
  answer.searchParams.set("cursor", "eyJhIjoxfQ==");
  assert.deepEqual(hub.nextHubCursor(`<${answer}>; rel="next"`, request), {
    cursor: "eyJhIjoxfQ==",
    invalid: false,
  });
  assert.deepEqual(
    hub.nextHubCursor(`<https://huggingface.co/api/models?x=1>; rel="prev", <${answer}>; rel="next"`, request).cursor,
    "eyJhIjoxfQ=="
  );
  // Continuing a page keeps its own cursor out of the comparison.
  assert.equal(hub.nextHubCursor(`<${answer}>; rel="next"`, hub.withHubCursor(request, "b2xk")).cursor, "eyJhIjoxfQ==");
  assert.deepEqual(hub.nextHubCursor(null, request), { cursor: null, invalid: false });
  assert.deepEqual(hub.nextHubCursor(`<${answer}>; rel="prev"`, request), { cursor: null, invalid: false });
  const swap = (from, to) => `<${answer.toString().replace(from, to)}>; rel="next"`;
  for (const header of [
    swap("https://huggingface.co", "https://evil.example"),
    swap("https://huggingface.co", "http://huggingface.co"),
    swap("https://huggingface.co", "https://user@huggingface.co"),
    swap("/api/models", "/api/datasets"),
    swap("sort=likes", "sort=downloads"),
    swap("search=ggml", "search=ggml&author=x"),
    swap("limit=48", "limit=1000"),
    swap("cursor=eyJhIjoxfQ%3D%3D", "cursor=%22%3E%3Cx"),
    swap("cursor=eyJhIjoxfQ%3D%3D", "cursor=a&cursor=b"),
    `<${answer}#frag>; rel="next"`,
    `<not a url>; rel="next"`,
    `<${answer}>; rel="next"`.padEnd(9000, " "),
  ])
    assert.equal(hub.nextHubCursor(header, request).invalid, true, header.slice(0, 120));
  assert.throws(() => hub.withHubCursor(request, "../x"), { code: "INVALID_CURSOR" });
  assert.equal(new URL(hub.withHubCursor(request, "YQ==")).searchParams.get("cursor"), "YQ==");
  assert.throws(() => hub.discoveryUrl("x", "largest"), { code: "INVALID_SORT" });
});

test("the page collector keeps Hub order and resumes exactly where it stopped", async () => {
  // 3 Hub pages of 5; even items are candidates, multiples of 4 verify.
  const pages = [0, 1, 2].map((p) => Array.from({ length: 5 }, (_, i) => p * 5 + i));
  const fetchPage = async (c) => {
    const index = c === null ? 0 : Number(c.slice(1));
    return { items: pages[index], next: index + 1 < pages.length ? `p${index + 1}` : null };
  };
  const accept = (n) => (n % 2 === 0 ? { id: n } : null);
  const verified = [];
  const verify = async ({ id }) => {
    verified.push(id);
    return id % 4 === 0 ? { id } : null;
  };
  const seen = [];
  let start = { c: null, o: 0 };
  for (let calls = 0; start && calls < 10; calls++) {
    const page = await hub.collectHubPage({ start, fetchPage, accept, verify, pageSize: 2, concurrency: 2 });
    assert.equal(page.exhaustive, true);
    assert.ok(page.results.length <= 2);
    seen.push(...page.results.map((r) => r.id));
    start = page.next;
  }
  assert.deepEqual(seen, [0, 4, 8, 12]);
  assert.deepEqual(verified.filter((n) => n % 4 === 0), [0, 4, 8, 12], "each kept entry checked once");

  // The verification budget stops at the next candidate, which the next call checks first.
  const budget = await hub.collectHubPage({ fetchPage, accept, verify: async ({ id }) => ({ id }), maxVerifications: 3, concurrency: 2 });
  assert.deepEqual(budget.results.map((r) => r.id), [0, 2, 4]);
  assert.deepEqual(budget.next, { c: "p1", o: 1 });
  // The Hub page budget too.
  const pagesOnly = await hub.collectHubPage({ fetchPage, accept, verify: async () => null, maxPages: 2 });
  assert.deepEqual(pagesOnly.next, { c: "p2", o: 0 });
  // Lead entries come first, on top of the Hub's.
  const lead = await hub.collectHubPage({ fetchPage, accept, verify: async (c) => c, lead: [{ id: "x" }], pageSize: 2 });
  assert.deepEqual(lead.results.map((r) => r.id), ["x", 0]);
});

test("the page collector skips failed checks and throws when all of them failed", async () => {
  const fetchPage = async () => ({ items: [1, 2, 3], next: null, invalidNext: false });
  const boom = Object.assign(new Error("down"), { code: "HUB_UNAVAILABLE" });
  const some = await hub.collectHubPage({
    fetchPage,
    accept: (n) => ({ id: n }),
    verify: async ({ id }) => {
      if (id === 2) throw boom;
      return { id };
    },
  });
  assert.deepEqual(some.results.map((r) => r.id), [1, 3]);
  assert.equal(some.exhaustive, false);
  assert.equal(some.next, null);
  await assert.rejects(
    hub.collectHubPage({ fetchPage, accept: (n) => ({ id: n }), verify: async () => { throw boom; } }),
    { code: "HUB_UNAVAILABLE" }
  );
  const flagged = await hub.collectHubPage({
    fetchPage: async () => ({ items: [1], next: null, invalidNext: true }),
    accept: (n) => ({ id: n }),
    verify: async (c) => c,
  });
  assert.equal(flagged.exhaustive, false);
});

test("a Hub page answer must be a list", async () => {
  const base = hub.discoveryUrl("x", "likes");
  await assert.rejects(
    hub.readHubPage(async () => ({ data: { error: "x" }, link: null }), base, null),
    { code: "INVALID_RESPONSE" }
  );
  const urls = [];
  const page = await hub.readHubPage(async (url) => (urls.push(url), { data: [1], link: null }), base, "YQ==");
  assert.deepEqual(page, { items: [1], next: null, invalidNext: false });
  assert.equal(new URL(urls[0]).searchParams.get("cursor"), "YQ==");
});

test("a Whisper mirror can only offer the byte-identical official Turbo Q5 file", () => {
  const hub = require("../../src/helpers/huggingFaceWhisperHub");
  const registry = require("../../src/models/modelRegistryData.json").whisperModels;
  const id = "VoiceScribe/whisper-large-v3-turbo-whispercpp";
  const pinnedHash = "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2";
  const turbo = "ggml-large-v3-turbo-q5_0.bin";
  const repo = {
    id,
    sha: "a".repeat(40),
    siblings: [
      { rfilename: turbo, lfs: { sha256: pinnedHash } },
      { rfilename: "ggml-base.bin", lfs: { sha256: pinnedHash } },
    ],
  };
  assert.equal(hub.isTrustedPublisher(id), false);
  assert.equal(hub.isWhisperDownloadSource(id), true);
  assert.deepEqual(
    hub
      .parseRepoFiles(repo, registry)
      .files.filter((f) => f.downloadable)
      .map((f) => f.path),
    [turbo]
  );
  repo.siblings[0].lfs.sha256 = "b".repeat(64);
  assert.ok(hub.parseRepoFiles(repo, registry).files.every((f) => !f.downloadable));
});
