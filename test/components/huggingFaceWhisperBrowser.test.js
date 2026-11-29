const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const React = require("react");
const { createRendererServer } = require("../lib/rendererTestHarness");
const { ENGLISH_I18N_MOCK, installHappyDom, interactions } = require("../lib/happyDomDialog");

// Mounts the browser with the real Radix dialog in happy-dom over a fake electronAPI bridge.
let Browser;
let LOCAL_MODELS_CHANGED_EVENT;
let createRoot;
let happyWindow;
let vite;
let ui;

test.before(async (t) => {
  ({ happyWindow, createRoot } = await installHappyDom());
  ui = interactions(happyWindow);
  vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-hf-model-browser-",
    resolveAlias: { "@": path.resolve(__dirname, "../../src") },
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `${ENGLISH_I18N_MOCK}\nexport const initReactI18next = { type: "3rdParty", init() {} };`,
    },
  });
  ({ default: Browser } = await vite.ssrLoadModule("/components/HuggingFaceWhisperBrowser.tsx"));
  ({ LOCAL_MODELS_CHANGED_EVENT } = await vite.ssrLoadModule("/hooks/useModelDownload.ts"));
});

test.after(async () => {
  await happyWindow.happyDOM.close();
});

async function mount(t, props = {}) {
  const container = happyWindow.document.createElement("div");
  happyWindow.document.body.appendChild(container);
  const root = createRoot(container);
  t.after(async () => {
    await React.act(async () => root.unmount());
    container.remove();
  });
  await React.act(async () => root.render(React.createElement(Browser, props)));
  const doc = happyWindow.document;
  const $ = (selector) => doc.querySelector(selector);
  const $$ = (selector) => [...doc.querySelectorAll(selector)];
  return { container, doc, $, $$ };
}

async function click(element) {
  await ui.click(element);
  await ui.settle();
}

async function choose(select, value) {
  assert.ok(select, "the select control exists");
  await ui.act(() => {
    select.value = value;
    select.dispatchEvent(new happyWindow.Event("change", { bubbles: true }));
  });
  await ui.settle();
}

test("renders nothing when the Hub bridge is unavailable", async (t) => {
  happyWindow.electronAPI = {};
  const empty = await mount(t);
  assert.equal(empty.container.innerHTML, "");

  // The legacy bridge is Whisper-only; other categories need the generic one.
  happyWindow.electronAPI = {
    searchHuggingFaceWhisper: async () => ({ success: true }),
    listHuggingFaceWhisperFiles: async () => ({ success: true }),
    downloadHuggingFaceWhisperFile: async () => ({ success: true }),
  };
  const translationOnlyLegacy = await mount(t, { kind: "translation" });
  assert.equal(translationOnlyLegacy.container.innerHTML, "");
});

