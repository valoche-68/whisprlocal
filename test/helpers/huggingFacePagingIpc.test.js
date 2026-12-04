const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

let userDataDir = os.tmpdir();
const controlPanelMainFrame = { id: "cp-main-frame" };
const controlPanelWebContents = { mainFrame: controlPanelMainFrame };
const controlPanelWindow = { isDestroyed: () => false, webContents: controlPanelWebContents };
const trustedEvent = { sender: controlPanelWebContents, senderFrame: controlPanelMainFrame };

require.cache[require.resolve("electron")] = {
  exports: {
    app: {
      getPath: (name) => (name === "userData" ? userDataDir : os.tmpdir()),
      getVersion: () => "1.0.0",
    },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    BrowserWindow: {
      fromWebContents: (wc) => (wc === controlPanelWebContents ? controlPanelWindow : null),
      getAllWindows: () => [],
    },
    ipcMain: { handle: () => {} },
  },
};

const IPCHandlers = require("../../src/helpers/ipcHandlers");
const WhisperManager = require("../../src/helpers/whisper");
const { LINK_REFUSALS } = require("../../src/helpers/huggingFaceWhisperHub");

const SHA = "c".repeat(40);

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wl-hf-paging-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  userDataDir = path.join(root, "userData");
  const modelsDir = path.join(root, "whisper-models");
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(modelsDir, { recursive: true });
  const whisperManager = new WhisperManager();
  whisperManager.getModelsDir = () => modelsDir;
  const handlers = Object.assign(Object.create(IPCHandlers.prototype), {
    whisperManager,
    windowManager: { controlPanelWindow },
    localModelDownloadStatus: { has: () => false },
  });
  return handlers;
}

const search = (handlers, kind, query, sort, parameters, cursor, event = trustedEvent) =>
  handlers._handleHuggingFaceModels(event, "search", kind, query, sort, parameters, cursor);

// A Hub serving /api/models in pages linked like the real one, and repo listings.
function whisperHub(handlers, pages, { unverifiable = new Set() } = {}) {
  const listings = [];
  const infos = [];
  handlers._hubFetchJsonPage = async (url) => {
    const request = new URL(url);
    assert.equal(request.origin, "https://huggingface.co");
    assert.equal(request.pathname, "/api/models");
    listings.push(request);
    const cursor = request.searchParams.get("cursor");
    const index = cursor ? Number(Buffer.from(cursor, "base64").toString().slice(4)) : 0;
    const next = new URL(`${request.origin}${request.pathname}`);
    for (const [key, value] of request.searchParams)
      if (key !== "cursor") next.searchParams.append(key.replace(/\[\]$/, ""), value);
    next.searchParams.set("cursor", Buffer.from(`page${index + 1}`).toString("base64"));
    return {
      data: pages[index].map((id) => ({ id, siblings: [{ rfilename: "ggml-base.bin" }] })),
      link: index + 1 < pages.length ? `<${next}>; rel="next"` : null,
    };
  };
  handlers._hubFetchJson = async (url) => {
    const id = decodeURIComponent(new URL(url).pathname.slice("/api/models/".length));
    infos.push(id);
    return {
      id,
      sha: SHA,
      siblings: [
        {
          rfilename: "ggml-base.bin",
          lfs: unverifiable.has(id) ? {} : { sha256: "a".repeat(64) },
        },
      ],
    };
  };
  return { listings, infos };
}

