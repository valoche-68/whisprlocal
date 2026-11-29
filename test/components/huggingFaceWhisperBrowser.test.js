const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const path = require("node:path");
const { renderToStaticMarkup } = require("react-dom/server");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHappyDom,
} = require("../lib/rendererTestHarness");

function settle() {
  return React.act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

function createServer(t) {
  return createRendererServer(t, {
    cachePrefix: "openwhispr-hf-whisper-browser-",
    resolveAlias: { "@": path.resolve(__dirname, "../../src") },
    mockModules: {
      "react-i18next": `export function useTranslation() {
        return { t(key, opts) {
          let text = opts && opts.defaultValue ? opts.defaultValue : key;
          for (const [k, v] of Object.entries(opts || {})) if (k !== "defaultValue") text = text.replaceAll("{{" + k + "}}", String(v));
          return text;
        } };
      }`,
    },
  });
}

test("renders nothing when the Hub bridge is unavailable", async (t) => {
  installBrowserGlobals(t, { window: { location: { search: "" }, electronAPI: {} } });
  const vite = await createServer(t);
  const { default: Browser } = await vite.ssrLoadModule(
    "/components/HuggingFaceWhisperBrowser.tsx"
  );
  assert.equal(renderToStaticMarkup(React.createElement(Browser)), "");
});

test("search → repo → download installs through main and never changes selection", async (t) => {
  const happyWindow = await installHappyDom(t);
  const vite = await createServer(t);
  const calls = [];
  happyWindow.electronAPI = {
    searchHuggingFaceWhisper: async (q) => {
      calls.push(["search", q]);
      return {
        success: true,
        repos: [
          {
            id: "ggerganov/whisper.cpp",
            trusted: true,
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
        revision: "c".repeat(40),
        trusted: true,
        url: "https://huggingface.co/" + repo,
        ggufCount: 2,
        files: [
          {
            path: "ggml-small.bin",
            sizeBytes: 487601967,
            sha256: "b".repeat(64),
            slot: "small",
            installed: false,
            downloadable: true,
            reason: null,
          },
          {
            path: "ggml-small.en.bin",
            sizeBytes: 487614201,
            sha256: "b".repeat(64),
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
  const { default: Browser } = await vite.ssrLoadModule(
    "/components/HuggingFaceWhisperBrowser.tsx"
  );
  const { LOCAL_MODELS_CHANGED_EVENT } = await vite.ssrLoadModule("/hooks/useModelDownload.ts");
  let changed = 0;
  const onChanged = () => changed++;
  happyWindow.addEventListener(LOCAL_MODELS_CHANGED_EVENT, onChanged);
  t.after(() => happyWindow.removeEventListener(LOCAL_MODELS_CHANGED_EVENT, onChanged));
  const installed = [];

  const container = happyWindow.document.createElement("div");
  happyWindow.document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await React.act(async () => {
      root.render(React.createElement(Browser, { onInstalled: (id) => installed.push(id) }));
    });
    await React.act(async () => {
      container.querySelector('[data-testid="hf-whisper-search"]').click();
    });
    await settle();
    const repoButton = container.querySelector('[data-testid="hf-whisper-repos"] button');
    assert.equal(repoButton.textContent, "ggerganov/whisper.cpp");
    await React.act(async () => repoButton.click());
    await settle();

    const files = container.querySelector('[data-testid="hf-whisper-files"]');
    // Copy comes from the locale files; check structure, not wording.
    assert.match(files.textContent, /ggml-small\.en\.bin/);
    assert.match(files.textContent, /GGUF/);
    const downloads = files.querySelectorAll('[data-testid="hf-whisper-download"]');
    assert.equal(downloads.length, 1, "only the supported file offers Download");
    await React.act(async () => downloads[0].click());
    await settle();

    assert.deepEqual(calls.at(-1), [
      "download",
      { repo: "ggerganov/whisper.cpp", path: "ggml-small.bin" },
    ]);
    assert.equal(changed, 1);
    assert.deepEqual(installed, ["small"]);
    assert.ok(container.querySelector('[role="status"]'));
    assert.equal(container.querySelector('[role="alert"]'), null);
  } finally {
    await React.act(async () => root.unmount());
  }
});