test("whisper (legacy bridge): closed button -> dialog -> repo -> download, never changes selection", async (t) => {
  const calls = [];
  const pinnedSha = "c".repeat(40);
  happyWindow.electronAPI = {
    searchHuggingFaceWhisper: async (q) => {
      calls.push(["search", q]);
      return {
        success: true,
        repos: [
          {
            id: "ggerganov/whisper.cpp",
            trusted: true,
            downloads: 120000,
            url: "https://huggingface.co/ggerganov/whisper.cpp",
          },
        ],
      };
    },
    listHuggingFaceWhisperFiles: async (repo) => {
      calls.push(["list", repo]);
      return {
        success: true,
        repo,
        revision: pinnedSha,
        trusted: true,
        url: "https://huggingface.co/" + repo,
        ggufCount: 2,
        files: [
          {
            path: "ggml-small.bin",
            sizeBytes: 487601967,
            slot: "small",
            installed: false,
            downloadable: true,
            reason: null,
          },
          {
            path: "ggml-small.en.bin",
            sizeBytes: 487614201,
            slot: null,
            installed: false,
            downloadable: false,
            reason: "english-only",
          },
        ],
      };
    },
    downloadHuggingFaceWhisperFile: async (request) => {
      calls.push(["download", request]);
      return { success: true, model: "small", fileName: "ggml-small.bin" };
    },
    onWhisperDownloadProgress: () => () => {},
  };

  let changed = 0;
  const onChanged = () => changed++;
  happyWindow.addEventListener(LOCAL_MODELS_CHANGED_EVENT, onChanged);
  t.after(() => happyWindow.removeEventListener(LOCAL_MODELS_CHANGED_EVENT, onChanged));
  const installed = [];

  const { $, $$ } = await mount(t, { onInstalled: (id) => installed.push(id) });
  assert.equal($('[role="dialog"]'), null, "closed until the button is pressed");
  assert.equal(calls.length, 0, "nothing is fetched while closed");

  await click($('[data-testid="hf-whisper-open"]'));
  const dialog = $('[role="dialog"]');
  assert.ok(dialog, "opens an accessible dialog");
  assert.ok(dialog.getAttribute("aria-labelledby"), "dialog is labelled by its title");
  assert.deepEqual(calls[0], ["search", ""], "browseable list loads on open");

  const sort = $('[data-testid="hf-whisper-sort"]');
  assert.equal(sort.value, "trending", "trending is the default order");
  assert.deepEqual(
    [...sort.options].map((o) => o.value),
    ["trending", "likes", "popular", "created", "recent"]
  );
  assert.equal($('[data-testid="hf-whisper-parameters"]'), null, "no parameter filter for Whisper");

  const repoButton = $('[data-testid="hf-whisper-repos"] button');
  assert.equal(repoButton.getAttribute("aria-label"), "ggerganov/whisper.cpp");
  await click(repoButton);

  const files = $('[data-testid="hf-whisper-files"]');
  assert.match(files.textContent, /ggml-small\.en\.bin/);
  assert.match(files.textContent, /GGUF/);
  assert.ok($('[data-testid="hf-whisper-open-hub"]'), "official Hub link offered");
  const fileFilter = dialog.querySelector('input[type="search"]');
  await ui.type(fileFilter, ".en.bin");
  assert.match(files.textContent, /ggml-small\.en\.bin/);
  assert.equal($$('[data-testid="hf-whisper-download"]').length, 0);
  await ui.type(fileFilter, "");
  const downloads = $$('[data-testid="hf-whisper-download"]');
  assert.equal(downloads.length, 1, "only the supported file offers Download");
  await click(downloads[0]);

  assert.deepEqual(calls.at(-1), [
    "download",
    { repo: "ggerganov/whisper.cpp", path: "ggml-small.bin", revision: pinnedSha },
  ]);
  assert.equal(changed, 1);
  assert.deepEqual(installed, ["small"]);
  assert.match(files.textContent, /Installed/);
  assert.ok($('[role="dialog"] [role="status"]'));
  assert.equal($('[role="dialog"] [role="alert"]'), null);

  await click($('[data-testid="hf-whisper-back"]'));
  assert.equal($('[data-testid="hf-whisper-files"]'), null, "back returns to the result list");
});

