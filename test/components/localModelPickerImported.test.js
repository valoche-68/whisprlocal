const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

const PROVIDERS = [
  {
    id: "qwen",
    name: "Qwen",
    models: [{ id: "qwen3.5-4b-q4_k_m", name: "Qwen Current", size: "3GB" }],
  },
];

const IMPORTED = {
  id: "imported:my-model.gguf",
  name: "my-model",
  size: "2.1 GB",
  providerId: "imported",
  isDownloaded: true,
};

function findElement(node, predicate) {
  if (Array.isArray(node)) {
    for (const child of node) {
      const match = findElement(child, predicate);
      if (match) return match;
    }
    return null;
  }
  if (!node || typeof node !== "object") return null;
  return predicate(node) ? node : findElement(node.props?.children, predicate);
}

async function renderPicker(t, { selectedProvider, selectedModel = "", inventory }) {
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        modelGetAll: async () => inventory,
        modelGetActiveDownloads: async () => [],
        onModelDownloadProgress: () => () => {},
      },
    },
  });
  const container = installHookDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-local-picker-imported-",
    resolveAlias: { "@": path.resolve(__dirname, "../../src") },
  });
  const { default: LocalModelPicker } = await vite.ssrLoadModule(
    "/components/LocalModelPicker.tsx"
  );
  const { ToastContext } = await vite.ssrLoadModule("/components/ui/useToast.ts");
  const selections = [];
  const props = {
    providers: PROVIDERS,
    selectedModel,
    selectedProvider,
    onModelSelect: (id) => selections.push(id),
    onProviderSelect: () => {},
    modelType: "llm",
  };
  let tree;
  let renders = 0;
  function Harness() {
    renders += 1;
    tree = LocalModelPicker(props);
    return null;
  }
  const root = createRoot(container);
  const toast = { toast: () => "test-toast" };
  await React.act(async () =>
    root.render(
      React.createElement(ToastContext.Provider, { value: toast }, React.createElement(Harness))
    )
  );
  // A second inventory read must settle on the same imported list, not loop.
  await React.act(async () => {});
  await React.act(async () => root.unmount());
  const tabs = findElement(tree, (node) => Array.isArray(node.props?.providers));
  const list = findElement(tree, (node) => Array.isArray(node.props?.models));
  return {
    tabIds: tabs.props.providers.map((provider) => provider.id),
    openTab: tabs.props.selectedId,
    models: list.props.models,
    selections,
    renders,
  };
}

test("installed imported GGUFs get their own tab beside the catalog", async (t) => {
  const shown = await renderPicker(t, {
    selectedProvider: "imported",
    selectedModel: IMPORTED.id,
    inventory: [{ id: "qwen3.5-4b-q4_k_m", providerId: "qwen", isDownloaded: false }, IMPORTED],
  });
  assert.deepEqual(shown.tabIds, ["qwen", "imported"]);
  assert.equal(shown.openTab, "imported");
  assert.deepEqual(
    shown.models.map((m) => [m.value, m.label, m.description, m.isDownloaded]),
    [[IMPORTED.id, "my-model", "2.1 GB", true]]
  );
  assert.deepEqual(shown.selections, [], "a present imported selection is kept");
  assert.ok(shown.renders < 20, "loading the inventory settles");
});

test("an imported selection whose file is gone is cleared", async (t) => {
  const shown = await renderPicker(t, {
    selectedProvider: "imported",
    selectedModel: "imported:deleted.gguf",
    inventory: [IMPORTED],
  });
  // The harness never feeds the cleared value back, so the clear may repeat.
  assert.ok(shown.selections.length > 0);
  assert.ok(shown.selections.every((id) => id === ""));
});

test("a catalog selection is untouched by imported models", async (t) => {
  const shown = await renderPicker(t, {
    selectedProvider: "qwen",
    selectedModel: "qwen3.5-4b-q4_k_m",
    inventory: [{ id: "qwen3.5-4b-q4_k_m", providerId: "qwen", isDownloaded: true }, IMPORTED],
  });
  assert.equal(shown.openTab, "qwen");
  assert.deepEqual(shown.selections, []);
});
