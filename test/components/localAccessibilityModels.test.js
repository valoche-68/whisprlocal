const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const React = require("react");
const { createRendererServer } = require("../lib/rendererTestHarness");
const { ENGLISH_I18N_MOCK, installHappyDom, interactions, text } = require("../lib/happyDomDialog");

let AccessibilityModelPicker;
let LocalAccessibility;
let LOCAL_MODELS_CHANGED_EVENT;
let createRoot;
let happyWindow;
let vite;
let ui;

const DEFAULT_SETTINGS = {
  captionsEnabled: true,
  speechEnabled: true,
  recognition: "turbo",
  audioOutput: "",
  translator: "qwen3-1.7b-q8_0",
  voice: "fr_FR-siwis-medium",
  captionSource: "en",
  captionTarget: "fr",
  speechSource: "auto",
  speechTarget: "original",
  shortcut: "CommandOrControl+Shift+F9",
};

const DEFAULT_STATE = {
  captions: "idle",
  speech: "idle",
  lines: [],
  captionError: "",
  speechError: "",
};

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test.before(async (t) => {
  ({ happyWindow, createRoot } = await installHappyDom());
  ui = interactions(happyWindow);
  vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-local-accessibility-models-",
    resolveAlias: { "@": path.resolve(__dirname, "../../src") },
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `${ENGLISH_I18N_MOCK}\nexport const initReactI18next = { type: "3rdParty", init() {} };`,
    },
  });
  ({ AccessibilityModelPicker } = await vite.ssrLoadModule(
    "/components/LocalAccessibilityModels.tsx"
  ));
  ({ default: LocalAccessibility } = await vite.ssrLoadModule(
    "/components/LocalAccessibility.tsx"
  ));
  ({ LOCAL_MODELS_CHANGED_EVENT } = await vite.ssrLoadModule("/hooks/useModelDownload.ts"));
});

test.after(async () => {
  await happyWindow.happyDOM.close();
});

async function mount(t, element) {
  const container = happyWindow.document.createElement("div");
  happyWindow.document.body.appendChild(container);
  const root = createRoot(container);
  t.after(async () => {
    await React.act(async () => root.unmount());
    container.remove();
  });
  await React.act(async () => root.render(element));
  await ui.settle();
  return {
    container,
    doc: happyWindow.document,
    $: (selector) => container.querySelector(selector),
    $$: (selector) => [...container.querySelectorAll(selector)],
    rerender: async (nextElement) => {
      await React.act(async () => root.render(nextElement));
      await ui.settle();
    },
  };
}

function rowText(scope, modelId) {
  const row = scope.querySelector(`[data-model-id="${modelId}"]`);
  assert.ok(row, `row for ${modelId} exists`);
  return { row, content: text(row) };
}

function tabButtonWithName(scope, name) {
  return (
    [...scope.querySelectorAll("button[data-tab-button]")].find((btn) =>
      [...btn.querySelectorAll("span")].some((span) => text(span) === name)
    ) ?? null
  );
}

function activeBadges(scope) {
  return [...scope.querySelectorAll("span")].filter((el) => text(el) === "Active");
}

function downloadButtons(scope) {
  return [...scope.querySelectorAll("button")].filter((btn) => text(btn) === "Download");
}

function deleteButton(scope) {
  return scope.querySelector('button[aria-label="Delete"]');
}