test("translation (generic bridge): sorts, parameter filter, normal browse vs direct link revision, errors", async (t) => {
  const calls = [];
  const pinnedSha = "a".repeat(40);
  const repos = [
    { id: "org/mid-mt", parameters: 7e9, downloads: 10, likes: 3, languages: ["en", "fr"] },
    { id: "org/tiny-mt", parameters: 1.2e9, downloads: 900 },
    { id: "org/huge-mt", parameters: 70e9, downloads: 50 },
    { id: "org/unknown-mt", parameters: 0 },
  ];
  let nextSearch = null;
  let listRevision = null;
  happyWindow.electronAPI = {
    searchHuggingFaceModels: async (...args) => {
      calls.push(["search", ...args]);
      if (nextSearch) {
        const result = nextSearch;
        nextSearch = null;
        return result;
      }
      return { success: true, repos, exhaustive: args[2] !== "largest" };
    },
    listHuggingFaceModelFiles: async (...args) => {
      calls.push(["list", ...args]);
      if (args[1] === "org/broken") return { success: false, code: "REPO_UNAVAILABLE" };
      return {
        success: true,
        repo: args[1],
        url: "https://huggingface.co/" + args[1],
        ...(listRevision ? { revision: listRevision } : {}),
        files: [
          { path: "model-Q4_K_M.gguf", downloadable: true, installed: false, sizeBytes: 4.1e9 },
          { path: "model-Q8_0.gguf", downloadable: true, installed: false, language: "fr" },
        ],
      };
    },
    downloadHuggingFaceModelFile: async (...args) => {
      calls.push(["download", ...args]);
      return { success: true, model: `${args[1].repo}:${args[1].path}` };
    },
  };

  const installed = [];
  const { $, $$ } = await mount(t, {
    kind: "translation",
    testIdPrefix: "mt",
    onInstalled: (id) => installed.push(id),
  });

  await click($('[data-testid="mt-open"]'));
  assert.deepEqual(calls[0], ["search", "translation", "", "trending", "any"]);
  const repoIds = () =>
    $$('[data-testid="mt-repos"] button').map((b) => b.getAttribute("aria-label"));
  assert.equal(repoIds().length, 4);
  assert.match($('[data-testid="mt-repos"]').textContent, /7B params/);
  assert.equal($('[data-testid="mt-partial"]'), null, "no caveat for exhaustive results");

  const sort = $('[data-testid="mt-sort"]');
  assert.deepEqual(
    [...sort.options].map((o) => o.value),
    ["trending", "likes", "popular", "created", "recent", "largest", "smallest"]
  );
  await choose(sort, "largest");
  assert.deepEqual(calls.at(-1), ["search", "translation", "", "largest", "any"]);
  assert.deepEqual(repoIds(), ["org/huge-mt", "org/mid-mt", "org/tiny-mt", "org/unknown-mt"]);
  assert.ok($('[data-testid="mt-partial"]'), "explains a non-exhaustive result set");

  await choose(sort, "smallest");
  assert.deepEqual(calls.at(-1), ["search", "translation", "", "smallest", "any"]);
  assert.deepEqual(
    repoIds(),
    ["org/tiny-mt", "org/mid-mt", "org/huge-mt", "org/unknown-mt"],
    "unknown/zero-parameter repos sort last even on smallest"
  );

  await choose($('[data-testid="mt-parameters"]'), "medium");
  assert.deepEqual(calls.at(-1), ["search", "translation", "", "smallest", "medium"]);
  assert.deepEqual(repoIds(), ["org/mid-mt"], "3–8B bucket only");

  // Normal repo browsing keeps the 2-arg list call without revision, and omits revision on download when absent.
  await click($('[data-testid="mt-repos"] button'));
  assert.deepEqual(calls.at(-1), ["list", "translation", "org/mid-mt"]);
  await click($('[data-testid="mt-download"]'));
  assert.deepEqual(calls.at(-1), [
    "download",
    "translation",
    { repo: "org/mid-mt", path: "model-Q4_K_M.gguf" },
  ]);

  // A pasted link with revision passes result.revision to list and pins download to listing.revision.
  await ui.type(
    $('[data-testid="mt-query"]'),
    "https://huggingface.co/org/tiny-mt/blob/v1.0/model-Q8_0.gguf"
  );
  nextSearch = { success: true, repo: "org/tiny-mt", revision: "v1.0", path: "model-Q8_0.gguf" };
  listRevision = pinnedSha;
  await click($('[data-testid="mt-search"]'));
  assert.deepEqual(calls.at(-2), [
    "search",
    "translation",
    "https://huggingface.co/org/tiny-mt/blob/v1.0/model-Q8_0.gguf",
    "smallest",
    "medium",
  ]);
  assert.deepEqual(calls.at(-1), ["list", "translation", "org/tiny-mt", "v1.0", "model-Q8_0.gguf"]);
  assert.deepEqual(
    repoIds(),
    ["org/tiny-mt"],
    "direct-link repo stays visible even when a parameter filter is active"
  );
  const highlighted = $('[data-testid="mt-files"] [data-highlighted="true"]');
  assert.ok(highlighted, "linked file is highlighted");
  assert.match(highlighted.textContent, /model-Q8_0\.gguf/);
  assert.match(highlighted.textContent, /fr/i, "file language badge");

  await click(highlighted.querySelector('[data-testid="mt-download"]'));
  assert.deepEqual(calls.at(-1), [
    "download",
    "translation",
    { repo: "org/tiny-mt", path: "model-Q8_0.gguf", revision: pinnedSha },
  ]);
  assert.deepEqual(installed, ["org/mid-mt:model-Q4_K_M.gguf", "org/tiny-mt:model-Q8_0.gguf"]);
  assert.equal($('[data-testid="mt-cancel"]'), null, "no Whisper cancel for other categories");

  // Errors are announced, not thrown.
  nextSearch = { success: true, repo: "org/broken" };
  await click($('[data-testid="mt-search"]'));
  const alert = $('[role="dialog"] [role="alert"]');
  assert.ok(alert);
  assert.match(alert.textContent, /public repository/);

  nextSearch = { success: false, code: "INVALID_LINK" };
  await click($('[data-testid="mt-search"]'));
  assert.match($('[role="dialog"] [role="alert"]').textContent, /Hugging Face model link/);
});