test("whisper search pages verified, trusted repos with the Hub's own cursor", async (t) => {
  const handlers = setup(t);
  const repos = Array.from({ length: 15 }, (_, i) => `ggml-org/whisper-${String(i).padStart(2, "0")}`);
  const pages = [
    ["someone/whisper-ggml", ...repos.slice(0, 8)],
    [...repos.slice(8), "ggerganov/whisper.cpp"],
  ];
  const hub = whisperHub(handlers, pages, { unverifiable: new Set([repos[3]]) });

  // The default trending view starts with the official repository, once.
  const first = await search(handlers, "whisper", "", "trending");
  assert.equal(first.success, true, first.error);
  assert.deepEqual(
    first.repos.map((r) => r.id),
    ["ggerganov/whisper.cpp", ...repos.filter((_, i) => i !== 3).slice(0, 11)]
  );
  assert.equal(typeof first.nextCursor, "string");
  assert.ok(!first.nextCursor.includes("huggingface"), "the renderer never gets a URL");
  assert.equal(hub.listings[0].searchParams.get("sort"), "trendingScore");
  assert.ok(first.repos.every((r) => r.listing.revision === SHA && r.listing.files.every((f) => f.slot)));

  const second = await search(handlers, "whisper", "", "trending", undefined, first.nextCursor);
  assert.equal(second.success, true, second.error);
  assert.deepEqual(second.repos.map((r) => r.id), repos.filter((_, i) => i !== 3).slice(11));
  assert.equal(second.nextCursor, undefined);
  // Untrusted publishers are never listed; the default repo is not repeated from the stream.
  assert.ok(!hub.infos.includes("someone/whisper-ggml"));
  assert.equal(hub.infos.filter((id) => id === "ggerganov/whisper.cpp").length, 1);
  assert.ok(hub.listings.slice(1).every((u) => u.searchParams.has("cursor")));

  // Any other sort is the Hub's order alone: the official repository where the Hub puts it.
  const byLikes = [];
  let cursor;
  do {
    const page = await search(handlers, "whisper", "", "likes", undefined, cursor);
    assert.equal(page.success, true, page.error);
    byLikes.push(...page.repos.map((r) => r.id));
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(byLikes, [...repos.filter((_, i) => i !== 3), "ggerganov/whisper.cpp"]);
  assert.equal(hub.listings.at(-1).searchParams.get("sort"), "likes");

  // The cursor continues only the search that made it.
  for (const [query, sort] of [["whisper", "trending"], ["", "created"]])
    assert.equal((await search(handlers, "whisper", query, sort, undefined, first.nextCursor)).code, "INVALID_CURSOR");
  assert.equal((await search(handlers, "translation", "", "trending", "any", first.nextCursor)).code, "INVALID_CURSOR");
  assert.equal((await search(handlers, "whisper", "", "likes", undefined, 7)).code, "INVALID_CURSOR");
  assert.equal((await search(handlers, "whisper", "", "likes", undefined, "x".repeat(5000))).code, "INVALID_CURSOR");
  assert.equal((await search(handlers, "whisper", "", "largest")).code, "INVALID_SORT");
  assert.equal(
    (await search(handlers, "whisper", "", "likes", undefined, first.nextCursor, {})).code,
    "UNAUTHORIZED_WINDOW"
  );
});

test("pasted links are refused with their reason, before any request", async (t) => {
  const handlers = setup(t);
  const requests = [];
  handlers._hubFetchJsonPage = handlers._hubFetchJson = async (url) => {
    requests.push(url);
    throw new Error("no request expected");
  };
  for (const [kind, link, reason] of [
    ["whisper", "https://huggingface.co/datasets/o/d", "dataset"],
    ["voice", "https://huggingface.co/spaces/o/s", "space"],
    ["translation", "https://example.com/o/m", "host"],
    ["whisper", "https://huggingface.co/o/m/discussions", "view"],
    ["whisper", "https://huggingface.co/o/m/blob/main/model.gguf", "format"],
    ["translation", "https://huggingface.co/o/m/resolve/main/ggml-base.bin", "format"],
    ["voice", "https://huggingface.co/rhasspy/piper-voices/blob/main/de/x.onnx.json", "format"],
  ]) {
    const result = await search(handlers, kind, link);
    assert.deepEqual(
      result,
      { success: false, code: "INVALID_LINK", error: LINK_REFUSALS[reason], reason },
      link
    );
  }
  assert.deepEqual(
    await search(handlers, "voice", "https://hf.co/rhasspy/piper-voices/blob/main/de/x.onnx"),
    { success: true, repo: "rhasspy/piper-voices", revision: "main", path: "de/x.onnx" }
  );
  assert.equal(
    (await search(handlers, "whisper", "ggerganov/whisper.cpp", "likes", undefined, "abc")).code,
    "INVALID_CURSOR"
  );
  assert.deepEqual(requests, []);
});

test("voice and language searches pass the cursor through and return the next one", async (t) => {
  const handlers = setup(t);
  const calls = [];
  handlers._huggingFaceAccessibility = {
    browseVoices: async (options) => {
      calls.push(["voices", options]);
      return {
        success: true,
        repo: "rhasspy/piper-voices",
        url: "https://huggingface.co/rhasspy/piper-voices",
        revision: SHA,
        files: [
          { path: "a.onnx", downloadable: true },
          { path: "b.onnx", downloadable: false, installed: true },
        ],
        nextCursor: "voices-next",
        exhaustive: false,
      };
    },
    browse: async (...args) => {
      calls.push(["browse", args]);
      return { success: true, repos: [{ id: "Qwen/X-GGUF" }], nextCursor: "next", sortedWithinPage: true };
    },
  };
  const voices = await search(handlers, "voice", "dutch", "trending", undefined, "voices-cursor");
  assert.deepEqual(calls[0], ["voices", { query: "dutch", cursor: "voices-cursor" }]);
  assert.equal(voices.nextCursor, "voices-next");
  assert.equal(voices.exhaustive, false);
  assert.deepEqual(voices.repos[0].listing.files.map((f) => f.path), ["a.onnx"]);
  assert.equal((await search(handlers, "voice", "dutch", "largest")).code, "INVALID_SORT");

  const language = await search(handlers, "language", "qwen", "largest", "small", "lang-cursor");
  assert.deepEqual(calls[1], ["browse", ["language", "qwen", "largest", "small", "lang-cursor"]]);
  assert.deepEqual(language, {
    success: true,
    repos: [{ id: "Qwen/X-GGUF" }],
    nextCursor: "next",
    sortedWithinPage: true,
  });
});
