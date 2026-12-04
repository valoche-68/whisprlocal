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

const noop = () => {};

function settle() {
  return React.act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

async function createPickerServer(t) {
  return createRendererServer(t, {
    cachePrefix: "openwhispr-whisper-import-picker-",
    resolveAlias: { "@": path.resolve(__dirname, "../../src") },
    mockModules: {
      "react-i18next": `export function useTranslation() {
        return {
          t(key, opts) {
            let text = opts && typeof opts === "object" && opts.defaultValue ? opts.defaultValue : key;
            if (opts && typeof opts === "object") {
              for (const [k, v] of Object.entries(opts)) {
                if (k === "defaultValue") continue;
                text = text.replaceAll("{{" + k + "}}", String(v));
              }
            }
            return text;
          }
        };
      }`,
    },
  });
}

test("Whisper local settings picker shows GGML .bin import UI with GGUF-unsupported explanation and hides it on non-Whisper tabs", async (t) => {
  installBrowserGlobals(t, {
    window: { location: { search: "" }, electronAPI: { getPlatform: () => "linux" } },
  });
  const vite = await createPickerServer(t);
  const { default: Picker } = await vite.ssrLoadModule("/components/TranscriptionModelPicker.tsx");
  const { ToastProvider } = await vite.ssrLoadModule("/components/ui/Toast.tsx");

  const whisperMarkup = renderToStaticMarkup(
    React.createElement(
      ToastProvider,
      null,
      React.createElement(Picker, {
        selectedCloudProvider: "openai",
        onCloudProviderSelect: noop,
        selectedCloudModel: "",
        onCloudModelSelect: noop,
        selectedLocalProvider: "whisper",
        selectedLocalModel: "base",
        useLocalWhisper: true,
        mode: "local",
        variant: "settings",
        onLocalModelSelect: noop,
        onModeChange: noop,
      })
    )
  );
  assert.match(whisperMarkup, /data-testid="whisper-ggml-import"/);
  assert.match(whisperMarkup, /data-testid="whisper-import-button"/);
  assert.match(whisperMarkup, /GGML \(\.bin\)/);
  assert.match(whisperMarkup, /GGUF/);
  // No size/variant dropdown: the main process reads the model from the file's header.
  const importSection = whisperMarkup.slice(whisperMarkup.indexOf('data-testid="whisper-ggml-import"'));
  assert.doesNotMatch(importSection.slice(0, 4000), /role="combobox"|Detect from filename|Auto-detect/);

  const nvidiaMarkup = renderToStaticMarkup(
    React.createElement(
      ToastProvider,
      null,
      React.createElement(Picker, {
        selectedCloudProvider: "openai",
        onCloudProviderSelect: noop,
        selectedCloudModel: "",
        onCloudModelSelect: noop,
        selectedLocalProvider: "nvidia",
        selectedLocalModel: "parakeet-tdt-0.6b-v3",
        useLocalWhisper: true,
        mode: "local",
        variant: "settings",
        onLocalModelSelect: noop,
        onModeChange: noop,
      })
    )
  );
  assert.doesNotMatch(nvidiaMarkup, /data-testid="whisper-ggml-import"/);
});

test("importing a Whisper .bin refreshes mounted pickers via LOCAL_MODELS_CHANGED_EVENT and keeps the current selected model", async (t) => {
  const happyWindow = await installHappyDom(t);
  const vite = await createPickerServer(t);

  let whisperInventory = [
    { model: "tiny", downloaded: false, size_mb: 75 },
    { model: "base", downloaded: true, size_mb: 142 },
    { model: "small", downloaded: false, size_mb: 466 },
  ];
  const importCalls = [];
  const selectedCalls = [];
  let listCalls = 0;

  happyWindow.electronAPI = {
    getPlatform: () => "linux",
    checkParakeetInstallation: async () => ({ supported: true }),
    listParakeetModels: async () => ({ success: true, models: [] }),
    listWhisperModels: async () => {
      listCalls++;
      return { success: true, models: whisperInventory.map((m) => ({ ...m })) };
    },
    importWhisperModel: async (size) => {
      importCalls.push(size);
      whisperInventory = whisperInventory.map((m) =>
        m.model === "small" ? { ...m, downloaded: true } : m
      );
      return { success: true, model: "small", fileName: "ggml-small.bin" };
    },
    onWhisperDownloadProgress: () => noop,
    onParakeetDownloadProgress: () => noop,
    getCudaWhisperStatus: async () => ({ downloaded: false, downloading: false }),
    getVulkanWhisperStatus: async () => ({ downloaded: false, downloading: false }),
    onWhisperGpuStatusChanged: () => noop,
    onCudaFallbackNotification: () => noop,
    onGpuFallbackNotification: () => noop,
  };

  const { default: Picker } = await vite.ssrLoadModule("/components/TranscriptionModelPicker.tsx");
  const { ToastContext } = await vite.ssrLoadModule("/components/ui/useToast.ts");
  const { LOCAL_MODELS_CHANGED_EVENT } = await vite.ssrLoadModule("/hooks/useModelDownload.ts");

  let changedEvents = 0;
  const onChanged = () => {
    changedEvents++;
  };
  happyWindow.addEventListener(LOCAL_MODELS_CHANGED_EVENT, onChanged);
  t.after(() => happyWindow.removeEventListener(LOCAL_MODELS_CHANGED_EVENT, onChanged));

  const container = happyWindow.document.createElement("div");
  happyWindow.document.body.appendChild(container);
  const root = createRoot(container);

  try {
    await React.act(async () => {
      root.render(
        React.createElement(
          ToastContext.Provider,
          { value: { toast: noop } },
          React.createElement(
            "div",
            { "data-testid": "dictation-panel" },
            React.createElement(Picker, {
              transcriptionContext: "dictation",
              selectedCloudProvider: "openai",
              onCloudProviderSelect: noop,
              selectedCloudModel: "",
              onCloudModelSelect: noop,
              selectedLocalProvider: "whisper",
              selectedLocalModel: "base",
              useLocalWhisper: true,
              mode: "local",
              variant: "settings",
              onLocalModelSelect: (id, provider) => selectedCalls.push(["dictation", id, provider]),
              onModeChange: noop,
            })
          ),
          React.createElement(
            "div",
            { "data-testid": "upload-panel" },
            React.createElement(Picker, {
              transcriptionContext: "upload",
              selectedCloudProvider: "openai",
              onCloudProviderSelect: noop,
              selectedCloudModel: "",
              onCloudModelSelect: noop,
              selectedLocalProvider: "whisper",
              selectedLocalModel: "base",
              useLocalWhisper: true,
              mode: "local",
              variant: "settings",
              onLocalModelSelect: (id, provider) => selectedCalls.push(["upload", id, provider]),
              onModeChange: noop,
            })
          )
        )
      );
    });
    await settle();

    const dictationPanel = container.querySelector('[data-testid="dictation-panel"]');
    const uploadPanel = container.querySelector('[data-testid="upload-panel"]');
    assert.ok(dictationPanel);
    assert.ok(uploadPanel);

    const countDownloadButtons = (panel) => panel.querySelectorAll('[data-icon="download"]').length;
    // Before import: tiny and small are undownloaded (2 download icons)
    assert.equal(countDownloadButtons(dictationPanel), 2);
    assert.equal(countDownloadButtons(uploadPanel), 2);

    const importSection = dictationPanel.querySelector('[data-testid="whisper-ggml-import"]');
    assert.ok(importSection);
    const importButton = importSection.querySelector('[data-testid="whisper-import-button"]');
    assert.ok(importButton);

    const listCallsBefore = listCalls;
    await React.act(async () => {
      importButton.click();
    });
    await settle();

    assert.deepEqual(importCalls, [undefined]);
    assert.equal(changedEvents, 1);
    assert.ok(listCalls >= listCallsBefore + 2, "both dictation and upload pickers refreshed");
    assert.deepEqual(selectedCalls, [], "current selected model was preserved");

    // After import: only tiny remains undownloaded in BOTH panels
    assert.equal(countDownloadButtons(dictationPanel), 1);
    assert.equal(countDownloadButtons(uploadPanel), 1);

    const statusNode = importSection.querySelector('[role="status"]');
    assert.ok(statusNode);
    assert.match(statusNode.textContent, /ggml-small\.bin/);
  } finally {
    await React.act(async () => root.unmount());
  }
});

test("displays clear alerts for GGUF_UNSUPPORTED and ALREADY_INSTALLED import errors and clears on cancel", async (t) => {
  const happyWindow = await installHappyDom(t);
  const vite = await createPickerServer(t);

  let nextImportResult = { success: false, code: "GGUF_UNSUPPORTED", error: "GGUF unsupported" };
  happyWindow.electronAPI = {
    getPlatform: () => "linux",
    checkParakeetInstallation: async () => ({ supported: true }),
    listParakeetModels: async () => ({ success: true, models: [] }),
    listWhisperModels: async () => ({
      success: true,
      models: [{ model: "base", downloaded: true, size_mb: 142 }],
    }),
    importWhisperModel: async () => nextImportResult,
    onWhisperDownloadProgress: () => noop,
    onParakeetDownloadProgress: () => noop,
    getCudaWhisperStatus: async () => ({ downloaded: false, downloading: false }),
    getVulkanWhisperStatus: async () => ({ downloaded: false, downloading: false }),
    onWhisperGpuStatusChanged: () => noop,
    onCudaFallbackNotification: () => noop,
    onGpuFallbackNotification: () => noop,
  };

  const { default: Picker } = await vite.ssrLoadModule("/components/TranscriptionModelPicker.tsx");
  const { ToastContext } = await vite.ssrLoadModule("/components/ui/useToast.ts");

  const container = happyWindow.document.createElement("div");
  happyWindow.document.body.appendChild(container);
  const root = createRoot(container);

  try {
    await React.act(async () => {
      root.render(
        React.createElement(
          ToastContext.Provider,
          { value: { toast: noop } },
          React.createElement(Picker, {
            selectedCloudProvider: "openai",
            onCloudProviderSelect: noop,
            selectedCloudModel: "",
            onCloudModelSelect: noop,
            selectedLocalProvider: "whisper",
            selectedLocalModel: "base",
            useLocalWhisper: true,
            mode: "local",
            variant: "settings",
            onLocalModelSelect: noop,
            onModeChange: noop,
          })
        )
      );
    });
    await settle();

    const clickImport = async () => {
      const button = container.querySelector('[data-testid="whisper-import-button"]');
      assert.ok(button);
      await React.act(async () => {
        button.click();
      });
      await settle();
    };

    await clickImport();
    const ggufAlert = container.querySelector('[data-testid="whisper-ggml-import"] [role="alert"]');
    assert.ok(ggufAlert);
    assert.match(ggufAlert.textContent, /GGUF/);

    nextImportResult = { success: false, code: "ALREADY_INSTALLED", error: "Already installed" };
    await clickImport();
    const installedAlert = container.querySelector(
      '[data-testid="whisper-ggml-import"] [role="alert"]'
    );
    assert.ok(installedAlert);
    assert.notEqual(installedAlert.textContent, ggufAlert.textContent);
    assert.ok(installedAlert.textContent.trim().length > 0);

    nextImportResult = { success: false, canceled: true };
    await clickImport();
    assert.equal(
      container.querySelector('[data-testid="whisper-ggml-import"] [role="alert"]'),
      null
    );
  } finally {
    await React.act(async () => root.unmount());
  }
});