test("voice (generic bridge): empty results and whisper-style sorts only", async (t) => {
  const calls = [];
  happyWindow.electronAPI = {
    searchHuggingFaceModels: async (...args) => {
      calls.push(args);
      return { success: true, repos: [] };
    },
    listHuggingFaceModelFiles: async () => ({ success: true, files: [] }),
    downloadHuggingFaceModelFile: async () => ({ success: false }),
  };

  const { $ } = await mount(t, { kind: "voice" });
  await click($('[data-testid="hf-voice-open"]'));
  assert.deepEqual(
    calls[0],
    ["voice", "", "trending"],
    "no parameters argument outside translation"
  );
  const sorts = [...$('[data-testid="hf-voice-sort"]').options].map((o) => o.value);
  assert.deepEqual(sorts, ["trending", "likes", "popular", "created", "recent"]);
  assert.equal($('[data-testid="hf-voice-parameters"]'), null);
  assert.match($('[role="dialog"]').textContent, /No repositories found/);
});

test("language (generic bridge): preverified listings hide, download from the row, or open at once", async (t) => {
  const calls = [];
  const sha = "b".repeat(40);
  const listingOf = (repo, files) => ({ success: true, repo, revision: sha, files });
  const repos = [
    {
      id: "org/no-match",
      parameters: 4e9,
      listing: listingOf("org/no-match", [
        { path: "model-mmproj.gguf", downloadable: false, installed: false, reason: "projector" },
      ]),
    },
    {
      id: "org/one-variant",
      parameters: 2e9,
      listing: listingOf("org/one-variant", [
        { path: "one-Q4_K_M.gguf", downloadable: true, installed: false, sizeBytes: 1.2e9 },
        { path: "one-00001-of-00002.gguf", downloadable: false, installed: false, reason: "split" },
      ]),
    },
    {
      id: "org/two-variants",
      parameters: 7e9,
      listing: listingOf("org/two-variants", [
        { path: "two-Q4_K_M.gguf", downloadable: true, installed: false },
        { path: "two-Q8_0.gguf", downloadable: true, installed: false },
        { path: "two-lora.gguf", downloadable: false, installed: false, reason: "auxiliary" },
      ]),
    },
    { id: "org/unchecked" },
  ];
  happyWindow.electronAPI = {
    searchHuggingFaceModels: async (...args) => {
      calls.push(["search", ...args]);
      return { success: true, repos };
    },
    listHuggingFaceModelFiles: async (...args) => {
      calls.push(["list", ...args]);
      return { success: true, repo: args[1], files: [] };
    },
    downloadHuggingFaceModelFile: async (...args) => {
      calls.push(["download", ...args]);
      return { success: true, model: args[1].path };
    },
  };

  let changed = 0;
  const onChanged = () => changed++;
  happyWindow.addEventListener(LOCAL_MODELS_CHANGED_EVENT, onChanged);
  t.after(() => happyWindow.removeEventListener(LOCAL_MODELS_CHANGED_EVENT, onChanged));
  const installed = [];
  const { $, $$ } = await mount(t, {
    kind: "language",
    testIdPrefix: "lm",
    onInstalled: (id) => installed.push(id),
  });

  await click($('[data-testid="lm-open"]'));
  assert.deepEqual(calls[0], ["search", "language", "", "trending", "any"]);
  assert.match($('[role="dialog"]').textContent, /Language models/);
  assert.deepEqual(
    [...$('[data-testid="lm-sort"]').options].map((o) => o.value),
    ["trending", "likes", "popular", "created", "recent", "largest", "smallest"],
    "same sorts as translation"
  );
  assert.ok($('[data-testid="lm-parameters"]'), "same parameter filter as translation");

  const repoIds = () =>
    $$('[data-testid="lm-repos"] button[data-repo]').map((b) => b.getAttribute("data-repo"));
  assert.deepEqual(
    repoIds(),
    ["org/one-variant", "org/two-variants", "org/unchecked"],
    "a preverified repo without a compatible file is hidden; unchecked ones stay"
  );

  await choose($('[data-testid="lm-sort"]'), "largest");
  assert.deepEqual(calls.at(-1), ["search", "language", "", "largest", "any"]);
  assert.deepEqual(repoIds(), ["org/two-variants", "org/one-variant", "org/unchecked"]);
  await choose($('[data-testid="lm-parameters"]'), "small");
  assert.deepEqual(calls.at(-1), ["search", "language", "", "largest", "small"]);
  assert.deepEqual(repoIds(), ["org/one-variant"]);
  await choose($('[data-testid="lm-parameters"]'), "any");

  // Exactly one compatible variant: Download sits on the result itself.
  const rowDownloads = $$('[data-testid="lm-repo-download"]');
  assert.equal(rowDownloads.length, 1, "only the single-variant repo downloads from the row");
  assert.match(rowDownloads[0].getAttribute("aria-label"), /one-Q4_K_M\.gguf/);
  await click(rowDownloads[0]);
  assert.deepEqual(calls.at(-1), [
    "download",
    "language",
    { repo: "org/one-variant", path: "one-Q4_K_M.gguf", revision: sha },
  ]);
  assert.equal(changed, 1, "installed language models announce the change");
  assert.deepEqual(installed, ["one-Q4_K_M.gguf"]);
  assert.ok($('[data-testid="lm-repo-installed"]'), "the row now reads Installed");
  assert.equal($('[data-testid="lm-repo-download"]'), null);

  // Several variants: opening reuses the preverified listing and shows only compatible files.
  const listCalls = calls.filter((c) => c[0] === "list").length;
  await click($('[data-testid="lm-repos"] button[data-repo="org/two-variants"]'));
  assert.equal(calls.filter((c) => c[0] === "list").length, listCalls, "no second listing");
  const files = $('[data-testid="lm-files"]');
  assert.match(files.textContent, /two-Q4_K_M\.gguf/);
  assert.match(files.textContent, /two-Q8_0\.gguf/);
  assert.doesNotMatch(files.textContent, /two-lora\.gguf/, "incompatible files are not shown");
  const variantDownloads = $$('[data-testid="lm-download"]');
  assert.equal(variantDownloads.length, 2);
  await click(variantDownloads[1]);
  assert.deepEqual(calls.at(-1), [
    "download",
    "language",
    { repo: "org/two-variants", path: "two-Q8_0.gguf", revision: sha },
  ]);
  assert.equal(changed, 2);

  // A repo without a preverified listing is still listed on demand.
  await click($('[data-testid="lm-back"]'));
  await click($('[data-testid="lm-repos"] button[data-repo="org/unchecked"]'));
  assert.deepEqual(calls.at(-1), ["list", "language", "org/unchecked"]);
});