test("AccessibilityModelPicker: saved-but-absent catalog model never shows Active and Download together across recognition, translation and voice", async (t) => {
  const cases = [
    {
      kind: "recognition",
      title: "Speech recognition model",
      selectedId: "turbo",
      selectedLabel: "Whisper Large v3 Turbo",
      otherInstalledId: "base",
      switchTab: "NVIDIA",
      models: [
        {
          id: "base",
          label: "Whisper Base",
          provider: "Whisper",
          sizeBytes: 142_000_000,
          installed: true,
          shared: true,
        },
        {
          id: "turbo",
          label: "Whisper Large v3 Turbo",
          provider: "Whisper",
          sizeBytes: 1_600_000_000,
          recommended: true,
          installed: false,
          shared: true,
        },
        {
          id: "parakeet-tdt-0.6b-v3",
          label: "Parakeet TDT 0.6B v3",
          provider: "NVIDIA",
          sizeBytes: 600_000_000,
          recommended: true,
          installed: false,
          shared: true,
        },
      ],
    },
    {
      kind: "recognition",
      title: "Speech recognition model",
      selectedId: "parakeet-tdt-0.6b-v3",
      selectedLabel: "Parakeet TDT 0.6B v3",
      otherInstalledId: "nemotron-3.5-asr-streaming-0.6b",
      switchTab: "Whisper",
      models: [
        {
          id: "turbo",
          label: "Whisper Large v3 Turbo",
          provider: "Whisper",
          sizeBytes: 1_600_000_000,
          installed: true,
          shared: true,
        },
        {
          id: "parakeet-tdt-0.6b-v3",
          label: "Parakeet TDT 0.6B v3",
          provider: "NVIDIA",
          sizeBytes: 600_000_000,
          installed: false,
          shared: true,
        },
        {
          id: "nemotron-3.5-asr-streaming-0.6b",
          label: "Nemotron 3.5 ASR",
          provider: "NVIDIA",
          sizeBytes: 600_000_000,
          installed: true,
          shared: true,
        },
      ],
    },
    {
      kind: "translation",
      title: "Translation model",
      selectedId: "qwen3-1.7b-q8_0",
      selectedLabel: "Qwen3 1.7B Q8",
      otherInstalledId: "qwen3.5-2b-q4_k_m",
      switchTab: null,
      models: [
        {
          id: "qwen3-1.7b-q8_0",
          label: "Qwen3 1.7B Q8",
          language: "multi",
          sizeBytes: 1_800_000_000,
          recommended: true,
          installed: false,
          shared: true,
        },
        {
          id: "qwen3.5-2b-q4_k_m",
          label: "Qwen3.5 2B Q4",
          language: "multi",
          sizeBytes: 1_500_000_000,
          installed: true,
          shared: true,
        },
      ],
    },
    {
      kind: "voice",
      title: "Voice",
      selectedId: "fr_FR-siwis-medium",
      selectedLabel: "Siwis (français)",
      otherInstalledId: "fr_FR-upmc-medium",
      switchTab: "English",
      models: [
        {
          id: "fr_FR-siwis-medium",
          label: "Siwis (français)",
          language: "fr",
          sizeBytes: 63_200_000,
          installed: false,
        },
        {
          id: "fr_FR-upmc-medium",
          label: "UPMC (français)",
          language: "fr",
          sizeBytes: 61_000_000,
          installed: true,
        },
        {
          id: "en_GB-alba-medium",
          label: "Alba (English)",
          language: "en",
          sizeBytes: 63_200_000,
          installed: true,
        },
      ],
    },
  ];

  for (const fixture of cases) {
    const selectedCalls = [];
    const downloadCalls = [];
    const view = await mount(
      t,
      React.createElement(AccessibilityModelPicker, {
        kind: fixture.kind,
        title: fixture.title,
        models: fixture.models,
        selectedId: fixture.selectedId,
        pending: "",
        importLabel: "Import",
        onSelect: (id) => selectedCalls.push(id),
        onDownload: (id) => downloadCalls.push(id),
        onRemove: () => {},
        onImport: () => {},
      })
    );

    // No card may show Active while the saved preference is absent.
    assert.equal(activeBadges(view.container).length, 0, `${fixture.kind}:${fixture.selectedId}`);

    // The saved-but-absent row shows Download without Active.
    const { row: savedRow } = rowText(view.container, fixture.selectedId);
    assert.equal(savedRow.getAttribute("data-saved-preference"), "true");
    assert.equal(activeBadges(savedRow).length, 0);
    assert.equal(downloadButtons(savedRow).length, 1);
    assert.equal(deleteButton(savedRow), null);

    // Clear notice names the saved preference and states download is required.
    const notice = view.$(`[data-testid="accessibility-missing-${fixture.kind}"]`);
    assert.ok(notice, `missing-selection notice exists for ${fixture.kind}`);
    assert.equal(notice.getAttribute("role"), "status");
    const noticeCopy = text(notice);
    assert.ok(noticeCopy.includes(fixture.selectedLabel), `notice names ${fixture.selectedLabel}`);
    assert.match(noticeCopy, /requires download/i);
    assert.doesNotMatch(noticeCopy, /\bactive\b/i);

    // Clicking the absent card does not select it; clicking Download triggers onDownload.
    const cardRoot = savedRow.firstElementChild;
    await ui.click(cardRoot);
    assert.deepEqual(selectedCalls, []);
    await ui.click(downloadButtons(savedRow)[0]);
    assert.deepEqual(downloadCalls, [fixture.selectedId]);

    // Clicking a different installed model selects it.
    const { row: installedRow } = rowText(view.container, fixture.otherInstalledId);
    assert.equal(activeBadges(installedRow).length, 0);
    assert.equal(downloadButtons(installedRow).length, 0);
    assert.ok(deleteButton(installedRow));
    await ui.click(installedRow.firstElementChild);
    assert.deepEqual(selectedCalls, [fixture.otherInstalledId]);

    // Switching tabs keeps the missing-preference notice visible and never fabricates Active.
    if (fixture.switchTab) {
      const tabButton = tabButtonWithName(view.container, fixture.switchTab);
      assert.ok(tabButton, `tab ${fixture.switchTab} exists`);
      await ui.click(tabButton);
      assert.equal(activeBadges(view.container).length, 0);
      const noticeAfterTab = view.$(`[data-testid="accessibility-missing-${fixture.kind}"]`);
      assert.ok(noticeAfterTab);
      assert.ok(text(noticeAfterTab).includes(fixture.selectedLabel));
    }
  }
});

test("AccessibilityModelPicker: installed selected model shows Active and Delete without Download or missing notice", async (t) => {
  for (const [kind, model] of [
    [
      "recognition",
      { id: "turbo", label: "Whisper Large v3 Turbo", provider: "Whisper", installed: true },
    ],
    [
      "translation",
      { id: "qwen3-1.7b-q8_0", label: "Qwen3 1.7B Q8", language: "multi", installed: true },
    ],
    [
      "voice",
      { id: "fr_FR-siwis-medium", label: "Siwis (français)", language: "fr", installed: true },
    ],
  ]) {
    const view = await mount(
      t,
      React.createElement(AccessibilityModelPicker, {
        kind,
        title: kind,
        models: [model],
        selectedId: model.id,
        pending: "",
        importLabel: "Import",
        onSelect: () => {},
        onDownload: () => {},
        onRemove: () => {},
        onImport: () => {},
      })
    );

    const { row } = rowText(view.container, model.id);
    assert.equal(row.getAttribute("data-saved-preference"), null);
    assert.equal(activeBadges(row).length, 1);
    assert.equal(downloadButtons(row).length, 0);
    assert.ok(deleteButton(row));
    assert.equal(view.$(`[data-testid="accessibility-missing-${kind}"]`), null);
  }
});

