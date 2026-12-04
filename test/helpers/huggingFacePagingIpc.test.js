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

test("Whisper browses verified sources across sorts and searches their compatible file names", async (t) => {
  const handlers = setup(t);
  const official = "ggerganov/whisper.cpp";
  const firstMirror = "VoiceScribe/whisper-large-v3-turbo-whispercpp";
  const secondMirror = "Nicolassuez/whisper.cpp";
  const turbo = "ggml-large-v3-turbo-q5_0.bin";
  const calls = [];
  handlers._hubFetchJsonPage = async () => assert.fail("no Hub discovery page required");
  handlers._hubFetchJson = async (value) => {
    const url = new URL(value);
    const id = decodeURIComponent(url.pathname.slice("/api/models/".length));
    calls.push(id);
    return {
      id,
      sha: SHA,
      likes: { [official]: 5, [firstMirror]: 3, [secondMirror]: 8 }[id],
      siblings: [
        { rfilename: "ggml-base.bin", lfs: { sha256: "a".repeat(64) } },
        {
          rfilename: turbo,
          lfs: {
            sha256: "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2",
          },
        },
      ],
    };
  };

  const defaultView = await search(handlers, "whisper", "", "trending");
  assert.equal(defaultView.success, true, defaultView.error);
  assert.deepEqual(
    defaultView.repos.map((r) => r.id),
    [official, firstMirror, secondMirror]
  );
  assert.deepEqual(
    defaultView.repos.map((r) => r.listing.files.length),
    [2, 1, 1]
  );
  assert.deepEqual(calls, [official, firstMirror, secondMirror]);
  assert.equal(defaultView.nextCursor, undefined);

  const byLikes = await search(handlers, "whisper", "", "likes");
  assert.deepEqual(
    byLikes.repos.map((r) => r.id),
    [secondMirror, official, firstMirror]
  );
  const byModel = await search(handlers, "whisper", "base", "created");
  assert.deepEqual(
    byModel.repos.map((r) => r.id),
    [official]
  );
  assert.deepEqual(
    byModel.repos[0].listing.files.map((file) => file.path),
    ["ggml-base.bin"]
  );
  const noMatches = await search(handlers, "whisper", "unavailable", "popular");
  assert.deepEqual(noMatches, { success: true, repos: [] });

  assert.equal(
    (await search(handlers, "whisper", "", "likes", undefined, "old-cursor")).code,
    "INVALID_CURSOR"
  );
  assert.equal((await search(handlers, "whisper", "", "largest")).code, "INVALID_SORT");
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
      return {
        success: true,
        repos: [{ id: "Qwen/X-GGUF" }],
        nextCursor: "next",
        sortedWithinPage: true,
      };
    },
  };
  const voices = await search(handlers, "voice", "dutch", "trending", undefined, "voices-cursor");
  assert.deepEqual(calls[0], ["voices", { query: "dutch", cursor: "voices-cursor" }]);
  assert.equal(voices.nextCursor, "voices-next");
  assert.equal(voices.exhaustive, false);
  assert.deepEqual(
    voices.repos[0].listing.files.map((f) => f.path),
    ["a.onnx"]
  );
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