test("pasted file link: requested path goes to list, refusals are specific", async (t) => {
  const calls = [];
  let nextSearch = null;
  happyWindow.electronAPI = {
    searchHuggingFaceModels: async (...args) => {
      calls.push(["search", ...args]);
      return nextSearch ?? { success: true, repos: [] };
    },
    listHuggingFaceModelFiles: async (...args) => {
      calls.push(["list", ...args]);
      return {
        success: true,
        repo: args[1],
        files: [
          { path: "good-Q4_K_M.gguf", downloadable: true, installed: false },
          {
            path: "model-mmproj-f16.gguf",
            downloadable: false,
            installed: false,
            reason: "projector",
          },
        ],
      };
    },
    downloadHuggingFaceModelFile: async () => ({ success: false }),
  };

  const { $ } = await mount(t, { kind: "language", testIdPrefix: "lk" });
  await click($('[data-testid="lk-open"]'));
  const query = $('[data-testid="lk-query"]');

  nextSearch = { success: true, repo: "org/repo", path: "model-mmproj-f16.gguf" };
  await ui.type(query, "https://huggingface.co/org/repo/blob/main/model-mmproj-f16.gguf");
  await click($('[data-testid="lk-search"]'));
  assert.deepEqual(
    calls.at(-1),
    ["list", "language", "org/repo", undefined, "model-mmproj-f16.gguf"],
    "requested file is the 4th list argument, with no revision"
  );
  const highlighted = $('[data-testid="lk-files"] [data-highlighted="true"]');
  assert.ok(highlighted, "the requested file is shown");
  assert.match(highlighted.textContent, /model-mmproj-f16\.gguf/);
  const refusal = $('[role="dialog"] [role="alert"]');
  assert.ok(refusal, "an incompatible requested file is refused explicitly");
  assert.match(refusal.textContent, /model-mmproj-f16\.gguf can't be installed: Vision projector/);

  nextSearch = { success: true, repo: "org/repo", revision: "v2", path: "absent.gguf" };
  await click($('[data-testid="lk-search"]'));
  assert.deepEqual(calls.at(-1), ["list", "language", "org/repo", "v2", "absent.gguf"]);
  assert.match(
    $('[role="dialog"] [role="alert"]').textContent,
    /absent\.gguf is not a model file this category can install/
  );

  nextSearch = { success: true, repo: "org/repo", path: "good-Q4_K_M.gguf" };
  await click($('[data-testid="lk-search"]'));
  assert.equal($('[role="dialog"] [role="alert"]'), null, "a compatible file is not refused");
  assert.ok($('[data-testid="lk-files"] [data-highlighted="true"] [data-testid="lk-download"]'));

  nextSearch = { success: true, repo: "org/repo" };
  await click($('[data-testid="lk-search"]'));
  assert.deepEqual(
    calls.at(-1),
    ["list", "language", "org/repo"],
    "repo links keep the short call"
  );
});