test("AccessibilityModelPicker: removed imported/custom saved preference missing from catalog shows download-or-import notice and never Active", async (t) => {
  for (const [kind, selectedId, models] of [
    [
      "translation",
      "custom-translator.gguf",
      [{ id: "qwen3-1.7b-q8_0", label: "Qwen3 1.7B Q8", language: "multi", installed: true }],
    ],
    [
      "voice",
      "de_DE-thorsten-medium",
      [{ id: "fr_FR-siwis-medium", label: "Siwis (français)", language: "fr", installed: true }],
    ],
  ]) {
    const view = await mount(
      t,
      React.createElement(AccessibilityModelPicker, {
        kind,
        title: kind,
        models,
        selectedId,
        pending: "",
        importLabel: "Import",
        onSelect: () => {},
        onDownload: () => {},
        onRemove: () => {},
        onImport: () => {},
      })
    );

    assert.equal(activeBadges(view.container).length, 0);
    const notice = view.$(`[data-testid="accessibility-missing-${kind}"]`);
    assert.ok(notice);
    assert.ok(text(notice).includes(selectedId));
    assert.match(text(notice), /requires download or import/i);
  }
});

test("AccessibilityModelPicker: loading or unavailable inventory suppresses false missing-selection notices", async (t) => {
  const view = await mount(
    t,
    React.createElement(AccessibilityModelPicker, {
      kind: "recognition",
      title: "Speech recognition model",
      models: [],
      loading: true,
      selectedId: "turbo",
      pending: "",
      importLabel: "Import",
      onSelect: () => {},
      onDownload: () => {},
      onImport: () => {},
    })
  );

  assert.equal(view.$('[data-testid="accessibility-missing-recognition"]'), null);
  assert.match(text(view.container), /Loading/i);
  assert.doesNotMatch(text(view.container), /No models available/i);

  await view.rerender(
    React.createElement(AccessibilityModelPicker, {
      kind: "recognition",
      title: "Speech recognition model",
      models: [],
      loading: false,
      inventoryLoaded: false,
      selectedId: "turbo",
      pending: "",
      importLabel: "Import",
      onSelect: () => {},
      onDownload: () => {},
      onImport: () => {},
    })
  );

  assert.equal(view.$('[data-testid="accessibility-missing-recognition"]'), null);
  assert.doesNotMatch(text(view.container), /Loading/i);
  assert.doesNotMatch(text(view.container), /No models available/i);
});

