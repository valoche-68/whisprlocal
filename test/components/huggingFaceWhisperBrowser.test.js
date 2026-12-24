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

test("voice (generic bridge): empty results and no repository sorting", async (t) => {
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
  assert.equal($('[data-testid="hf-voice-sort"]'), null);
  assert.equal($('[data-testid="hf-voice-parameters"]'), null);
  assert.match($('[role="dialog"]').textContent, /No repositories found/);
});

test("language (generic bridge): preverified repos open their details before downloading", async (t) => {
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

  // Even a single compatible variant must be opened before it can be downloaded.
  assert.equal($('[data-testid="lm-repo-download"]'), null);
  assert.equal($('[data-testid="lm-download"]'), null);
  const oldListCalls = calls.filter((c) => c[0] === "list").length;
  await click($('[data-testid="lm-repos"] button[data-repo="org/one-variant"]'));
  assert.equal(calls.filter((c) => c[0] === "list").length, oldListCalls);
  assert.ok(
    calls.every(([action]) => action !== "download"),
    "opening does not start a download"
  );
  await click($('[data-testid="lm-download"]'));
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

test("pagination: Load more keeps submitted query/sort/parameters, dedupes repos, manages focus, and clears on direct link", async (t) => {
  const calls = [];
  let responder = () => ({ success: true, repos: [] });
  happyWindow.electronAPI = {
    searchHuggingFaceModels: async (...args) => {
      calls.push(["search", ...args]);
      return responder(...args);
    },
    listHuggingFaceModelFiles: async (...args) => {
      calls.push(["list", ...args]);
      return {
        success: true,
        repo: args[1],
        files: [{ path: "model.gguf", downloadable: true, installed: false }],
      };
    },
    downloadHuggingFaceModelFile: async () => ({ success: false }),
  };

  responder = () => ({
    success: true,
    repos: [
      { id: "org/alpha", parameters: 4e9 },
      { id: "org/beta", parameters: 5e9 },
    ],
    nextCursor: "cursor-2",
  });

  const { $, $$, doc } = await mount(t, { kind: "translation", testIdPrefix: "pg" });
  await click($('[data-testid="pg-open"]'));
  assert.deepEqual(calls[0], ["search", "translation", "", "trending", "any"]);

  const loadMore = () => $('[data-testid="pg-load-more"]');
  assert.ok(loadMore(), "Load more button appears when nextCursor is returned");
  assert.equal(loadMore().tagName, "BUTTON");
  assert.equal(loadMore().getAttribute("type"), "button");
  assert.match(loadMore().textContent, /Load more/);

  // Typing an unsubmitted draft must not alter the submitted query sent with nextCursor.
  await ui.type($('[data-testid="pg-query"]'), "unsubmitted-draft");
  responder = () => ({
    success: true,
    repos: [
      { id: "org/beta", downloads: 500, parameters: 5e9 },
      { id: "org/gamma", parameters: 6e9 },
    ],
    nextCursor: "cursor-3",
  });
  await click(loadMore());
  assert.deepEqual(
    calls.at(-1),
    ["search", "translation", "", "trending", "any", "cursor-2"],
    "Load more sends submitted query/sort/parameters with cursor as 5th argument"
  );
  const repoIds = () =>
    $$('[data-testid="pg-repos"] button[data-repo]').map((b) => b.getAttribute("data-repo"));
  assert.deepEqual(
    repoIds(),
    ["org/alpha", "org/beta", "org/gamma"],
    "duplicate repo id is merged"
  );
  assert.equal(
    doc.activeElement,
    $('[data-testid="pg-repos"] button[data-repo="org/gamma"]'),
    "keyboard focus moves to the first newly appended repository"
  );

  // Submitting a new search resets results and advances the submitted query/sort/parameters.
  await ui.type($('[data-testid="pg-query"]'), "mistral");
  responder = () => ({
    success: true,
    repos: [{ id: "org/m1", parameters: 7e9 }],
    nextCursor: "m-2",
  });
  await choose($('[data-testid="pg-sort"]'), "likes");
  await choose($('[data-testid="pg-parameters"]'), "medium");
  assert.deepEqual(calls.at(-1), ["search", "translation", "mistral", "likes", "medium"]);

  // A failed Load more keeps existing results and cursor intact for retry.
  await ui.type($('[data-testid="pg-query"]'), "ignored-while-paginating");
  responder = () => ({ success: false, code: "NETWORK_POLICY" });
  await click(loadMore());
  assert.deepEqual(calls.at(-1), ["search", "translation", "mistral", "likes", "medium", "m-2"]);
  assert.ok($('[role="dialog"] [role="alert"]'), "pagination failure is announced");
  assert.deepEqual(repoIds(), ["org/m1"], "existing results stay visible after pagination error");
  assert.ok(loadMore(), "Load more remains available to retry the same cursor");

  responder = () => ({
    success: true,
    repos: [{ id: "org/m2", parameters: 7e9 }],
    nextCursor: "m-3",
  });
  await click(loadMore());
  assert.deepEqual(calls.at(-1), ["search", "translation", "mistral", "likes", "medium", "m-2"]);
  assert.deepEqual(repoIds(), ["org/m1", "org/m2"]);

  // A direct link clears pagination state and hides Load more.
  responder = () => ({ success: true, repo: "org/direct" });
  await ui.type($('[data-testid="pg-query"]'), "https://huggingface.co/org/direct");
  await click($('[data-testid="pg-search"]'));
  assert.equal(loadMore(), null, "direct link clears nextCursor and hides Load more");
  assert.deepEqual(repoIds(), ["org/direct"]);
});

test("pagination: empty filtered page still shows Load more and keeps focus across empty pages", async (t) => {
  const calls = [];
  const pages = [
    // Page 1: client-filtered to 0 visible repos because parameter filter is "small".
    {
      success: true,
      repos: [{ id: "org/huge", parameters: 70e9 }],
      nextCursor: "page-2",
    },
    // Page 2: server-filtered empty page with another cursor.
    {
      success: true,
      repos: [],
      nextCursor: "page-3",
    },
    // Page 3: finally yields a matching small model and ends pagination.
    {
      success: true,
      repos: [{ id: "org/small-match", parameters: 1.5e9 }],
    },
  ];
  let idx = 0;
  happyWindow.electronAPI = {
    searchHuggingFaceModels: async (...args) => {
      calls.push(args);
      if (args[3] === "any") return { success: true, repos: [{ id: "org/init", parameters: 7e9 }] };
      return pages[idx++] ?? { success: true, repos: [] };
    },
    listHuggingFaceModelFiles: async () => ({ success: true, files: [] }),
    downloadHuggingFaceModelFile: async () => ({ success: false }),
  };

  const { $, $$, doc } = await mount(t, { kind: "language", testIdPrefix: "ef" });
  await click($('[data-testid="ef-open"]'));
  await choose($('[data-testid="ef-parameters"]'), "small");

  assert.equal($$('[data-testid="ef-repos"] button[data-repo]').length, 0);
  assert.match($('[role="dialog"]').textContent, /No matching models on this page yet/);
  const loadMore = $('[data-testid="ef-load-more"]');
  assert.ok(loadMore, "Load more renders even when the filtered page is empty");

  await click(loadMore);
  assert.deepEqual(calls.at(-1), ["language", "", "trending", "small", "page-2"]);
  assert.ok($('[data-testid="ef-load-more"]'), "Load more remains on consecutive empty page");
  assert.equal(
    doc.activeElement,
    $('[data-testid="ef-load-more"]'),
    "keyboard focus stays on Load more when no new items appeared"
  );

  await click($('[data-testid="ef-load-more"]'));
  assert.deepEqual(calls.at(-1), ["language", "", "trending", "small", "page-3"]);
  assert.deepEqual(
    $$('[data-testid="ef-repos"] button[data-repo]').map((b) => b.getAttribute("data-repo")),
    ["org/small-match"]
  );
  assert.equal($('[data-testid="ef-load-more"]'), null, "Load more hides when cursor ends");
  assert.equal(
    doc.activeElement,
    $('[data-testid="ef-repos"] button[data-repo="org/small-match"]'),
    "keyboard focus moves to the newly revealed matching repo"
  );
});

test("pagination (voice): repeated Piper repo merges and dedupes files into cached repo and open listing", async (t) => {
  const calls = [];
  const sha = "d".repeat(40);
  const piperPage = (files, extra = {}) => ({
    success: true,
    repos: [
      {
        id: "rhasspy/piper-voices",
        trusted: true,
        url: "https://huggingface.co/rhasspy/piper-voices",
        listing: {
          success: true,
          repo: "rhasspy/piper-voices",
          revision: sha,
          url: "https://huggingface.co/rhasspy/piper-voices",
          files,
        },
      },
    ],
    ...extra,
  });

  happyWindow.electronAPI = {
    searchHuggingFaceModels: async (...args) => {
      calls.push(["search", ...args]);
      if (args[4] === "voice-2") {
        return piperPage(
          [
            {
              path: "fr/fr_FR/siwis/medium/fr_FR-siwis-medium.onnx",
              downloadable: true,
              installed: false,
              slot: "fr_FR-siwis-medium",
              language: "fr_FR",
            },
            {
              path: "fr/fr_FR/upmc/medium/fr_FR-upmc-medium.onnx",
              downloadable: true,
              installed: false,
              slot: "fr_FR-upmc-medium",
              language: "fr_FR",
            },
            {
              path: "fr/fr_FR/tom/medium/fr_FR-tom-medium.onnx",
              downloadable: true,
              installed: false,
              slot: "fr_FR-tom-medium",
              language: "fr_FR",
            },
          ],
          { exhaustive: true }
        );
      }
      return piperPage(
        [
          {
            path: "fr/fr_FR/siwis/medium/fr_FR-siwis-medium.onnx",
            downloadable: true,
            installed: false,
            slot: "fr_FR-siwis-medium",
            language: "fr_FR",
            revision: null,
          },
          {
            path: "fr/fr_FR/upmc/medium/fr_FR-upmc-medium.onnx",
            downloadable: true,
            installed: false,
            slot: "fr_FR-upmc-medium",
            language: "fr_FR",
          },
        ],
        { exhaustive: false, nextCursor: "voice-2" }
      );
    },
    listHuggingFaceModelFiles: async (...args) => {
      calls.push(["list", ...args]);
      return { success: true, files: [] };
    },
    downloadHuggingFaceModelFile: async (...args) => {
      calls.push(["download", ...args]);
      return { success: true, model: "fr_FR-siwis-medium" };
    },
  };

  const { $, $$, doc } = await mount(t, { kind: "voice", testIdPrefix: "vp" });
  await click($('[data-testid="vp-open"]'));
  assert.deepEqual(calls[0], ["search", "voice", "", "trending"]);
  assert.equal($$('[data-testid="vp-files"] li[data-file-path]').length, 2);

  // Download the curated first voice before paginating.
  await click($$('[data-testid="vp-download"]')[0]);
  assert.deepEqual(calls.at(-1), [
    "download",
    "voice",
    { repo: "rhasspy/piper-voices", path: "fr/fr_FR/siwis/medium/fr_FR-siwis-medium.onnx" },
  ]);

  // The next page is accessible from the open details on narrow windows.
  const moreVoices = $('[data-testid="vp-files"] [data-testid="vp-load-more"]');
  assert.ok(moreVoices);
  await click(moreVoices);
  assert.deepEqual(
    calls.at(-1),
    ["search", "voice", "", "trending", undefined, "voice-2"],
    "voice pagination passes cursor as 5th argument after undefined parameters"
  );
  assert.deepEqual(
    $$('[data-testid="vp-repos"] button[data-repo]').map((b) => b.getAttribute("data-repo")),
    ["rhasspy/piper-voices"],
    "repeated Piper repo stays deduplicated"
  );
  const paths = $$('[data-testid="vp-files"] li[data-file-path]').map((li) =>
    li.getAttribute("data-file-path")
  );
  assert.deepEqual(
    paths,
    [
      "fr/fr_FR/siwis/medium/fr_FR-siwis-medium.onnx",
      "fr/fr_FR/upmc/medium/fr_FR-upmc-medium.onnx",
      "fr/fr_FR/tom/medium/fr_FR-tom-medium.onnx",
    ],
    "open listing merges and deduplicates voice files in order"
  );
  assert.match(
    $('[data-testid="vp-files"] li[data-file-path="fr/fr_FR/siwis/medium/fr_FR-siwis-medium.onnx"]')
      .textContent,
    /Installed/,
    "already-installed state survives repeated Piper file merge"
  );
  assert.equal($('[data-testid="vp-load-more"]'), null);
  assert.equal(
    doc.activeElement,
    $(
      '[data-testid="vp-files"] li[data-file-path="fr/fr_FR/tom/medium/fr_FR-tom-medium.onnx"] button'
    ),
    "focus moves to the newly appended voice action when pagination finishes"
  );

  // Going back and reopening Piper reuses the merged cached listing without another list RPC.
  await click($('[data-testid="vp-back"]'));
  await click($('[data-testid="vp-repos"] button[data-repo="rhasspy/piper-voices"]'));
  assert.equal(calls.filter((c) => c[0] === "list").length, 0);
  assert.equal($$('[data-testid="vp-files"] li[data-file-path]').length, 3);
});

test("persistent download progress: hydrates on mount, updates closed card & dialog, ignores other kinds, reconciles while closed", async (t) => {
  const listeners = new Set();
  const emitState = (state) =>
    ui.act(() => {
      for (const listener of [...listeners]) listener({}, state);
    });

  let activeJob = {
    kind: "language",
    repo: "org/one-variant",
    path: "sub/one-Q4_K_M.gguf",
    percentage: null,
  };
  let searchCalls = 0;
  happyWindow.electronAPI = {
    searchHuggingFaceModels: async () => {
      searchCalls += 1;
      return {
        success: true,
        repos: [
          {
            id: "org/one-variant",
            parameters: 2e9,
            listing: {
              success: true,
              repo: "org/one-variant",
              files: [{ path: "sub/one-Q4_K_M.gguf", downloadable: true, installed: false }],
            },
          },
          {
            id: "org/other",
            parameters: 4e9,
            listing: {
              success: true,
              repo: "org/other",
              files: [{ path: "other.gguf", downloadable: true, installed: false }],
            },
          },
        ],
      };
    },
    listHuggingFaceModelFiles: async () => ({ success: true, files: [] }),
    downloadHuggingFaceModelFile: async () => ({ success: false }),
    getHuggingFaceDownload: async (kind) => (kind === "language" ? activeJob : null),
    onHuggingFaceDownloadState: (callback) => {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
  };

  let changed = 0;
  const onChanged = () => changed++;
  happyWindow.addEventListener(LOCAL_MODELS_CHANGED_EVENT, onChanged);
  t.after(() => happyWindow.removeEventListener(LOCAL_MODELS_CHANGED_EVENT, onChanged));
  const installed = [];

  const { $, $$ } = await mount(t, {
    kind: "language",
    testIdPrefix: "dl",
    onInstalled: (id) => installed.push(id),
  });
  await ui.settle();

  // Closed card shows indeterminate global progress bar hydrated from getHuggingFaceDownload.
  const cardBar = $('[data-testid="dl-browser"] [role="progressbar"]');
  assert.ok(cardBar, "closed card shows global progress bar while download is active");
  assert.equal(cardBar.getAttribute("aria-valuenow"), null, "null percentage is indeterminate");
  assert.match(cardBar.getAttribute("aria-label"), /one-Q4_K_M\.gguf/);
  assert.match($('[data-testid="dl-download-progress"]').textContent, /Downloading…/);

  // Events for a different kind are ignored.
  await emitState({
    kind: "voice",
    job: { kind: "voice", repo: "rhasspy/piper-voices", path: "v.onnx", percentage: 99 },
  });
  assert.equal(
    $('[data-testid="dl-browser"] [role="progressbar"]').getAttribute("aria-valuenow"),
    null
  );

  // Live percentage updates update the closed card progress bar.
  activeJob = { ...activeJob, percentage: 42 };
  await emitState({ kind: "language", job: activeJob });
  assert.equal(
    $('[data-testid="dl-browser"] [role="progressbar"]').getAttribute("aria-valuenow"),
    "42"
  );
  assert.match($('[data-testid="dl-download-progress"]').textContent, /42%/);

  // Opening the dialog moves the global progress bar into the dialog and reflects active row state.
  await click($('[data-testid="dl-open"]'));
  assert.equal(searchCalls, 1);
  assert.equal($$('[role="progressbar"]').length, 1, "only the dialog progress bar is active");
  const dialogBar = $('[role="dialog"] [role="progressbar"]');
  assert.ok(dialogBar);
  assert.equal(dialogBar.getAttribute("aria-valuenow"), "42");
  assert.match($('[data-testid="dl-repo-progress"]').textContent, /42%/);
  assert.equal($('[data-testid="dl-repo-download"]'), null);

  await click($('[data-testid="dl-repos"] button[data-repo="org/other"]'));
  assert.equal($('[data-testid="dl-download"]').disabled, true);

  // Closing the dialog brings the global progress bar back to the closed card.
  await ui.press($('[role="dialog"]'), "Escape");
  await ui.settle();
  assert.equal($('[role="dialog"]'), null);
  assert.equal(
    $('[data-testid="dl-browser"] [role="progressbar"]').getAttribute("aria-valuenow"),
    "42"
  );

  // Completion broadcast while closed reconciles cached rows and notifies callbacks once.
  const finishedJob = { ...activeJob, percentage: 100 };
  activeJob = null;
  await emitState({
    kind: "language",
    job: null,
    finished: {
      job: finishedJob,
      result: { success: true, model: "one-Q4_K_M.gguf" },
    },
  });
  assert.equal($('[role="progressbar"]'), null, "progress bar clears on completion");
  assert.deepEqual(installed, ["one-Q4_K_M.gguf"]);
  assert.equal(changed, 1);

  // Reopening the dialog reuses cached repos, already reconciled to Installed.
  await click($('[data-testid="dl-open"]'));
  assert.equal(searchCalls, 1, "reopening reuses cached search results");
  assert.ok(
    $('[data-testid="dl-repo-installed"]'),
    "completion while closed reconciled cached repo row to Installed"
  );
  assert.equal($('[data-testid="dl-download"]').disabled, false);
  assert.match($('[role="dialog"] [role="status"]').textContent, /one-Q4_K_M\.gguf/);

  // Stale getHuggingFaceDownload resolution must not overwrite a newer live state event.
  let resolveHydrate;
  happyWindow.electronAPI = {
    ...happyWindow.electronAPI,
    getHuggingFaceDownload: () =>
      new Promise((resolve) => {
        resolveHydrate = resolve;
      }),
  };
  const second = await mount(t, { kind: "language", testIdPrefix: "dl2" });
  await emitState({
    kind: "language",
    job: { kind: "language", repo: "org/one-variant", path: "sub/one-Q4_K_M.gguf", percentage: 75 },
  });
  await ui.act(() =>
    resolveHydrate({
      kind: "language",
      repo: "org/one-variant",
      path: "sub/one-Q4_K_M.gguf",
      percentage: 15,
    })
  );
  await ui.settle();
  assert.equal(
    second.$('[data-testid="dl2-browser"] [role="progressbar"]').getAttribute("aria-valuenow"),
    "75",
    "stale hydration snapshot cannot overwrite a fresher broadcast state"
  );
});

test("persistent download deduplication: avoids duplicate callbacks in both broadcast-first and promise-first orders", async (t) => {
  const listeners = new Set();
  const emitState = (state) =>
    ui.act(() => {
      for (const listener of [...listeners]) listener({}, state);
    });
  let resolveDownload = null;
  happyWindow.electronAPI = {
    searchHuggingFaceModels: async () => ({
      success: true,
      repos: [
        {
          id: "org/multi",
          listing: {
            success: true,
            repo: "org/multi",
            files: [
              { path: "a.gguf", downloadable: true, installed: false },
              { path: "b.gguf", downloadable: true, installed: false },
              { path: "c.gguf", downloadable: true, installed: false },
            ],
          },
        },
      ],
    }),
    listHuggingFaceModelFiles: async () => ({ success: true, files: [] }),
    downloadHuggingFaceModelFile: () =>
      new Promise((resolve) => {
        resolveDownload = resolve;
      }),
    getHuggingFaceDownload: async () => null,
    onHuggingFaceDownloadState: (callback) => {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
  };

  let changed = 0;
  const onChanged = () => changed++;
  happyWindow.addEventListener(LOCAL_MODELS_CHANGED_EVENT, onChanged);
  t.after(() => happyWindow.removeEventListener(LOCAL_MODELS_CHANGED_EVENT, onChanged));
  const installed = [];

  const { $, $$ } = await mount(t, {
    kind: "language",
    testIdPrefix: "dd",
    onInstalled: (id) => installed.push(id),
  });
  await click($('[data-testid="dd-open"]'));
  await click($('[data-testid="dd-repos"] button[data-repo="org/multi"]'));

  // Order 1: broadcast finished arrives BEFORE the download promise resolves.
  await click($$('[data-testid="dd-download"]')[0]);
  const jobA = { kind: "language", repo: "org/multi", path: "a.gguf", percentage: 55 };
  await emitState({ kind: "language", job: jobA });
  assert.equal($('[role="dialog"] [role="progressbar"]').getAttribute("aria-valuenow"), "55");
  const resultA = { success: true, model: "a.gguf" };
  await emitState({
    kind: "language",
    job: null,
    finished: { job: { ...jobA, percentage: 100 }, result: resultA },
  });
  assert.deepEqual(installed, ["a.gguf"]);
  assert.equal(changed, 1);
  await ui.act(() => resolveDownload(resultA));
  await ui.settle();
  assert.deepEqual(installed, ["a.gguf"], "promise resolution does not fire onInstalled twice");
  assert.equal(changed, 1, "promise resolution does not dispatch models-changed twice");

  // Order 2: download promise resolves BEFORE broadcast finished arrives.
  await click($$('[data-testid="dd-download"]')[0]); // b.gguf is now the first remaining downloadable
  const jobB = { kind: "language", repo: "org/multi", path: "b.gguf", percentage: 80 };
  await emitState({ kind: "language", job: jobB });
  const resultB = { success: true, model: "b.gguf" };
  await ui.act(() => resolveDownload(resultB));
  await ui.settle();
  assert.deepEqual(installed, ["a.gguf", "b.gguf"]);
  assert.equal(changed, 2);
  await emitState({
    kind: "language",
    job: null,
    finished: { job: { ...jobB, percentage: 100 }, result: resultB },
  });
  assert.deepEqual(
    installed,
    ["a.gguf", "b.gguf"],
    "trailing broadcast does not fire onInstalled twice"
  );
  assert.equal(changed, 2, "trailing broadcast does not dispatch models-changed twice");

  // Retry after failure/cancellation of the same file still reports the subsequent success once.
  await click($$('[data-testid="dd-download"]')[0]); // c.gguf
  const jobC = { kind: "language", repo: "org/multi", path: "c.gguf", percentage: 10 };
  await emitState({ kind: "language", job: jobC });
  const cancelledC = { success: false, code: "DOWNLOAD_CANCELLED" };
  await ui.act(() => resolveDownload(cancelledC));
  await ui.settle();
  await emitState({ kind: "language", job: null, finished: { job: jobC, result: cancelledC } });
  assert.ok($('[role="dialog"] [role="alert"]'));
  assert.equal(installed.length, 2);

  await click($$('[data-testid="dd-download"]')[0]); // retry c.gguf
  const resultC = { success: true, model: "c.gguf" };
  await emitState({
    kind: "language",
    job: null,
    finished: { job: { ...jobC, percentage: 100 }, result: resultC },
  });
  await ui.act(() => resolveDownload(resultC));
  await ui.settle();
  assert.deepEqual(installed, ["a.gguf", "b.gguf", "c.gguf"]);
  assert.equal(changed, 3);
});

test("legacy Whisper progress: renders global progress bar in dialog and closed card via onWhisperDownloadProgress", async (t) => {
  let progressListener = null;
  let resolveDownload = null;
  let cancelled = 0;
  happyWindow.electronAPI = {
    searchHuggingFaceWhisper: async () => ({
      success: true,
      repos: [{ id: "ggerganov/whisper.cpp", trusted: true }],
    }),
    listHuggingFaceWhisperFiles: async (repo) => ({
      success: true,
      repo,
      files: [{ path: "ggml-base.bin", slot: "base", downloadable: true, installed: false }],
    }),
    downloadHuggingFaceWhisperFile: () =>
      new Promise((resolve) => {
        resolveDownload = resolve;
      }),
    onWhisperDownloadProgress: (callback) => {
      progressListener = callback;
      return () => {
        progressListener = null;
      };
    },
    cancelWhisperDownload: async () => {
      cancelled += 1;
    },
  };

  const { $ } = await mount(t);
  await click($('[data-testid="hf-whisper-open"]'));
  await click($('[data-testid="hf-whisper-repos"] button'));
  await click($('[data-testid="hf-whisper-download"]'));

  await ui.act(() => progressListener?.({}, { type: "progress", percentage: 64 }));
  assert.equal(
    $('[role="dialog"] [role="progressbar"]').getAttribute("aria-valuenow"),
    "64",
    "dialog shows legacy Whisper global progress bar"
  );

  await ui.press($('[role="dialog"]'), "Escape");
  await ui.settle();
  assert.equal($('[role="dialog"]'), null);
  assert.equal(
    $('[data-testid="hf-whisper-browser"] [role="progressbar"]').getAttribute("aria-valuenow"),
    "64",
    "closed card shows legacy Whisper global progress bar"
  );

  await click($('[data-testid="hf-whisper-download-cancel"]'));
  assert.equal(cancelled, 1, "global progress bar cancel invokes cancelWhisperDownload");

  await ui.act(() => resolveDownload({ success: true, model: "base", fileName: "ggml-base.bin" }));
  await ui.settle();
  assert.equal($('[role="progressbar"]'), null);
});

test("an installed Hub language model can be removed after confirmation", async (t) => {
  const calls = [];
  const repo = "org/model";
  const file = {
    path: "one.gguf",
    slot: "one-verified.gguf",
    downloadable: true,
    installed: true,
  };
  happyWindow.electronAPI = {
    searchHuggingFaceModels: async () => ({
      success: true,
      repos: [{ id: repo, listing: { success: true, repo, files: [file] } }],
    }),
    listHuggingFaceModelFiles: async () => ({ success: false }),
    downloadHuggingFaceModelFile: async () => ({ success: false }),
    modelDelete: async (id) => {
      calls.push(id);
      return { success: true };
    },
  };
  const { $, $$ } = await mount(t, { kind: "language" });
  await click($('[data-testid="hf-language-open"]'));
  await click($('[data-testid="hf-language-repos"] button[data-repo]'));
  await click($('[aria-label="Remove one.gguf"]'));
  assert.deepEqual(calls, []);
  await click(
    $$('[role="dialog"] button').find((button) => button.textContent.trim() === "Delete")
  );
  assert.deepEqual(calls, ["imported:one-verified.gguf"]);
  assert.ok($('[data-testid="hf-language-download"]'));
});

async function localChange(name = LOCAL_MODELS_CHANGED_EVENT) {
  await ui.act(() => happyWindow.dispatchEvent(new happyWindow.Event(name)));
  await ui.settle();
}

test("reopening the Hub and local inventory events reconcile installed files without repeating the search", async (t) => {
  const repo = "org/model";
  const file = {
    path: "one.gguf",
    slot: "one-verified.gguf",
    downloadable: true,
    installed: true,
  };
  let searches = 0;
  let models = [];
  happyWindow.electronAPI = {
    searchHuggingFaceModels: async () => {
      searches += 1;
      return {
        success: true,
        repos: [{ id: repo, listing: { success: true, repo, files: [file] } }],
      };
    },
    listHuggingFaceModelFiles: async () => ({ success: false }),
    downloadHuggingFaceModelFile: async () => ({ success: false }),
    modelDelete: async () => ({ success: true }),
    modelGetAll: async () => models,
  };
  const { $ } = await mount(t, { kind: "language" });
  await click($('[data-testid="hf-language-open"]'));
  await click($('[data-testid="hf-language-repos"] button[data-repo]'));
  assert.ok($('[aria-label="Remove one.gguf"]'));
  await ui.press($('[role="dialog"]'), "Escape");
  await ui.settle();

  // An external removal while the dialog was closed must also clear the cached details.
  await click($('[data-testid="hf-language-open"]'));
  assert.equal($('[data-testid="hf-language-repo-installed"]'), null);
  assert.equal($('[aria-label="Remove one.gguf"]'), null);
  assert.ok($('[data-testid="hf-language-download"]'));

  models = [{ id: "imported:one-verified.gguf", isDownloaded: true }];
  await localChange();
  assert.ok($('[data-testid="hf-language-repo-installed"]'));
  assert.ok($('[aria-label="Remove one.gguf"]'));
  models = [];
  await localChange("openwhispr-models-cleared");
  assert.equal($('[data-testid="hf-language-repo-installed"]'), null);
  assert.ok($('[data-testid="hf-language-download"]'));
  assert.equal(searches, 1);
});

test("translator reinstall keeps progress, ignores late inventory and only removes the new slot", async (t) => {
  const repo = "org/model";
  const legacy = "one.gguf";
  const slot = "one-123456abcdef.gguf";
  const file = {
    path: legacy,
    slot: legacy,
    downloadSlot: slot,
    legacyIdentity: "old-file",
    downloadable: true,
    installed: true,
  };
  const removed = [];
  const transfer = Promise.withResolvers();
  let inventory = {
    data: { translation: [{ id: legacy, installed: true, fileIdentity: "old-file" }] },
  };
  happyWindow.electronAPI = {
    searchHuggingFaceModels: async () => ({
      success: true,
      repos: [{ id: repo, listing: { success: true, repo, files: [file] } }],
    }),
    listHuggingFaceModelFiles: async () => ({ success: false }),
    downloadHuggingFaceModelFile: () => transfer.promise,
    accessibilityAction: async (action, ...args) => {
      if (action === "models") return inventory;
      removed.push([action, ...args]);
      return { data: { removed: true } };
    },
  };
  const { $, $$ } = await mount(t, { kind: "translation" });
  await click($('[data-testid="hf-translation-open"]'));
  await click($('[data-testid="hf-translation-repos"] button[data-repo]'));
  assert.ok($('[aria-label="Remove one.gguf"]'));
  await localChange();
  assert.ok($('[aria-label="Remove one.gguf"]'));
  inventory = {
    data: { translation: [{ id: legacy, installed: true, fileIdentity: "replacement" }] },
  };
  await localChange();
  assert.ok(
    $('[data-testid="hf-translation-download"]'),
    "a different import reused the legacy name"
  );

  await click($('[data-testid="hf-translation-download"]'));
  inventory = { data: { translation: [{ id: slot, installed: true }] } };
  await localChange();
  assert.ok($('[data-testid="hf-translation-progress"]'));
  assert.ok($('[data-testid="hf-translation-repo-progress"]'));
  assert.equal($('[aria-label="Remove one.gguf"]'), null);
  const stale = Promise.withResolvers();
  inventory = stale.promise;
  await localChange();
  await ui.act(() => transfer.resolve({ success: true, model: slot, fileName: slot }));
  await ui.settle();
  await ui.act(() => stale.resolve({ data: { translation: [] } }));
  await ui.settle();
  assert.ok($('[data-testid="hf-translation-repo-installed"]'));
  await click($('[aria-label="Remove one.gguf"]'));
  await click(
    $$('[role="dialog"] button').find((button) => button.textContent.trim() === "Delete")
  );
  assert.deepEqual(removed, [["model", "translation", "remove", slot]]);
  assert.ok($('[data-testid="hf-translation-download"]'));
});

for (const [kind, slot, path] of [
  ["whisper", "base", "ggml-base.bin"],
  ["voice", "fr_FR-test-medium", "fr/fr_FR/test/medium/fr_FR-test-medium.onnx"],
]) {
  test(
    kind + ": a local download or removal updates the open repository and the results",
    async (t) => {
      const repo = "org/model";
      const file = { path, slot, downloadable: true, installed: false };
      let installed = true;
      happyWindow.electronAPI = {
        searchHuggingFaceModels: async () => ({
          success: true,
          repos: [{ id: repo, listing: { success: true, repo, files: [file] } }],
        }),
        listHuggingFaceModelFiles: async () => ({ success: false }),
        downloadHuggingFaceModelFile: async () => ({ success: false }),
        listWhisperModels: async () => ({
          success: true,
          models: [{ model: slot, downloaded: installed }],
        }),
        accessibilityAction: async () => ({ data: { voices: [{ id: slot, installed }] } }),
      };
      const { $ } = await mount(t, { kind, testIdPrefix: "hub" });
      await click($('[data-testid="hub-open"]'));
      await click($('[data-testid="hub-repos"] button[data-repo]'));
      assert.ok($('[data-testid="hub-download"]'));
      await localChange();
      assert.ok($('[data-testid="hub-repo-installed"]'));
      assert.equal($('[data-testid="hub-download"]'), null);
      installed = false;
      await localChange();
      assert.equal($('[data-testid="hub-repo-installed"]'), null);
      assert.ok($('[data-testid="hub-download"]'));
    }
  );
}