test("LocalAccessibility (captions): keeps saved preferences intact and refreshes inventory across download, remove, LOCAL_MODELS_CHANGED_EVENT, openwhispr-models-cleared and focus", async (t) => {
  let inventory = {
    recognition: [
      {
        id: "base",
        label: "Whisper Base",
        provider: "Whisper",
        sizeBytes: 142_000_000,
        installed: true,
        shared: true,
      },
      {
        id: "turbo",
        label: "Whisper Large v3 Turbo",
        provider: "Whisper",
        sizeBytes: 1_600_000_000,
        recommended: true,
        installed: false,
        shared: true,
      },
      {
        id: "parakeet-tdt-0.6b-v3",
        label: "Parakeet TDT 0.6B v3",
        provider: "NVIDIA",
        sizeBytes: 600_000_000,
        installed: false,
        shared: true,
      },
    ],
    translation: [
      {
        id: "qwen3-1.7b-q8_0",
        label: "Qwen3 1.7B Q8",
        language: "multi",
        sizeBytes: 1_800_000_000,
        recommended: true,
        installed: false,
        shared: true,
      },
      {
        id: "qwen3.5-2b-q4_k_m",
        label: "Qwen3.5 2B Q4",
        language: "multi",
        sizeBytes: 1_500_000_000,
        installed: true,
        shared: true,
      },
    ],
    voices: [],
    audioOutputs: [],
    engine: { installed: true },
  };
  const settings = { ...DEFAULT_SETTINGS };
  const saveCalls = [];
  const modelActions = [];
  let modelsFetches = 0;
  const firstModelsDeferred = createDeferred();

  happyWindow.electronAPI = {
    accessibilityAction: async (action, ...args) => {
      if (action === "get") {
        return {
          data: { settings: { ...settings }, state: { ...DEFAULT_STATE }, shortcutAvailable: true },
        };
      }
      if (action === "models") {
        modelsFetches += 1;
        if (modelsFetches === 1) {
          return { data: await firstModelsDeferred.promise };
        }
        return { data: structuredClone(inventory) };
      }
      if (action === "save") {
        saveCalls.push(args[0]);
        Object.assign(settings, args[0]);
        return { data: { ...settings } };
      }
      if (action === "model") {
        const [kind, op, id] = args;
        modelActions.push([kind, op, id]);
        const list = inventory[kind === "voice" ? "voices" : kind];
        const target = list.find((m) => m.id === id);
        if (target) {
          target.installed = op === "download";
        }
        return { data: { kind, id } };
      }
      return { data: null };
    },
    onAccessibilityStatus: () => () => {},
  };

  let sharedChangeEvents = 0;
  const onSharedChange = () => {
    sharedChangeEvents += 1;
  };
  happyWindow.addEventListener(LOCAL_MODELS_CHANGED_EVENT, onSharedChange);
  t.after(() => happyWindow.removeEventListener(LOCAL_MODELS_CHANGED_EVENT, onSharedChange));

  const view = await mount(
    t,
    React.createElement(LocalAccessibility, { mode: "captions", settingsOnly: true })
  );

  // While initial models fetch is still pending, neither picker shows a false missing notice.
  assert.equal(view.$('[data-testid="accessibility-missing-recognition"]'), null);
  assert.equal(view.$('[data-testid="accessibility-missing-translation"]'), null);

  // Resolve initial inventory.
  await ui.act(() => firstModelsDeferred.resolve(structuredClone(inventory)));
  await ui.settle();

  const recognitionPanel = view.$('[data-testid="accessibility-panel-recognition"]');
  const translationPanel = view.$('[data-testid="accessibility-panel-translation"]');
  assert.ok(recognitionPanel);
  assert.ok(translationPanel);

  // Saved preferences are absent -> never Active + Download together; clear notices shown; no save mutation.
  assert.equal(activeBadges(recognitionPanel).length, 0);
  assert.equal(activeBadges(translationPanel).length, 0);
  assert.equal(downloadButtons(rowText(recognitionPanel, "turbo").row).length, 1);
  assert.equal(downloadButtons(rowText(translationPanel, "qwen3-1.7b-q8_0").row).length, 1);
  assert.ok(
    text(view.$('[data-testid="accessibility-missing-recognition"]')).includes(
      "Whisper Large v3 Turbo"
    )
  );
  assert.ok(
    text(view.$('[data-testid="accessibility-missing-translation"]')).includes("Qwen3 1.7B Q8")
  );
  assert.deepEqual(saveCalls, [], "saved preferences must stay intact");

  // 1. Download the saved recognition model -> refreshes inventory, becomes Active, notifies shared pickers, no redundant save.
  const fetchesBeforeDownload = modelsFetches;
  await ui.click(downloadButtons(rowText(recognitionPanel, "turbo").row)[0]);
  await ui.settle();

  assert.deepEqual(modelActions.at(-1), ["recognition", "download", "turbo"]);
  assert.equal(
    sharedChangeEvents,
    1,
    "downloading shared recognition model notifies other pickers"
  );
  assert.equal(modelsFetches, fetchesBeforeDownload + 1, "no duplicate self-triggered refresh");
  assert.deepEqual(saveCalls, [], "saved preference was already turbo");
  assert.equal(activeBadges(rowText(recognitionPanel, "turbo").row).length, 1);
  assert.equal(downloadButtons(rowText(recognitionPanel, "turbo").row).length, 0);
  assert.equal(view.$('[data-testid="accessibility-missing-recognition"]'), null);

  // 2. Remove the active recognition model via ConfirmDialog -> keeps preference intact, drops Active, shows Download + notice.
  await ui.click(deleteButton(rowText(recognitionPanel, "turbo").row));
  await ui.settle();
  const confirmDelete = [...happyWindow.document.querySelectorAll('[role="dialog"] button')].find(
    (btn) => text(btn) === "Delete"
  );
  assert.ok(confirmDelete, "confirm delete button appears in dialog");
  await ui.click(confirmDelete);
  await ui.settle();

  assert.deepEqual(modelActions.at(-1), ["recognition", "remove", "turbo"]);
  assert.equal(sharedChangeEvents, 2);
  assert.deepEqual(saveCalls, [], "removing saved model keeps saved preference intact");
  assert.equal(activeBadges(recognitionPanel).length, 0);
  assert.equal(downloadButtons(rowText(recognitionPanel, "turbo").row).length, 1);
  assert.ok(view.$('[data-testid="accessibility-missing-recognition"]'));

  // 3. External download of both shared models updates both pickers via LOCAL_MODELS_CHANGED_EVENT.
  inventory.recognition.find((m) => m.id === "turbo").installed = true;
  inventory.translation.find((m) => m.id === "qwen3-1.7b-q8_0").installed = true;
  await ui.act(() => {
    happyWindow.dispatchEvent(new happyWindow.Event(LOCAL_MODELS_CHANGED_EVENT));
  });
  await ui.settle();

  assert.equal(activeBadges(rowText(recognitionPanel, "turbo").row).length, 1);
  assert.equal(activeBadges(rowText(translationPanel, "qwen3-1.7b-q8_0").row).length, 1);
  assert.equal(view.$('[data-testid="accessibility-missing-recognition"]'), null);
  assert.equal(view.$('[data-testid="accessibility-missing-translation"]'), null);

  // 4. Developer "Remove all downloaded models" (openwhispr-models-cleared) refreshes both pickers without clearing saved preferences.
  for (const m of inventory.recognition) m.installed = false;
  for (const m of inventory.translation) m.installed = false;
  await ui.act(() => {
    happyWindow.dispatchEvent(new happyWindow.Event("openwhispr-models-cleared"));
  });
  await ui.settle();

  assert.equal(activeBadges(recognitionPanel).length, 0);
  assert.equal(activeBadges(translationPanel).length, 0);
  assert.equal(downloadButtons(rowText(recognitionPanel, "turbo").row).length, 1);
  assert.equal(downloadButtons(rowText(translationPanel, "qwen3-1.7b-q8_0").row).length, 1);
  assert.ok(view.$('[data-testid="accessibility-missing-recognition"]'));
  assert.ok(view.$('[data-testid="accessibility-missing-translation"]'));
  assert.deepEqual(saveCalls, []);

  // 5. Window focus refreshes disk inventory (e.g. model restored externally).
  inventory.translation.find((m) => m.id === "qwen3-1.7b-q8_0").installed = true;
  await ui.act(() => {
    happyWindow.dispatchEvent(new happyWindow.Event("focus"));
  });
  await ui.settle();

  assert.equal(activeBadges(rowText(translationPanel, "qwen3-1.7b-q8_0").row).length, 1);
  assert.equal(view.$('[data-testid="accessibility-missing-translation"]'), null);
});

test("LocalAccessibility (speech): handles curated voices, removed imported translation models, and ignores stale out-of-order inventory responses", async (t) => {
  let inventory = {
    recognition: [],
    translation: [
      {
        id: "qwen3-1.7b-q8_0",
        label: "Qwen3 1.7B Q8",
        language: "multi",
        sizeBytes: 1_800_000_000,
        installed: true,
        shared: true,
      },
      {
        id: "custom-translator.gguf",
        label: "custom-translator",
        language: "multi",
        installed: true,
      },
    ],
    voices: [
      {
        id: "fr_FR-siwis-medium",
        label: "Siwis (français)",
        language: "fr",
        sizeBytes: 63_200_000,
        sampleRate: 22050,
        installed: false,
      },
      {
        id: "en_GB-alba-medium",
        label: "Alba (English)",
        language: "en",
        sizeBytes: 63_200_000,
        installed: true,
      },
    ],
    audioOutputs: [],
    engine: { installed: true },
  };
  const settings = {
    ...DEFAULT_SETTINGS,
    translator: "custom-translator.gguf",
    voice: "fr_FR-siwis-medium",
  };
  const saveCalls = [];
  let pendingModelsResponses = [];

  happyWindow.electronAPI = {
    accessibilityAction: async (action, ...args) => {
      if (action === "get") {
        return {
          data: { settings: { ...settings }, state: { ...DEFAULT_STATE }, shortcutAvailable: true },
        };
      }
      if (action === "models") {
        if (pendingModelsResponses.length > 0) {
          const next = pendingModelsResponses.shift();
          return { data: await next };
        }
        return { data: structuredClone(inventory) };
      }
      if (action === "save") {
        saveCalls.push(args[0]);
        Object.assign(settings, args[0]);
        return { data: { ...settings } };
      }
      if (action === "model") {
        const [kind, op, id] = args;
        if (kind === "translation" && op === "remove" && id === "custom-translator.gguf") {
          inventory.translation = inventory.translation.filter((m) => m.id !== id);
        } else if (kind === "voice") {
          const target = inventory.voices.find((m) => m.id === id);
          if (target) target.installed = op === "download";
        }
        return { data: { kind, id } };
      }
      return { data: null };
    },
    onAccessibilityStatus: () => () => {},
  };

  let sharedChangeEvents = 0;
  const onSharedChange = () => {
    sharedChangeEvents += 1;
  };
  happyWindow.addEventListener(LOCAL_MODELS_CHANGED_EVENT, onSharedChange);
  t.after(() => happyWindow.removeEventListener(LOCAL_MODELS_CHANGED_EVENT, onSharedChange));

  const view = await mount(
    t,
    React.createElement(LocalAccessibility, { mode: "speech", settingsOnly: true })
  );

  const translationPanel = view.$('[data-testid="accessibility-panel-translation"]');
  const voicePanel = view.$('[data-testid="accessibility-panel-voice"]');
  assert.ok(translationPanel);
  assert.ok(voicePanel);

  // Imported translator is installed -> Active; curated voice is absent -> Download without Active + notice.
  assert.equal(activeBadges(rowText(translationPanel, "custom-translator.gguf").row).length, 1);
  assert.equal(activeBadges(voicePanel).length, 0);
  const siwisCard = rowText(voicePanel, "fr_FR-siwis-medium").row;
  assert.equal(downloadButtons(siwisCard).length, 1);
  assert.match(text(siwisCard), /22[.,]05 kHz/);
  assert.ok(
    text(view.$('[data-testid="accessibility-missing-voice"]')).includes("Siwis (français)")
  );

  // Remove the imported translator -> disappears from list, saved preference stays intact, shows download-or-import notice.
  await ui.click(deleteButton(rowText(translationPanel, "custom-translator.gguf").row));
  await ui.settle();
  const confirmDelete = [...happyWindow.document.querySelectorAll('[role="dialog"] button')].find(
    (btn) => text(btn) === "Delete"
  );
  assert.ok(confirmDelete);
  await ui.click(confirmDelete);
  await ui.settle();

  assert.equal(activeBadges(translationPanel).length, 0);
  const missingTranslatorNotice = view.$('[data-testid="accessibility-missing-translation"]');
  assert.ok(missingTranslatorNotice);
  assert.ok(text(missingTranslatorNotice).includes("custom-translator.gguf"));
  assert.match(text(missingTranslatorNotice), /requires download or import/i);
  assert.deepEqual(saveCalls, []);

  // Download the saved voice -> becomes Active, does not emit shared-model event.
  const eventsBeforeVoiceDownload = sharedChangeEvents;
  await ui.click(downloadButtons(rowText(voicePanel, "fr_FR-siwis-medium").row)[0]);
  await ui.settle();

  assert.equal(sharedChangeEvents, eventsBeforeVoiceDownload);
  assert.equal(activeBadges(rowText(voicePanel, "fr_FR-siwis-medium").row).length, 1);
  assert.equal(downloadButtons(rowText(voicePanel, "fr_FR-siwis-medium").row).length, 0);
  assert.equal(view.$('[data-testid="accessibility-missing-voice"]'), null);
  assert.deepEqual(saveCalls, []);

  // Out-of-order refresh: a slow stale response (installed: true) resolving after a fresher response (installed: false) must not win.
  const staleSlow = createDeferred();
  const freshFast = createDeferred();
  pendingModelsResponses = [staleSlow.promise, freshFast.promise];

  const staleSnapshot = structuredClone(inventory);
  inventory.voices.find((m) => m.id === "fr_FR-siwis-medium").installed = false;
  const freshSnapshot = structuredClone(inventory);

  await ui.act(() => {
    happyWindow.dispatchEvent(new happyWindow.Event(LOCAL_MODELS_CHANGED_EVENT));
    happyWindow.dispatchEvent(new happyWindow.Event(LOCAL_MODELS_CHANGED_EVENT));
  });

  await ui.act(() => freshFast.resolve(freshSnapshot));
  await ui.settle();
  assert.equal(activeBadges(voicePanel).length, 0);
  assert.equal(downloadButtons(rowText(voicePanel, "fr_FR-siwis-medium").row).length, 1);
  assert.ok(view.$('[data-testid="accessibility-missing-voice"]'));

  await ui.act(() => staleSlow.resolve(staleSnapshot));
  await ui.settle();
  assert.equal(activeBadges(voicePanel).length, 0, "stale response must not restore Active");
  assert.equal(downloadButtons(rowText(voicePanel, "fr_FR-siwis-medium").row).length, 1);
  assert.ok(view.$('[data-testid="accessibility-missing-voice"]'));
});

test("LocalAccessibility: Whisper .bin import activates a matching saved-but-absent preference, and failed initial inventory does not show false missing notices", async (t) => {
  let inventory = {
    recognition: [
      {
        id: "small",
        label: "Whisper Small",
        provider: "Whisper",
        sizeBytes: 466_000_000,
        installed: false,
        shared: true,
      },
      {
        id: "turbo",
        label: "Whisper Large v3 Turbo",
        provider: "Whisper",
        sizeBytes: 1_600_000_000,
        installed: false,
        shared: true,
      },
    ],
    translation: [
      {
        id: "qwen3-1.7b-q8_0",
        label: "Qwen3 1.7B Q8",
        language: "multi",
        sizeBytes: 1_800_000_000,
        installed: true,
        shared: true,
      },
    ],
    voices: [],
    audioOutputs: [],
    engine: { installed: true },
  };
  const settings = { ...DEFAULT_SETTINGS, recognition: "small" };
  let failModels = true;
  const saveCalls = [];

  happyWindow.electronAPI = {
    accessibilityAction: async (action, ...args) => {
      if (action === "get") {
        return {
          data: { settings: { ...settings }, state: { ...DEFAULT_STATE }, shortcutAvailable: true },
        };
      }
      if (action === "models") {
        if (failModels) return { error: "Inventory unavailable" };
        return { data: structuredClone(inventory) };
      }
      if (action === "save") {
        saveCalls.push(args[0]);
        Object.assign(settings, args[0]);
        return { data: { ...settings } };
      }
      return { data: null };
    },
    importWhisperModel: async () => {
      inventory.recognition.find((m) => m.id === "small").installed = true;
      return { success: true, model: "small", fileName: "ggml-small.bin" };
    },
    onAccessibilityStatus: () => () => {},
  };

  let sharedChangeEvents = 0;
  const onSharedChange = () => {
    sharedChangeEvents += 1;
  };
  happyWindow.addEventListener(LOCAL_MODELS_CHANGED_EVENT, onSharedChange);
  t.after(() => happyWindow.removeEventListener(LOCAL_MODELS_CHANGED_EVENT, onSharedChange));

  const view = await mount(
    t,
    React.createElement(LocalAccessibility, { mode: "captions", settingsOnly: true })
  );

  // Initial models failure shows alert, never false missing-selection notice.
  const alert = view.$('[role="alert"]');
  assert.ok(alert);
  assert.match(text(alert), /Inventory unavailable/);
  assert.equal(view.$('[data-testid="accessibility-missing-recognition"]'), null);
  assert.equal(view.$('[data-testid="accessibility-missing-translation"]'), null);

  // Recovery on focus clears the inventory error and shows the real saved-but-absent state.
  failModels = false;
  await ui.act(() => {
    happyWindow.dispatchEvent(new happyWindow.Event("focus"));
  });
  await ui.settle();

  assert.equal(view.$('[role="alert"]'), null);
  const recognitionPanel = view.$('[data-testid="accessibility-panel-recognition"]');
  assert.equal(activeBadges(recognitionPanel).length, 0);
  assert.ok(
    text(view.$('[data-testid="accessibility-missing-recognition"]')).includes("Whisper Small")
  );

  // Importing ggml-small.bin refreshes inventory and transitions the saved preference to Active without calling save.
  const importButton = [...recognitionPanel.querySelectorAll("button")].find(
    (btn) => text(btn) === "Import a .bin file"
  );
  assert.ok(importButton);
  await ui.click(importButton);
  await ui.settle();

  assert.equal(sharedChangeEvents, 1);
  assert.deepEqual(saveCalls, []);
  assert.equal(activeBadges(rowText(recognitionPanel, "small").row).length, 1);
  assert.equal(downloadButtons(rowText(recognitionPanel, "small").row).length, 0);
  assert.equal(view.$('[data-testid="accessibility-missing-recognition"]'), null);
});

test("LocalAccessibility: embedded Hub browser install and removal refresh voice inventory and preserve saved preference", async (t) => {
  let installed = false;
  const settings = {
    ...DEFAULT_SETTINGS,
    translator: "qwen3-1.7b-q8_0",
    voice: "fr_FR-siwis-medium",
  };
  const saveCalls = [];
  const pinnedSha = "a".repeat(40);

  happyWindow.electronAPI = {
    accessibilityAction: async (action, ...args) => {
      if (action === "get") {
        return {
          data: { settings: { ...settings }, state: { ...DEFAULT_STATE }, shortcutAvailable: true },
        };
      }
      if (action === "models") {
        return {
          data: {
            recognition: [],
            translation: [
              {
                id: "qwen3-1.7b-q8_0",
                label: "Qwen3 1.7B Q8",
                language: "multi",
                installed: true,
                shared: true,
              },
            ],
            voices: [
              {
                id: "fr_FR-siwis-medium",
                label: "Siwis (français)",
                language: "fr",
                sizeBytes: 63_200_000,
                installed,
              },
            ],
            audioOutputs: [],
            engine: { installed: true },
          },
        };
      }
      if (action === "save") {
        saveCalls.push(args[0]);
        Object.assign(settings, args[0]);
        return { data: { ...settings } };
      }
      if (
        action === "model" &&
        args[0] === "voice" &&
        args[1] === "remove" &&
        args[2] === "fr_FR-siwis-medium"
      ) {
        installed = false;
        return { data: { kind: "voice", id: "fr_FR-siwis-medium", removed: true } };
      }
      return { data: null };
    },
    onAccessibilityStatus: () => () => {},
    searchHuggingFaceModels: async () => ({
      success: true,
      repos: [
        {
          id: "rhasspy/piper-voices",
          trusted: true,
          downloads: 1000,
          url: "https://huggingface.co/rhasspy/piper-voices",
          listing: {
            success: true,
            repo: "rhasspy/piper-voices",
            revision: pinnedSha,
            trusted: true,
            files: [
              {
                path: "fr/fr_FR/siwis/medium/fr_FR-siwis-medium.onnx",
                slot: "fr_FR-siwis-medium",
                sizeBytes: 63_200_000,
                language: "fr",
                downloadable: true,
                installed,
              },
            ],
          },
        },
      ],
    }),
    listHuggingFaceModelFiles: async () => ({
      success: true,
      repo: "rhasspy/piper-voices",
      revision: pinnedSha,
      trusted: true,
      files: [
        {
          path: "fr/fr_FR/siwis/medium/fr_FR-siwis-medium.onnx",
          slot: "fr_FR-siwis-medium",
          sizeBytes: 63_200_000,
          language: "fr",
          downloadable: true,
          installed,
        },
      ],
    }),
    downloadHuggingFaceModelFile: async () => {
      installed = true;
      return {
        success: true,
        model: "fr_FR-siwis-medium",
        fileName: "fr_FR-siwis-medium.onnx",
        source: {
          repo: "rhasspy/piper-voices",
          revision: pinnedSha,
          path: "fr/fr_FR/siwis/medium/fr_FR-siwis-medium.onnx",
        },
      };
    },
  };

  const view = await mount(
    t,
    React.createElement(LocalAccessibility, { mode: "speech", settingsOnly: true })
  );

  const voicePanel = view.$('[data-testid="accessibility-panel-voice"]');
  assert.equal(activeBadges(voicePanel).length, 0);
  assert.equal(downloadButtons(rowText(voicePanel, "fr_FR-siwis-medium").row).length, 1);
  assert.ok(view.$('[data-testid="accessibility-missing-voice"]'));

  // Open Hub browser and install the saved voice -> onInstalled refreshes voice inventory.
  const openHub = view.$('[data-testid="speech-hf-voice-open"]');
  assert.ok(openHub);
  await ui.click(openHub);
  await ui.settle();

  assert.equal(
    happyWindow.document.querySelector('[data-testid="speech-hf-voice-repo-download"]'),
    null
  );
  const openRepo = happyWindow.document.querySelector(
    '[data-testid="speech-hf-voice-repos"] button[data-repo]'
  );
  assert.ok(openRepo, "repo row button exists");
  await ui.click(openRepo);
  await ui.settle();

  const detailDownload = happyWindow.document.querySelector(
    '[data-testid="speech-hf-voice-files"] [data-testid="speech-hf-voice-download"]'
  );
  assert.ok(detailDownload, "download action appears in the voice details");
  await ui.click(detailDownload);
  await ui.settle();

  assert.equal(activeBadges(rowText(voicePanel, "fr_FR-siwis-medium").row).length, 1);
  assert.equal(downloadButtons(rowText(voicePanel, "fr_FR-siwis-medium").row).length, 0);
  assert.equal(view.$('[data-testid="accessibility-missing-voice"]'), null);
  assert.deepEqual(saveCalls, []);

  // Removing the voice from the open details refreshes the picker.
  const removeInHub = happyWindow.document.querySelector(
    '[data-testid="speech-hf-voice-files"] button[aria-label^="Remove "]'
  );
  assert.ok(removeInHub, "Hub remove button appears after install");
  await ui.click(removeInHub);
  await ui.settle();
  const confirmButtons = [
    ...happyWindow.document.querySelectorAll('[role="dialog"] button'),
  ].filter((btn) => text(btn) === "Delete");
  assert.ok(confirmButtons.length > 0, "confirm delete button appears");
  await ui.click(confirmButtons.at(-1));
  await ui.settle();

  assert.equal(activeBadges(voicePanel).length, 0);
  assert.equal(downloadButtons(rowText(voicePanel, "fr_FR-siwis-medium").row).length, 1);
  assert.ok(view.$('[data-testid="accessibility-missing-voice"]'));
  assert.deepEqual(saveCalls, []);
});

test("read-aloud stays enabled when shortcut registration fails and an older snapshot arrives", async (t) => {
  const initialSnapshot = createDeferred();
  const spoken = [];
  let onStatus;
  happyWindow.electronAPI = {
    accessibilityAction: async (action, ...args) => {
      if (action === "get") return initialSnapshot.promise;
      if (action === "read") spoken.push(args[0]);
      return { data: null };
    },
    onAccessibilityStatus: (listener) => {
      onStatus = listener;
      return () => {};
    },
  };
  const view = await mount(t, React.createElement(LocalAccessibility, { mode: "speech" }));
  await ui.act(() => onStatus(DEFAULT_STATE, DEFAULT_SETTINGS, false));
  await ui.act(() =>
    initialSnapshot.resolve({
      data: {
        state: DEFAULT_STATE,
        settings: { ...DEFAULT_SETTINGS, speechEnabled: false },
        shortcutAvailable: false,
      },
    })
  );
  assert.match(text(view.container), /global shortcut is unavailable/i);
  assert.doesNotMatch(text(view.container), /enable this feature/i);
  await ui.typeText(view.$("textarea"), "Bonjour.");
  const read = view.$$("button").find((button) => text(button) === "Read aloud");
  assert.equal(read.disabled, false);
  await ui.click(read);
  assert.deepEqual(spoken, ["Bonjour."]);
  await ui.act(() => onStatus(DEFAULT_STATE, DEFAULT_SETTINGS, true));
  assert.doesNotMatch(text(view.container), /global shortcut is unavailable/i);
});

test("the read-aloud settings recover after the first status lookup fails", async (t) => {
  let onStatus;
  happyWindow.electronAPI = {
    accessibilityAction: async (action) =>
      action === "get"
        ? { error: "Status unavailable" }
        : { data: { recognition: [], translation: [], voices: [] } },
    onAccessibilityStatus: (listener) => {
      onStatus = listener;
      return () => {};
    },
  };
  const view = await mount(
    t,
    React.createElement(LocalAccessibility, { mode: "speech", settingsOnly: true })
  );
  assert.equal(text(view.$('[role="alert"]')), "Status unavailable");
  await ui.act(() => onStatus(DEFAULT_STATE, DEFAULT_SETTINGS, false));
  assert.equal(view.$('[role="alert"]'), null);
  assert.equal(
    view.$('[role="switch"][aria-label="Read aloud"]')?.getAttribute("aria-checked"),
    "true"
  );
});

test("scoped accessibility i18n keys exist in en and fr with matching {{name}} interpolation", () => {
  const en = require("../../src/locales/en/translation.json").accessibility;
  const fr = require("../../src/locales/fr/translation.json").accessibility;

  for (const key of ["activeNotInstalled", "selectedMissing"]) {
    assert.equal(typeof en[key], "string", `en accessibility.${key}`);
    assert.equal(typeof fr[key], "string", `fr accessibility.${key}`);
    assert.ok(en[key].includes("{{name}}"), `en accessibility.${key} interpolates {{name}}`);
    assert.ok(fr[key].includes("{{name}}"), `fr accessibility.${key} interpolates {{name}}`);
  }
  assert.match(en.activeNotInstalled, /download/i);
  assert.match(en.selectedMissing, /download/i);
  assert.match(fr.activeNotInstalled, /téléchargement/i);
  assert.match(fr.selectedMissing, /téléchargement/i);
  assert.equal(en.enableSpeech, "Read aloud");
  assert.equal(fr.enableSpeech, "Lecture à voix haute");
  assert.match(en.speechShortcutUnavailable, /global shortcut/i);
  assert.match(fr.speechShortcutUnavailable, /raccourci global/i);
});
