const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

function findAll(node, predicate, found = []) {
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, found);
  } else if (node && typeof node === "object") {
    if (predicate(node)) found.push(node);
    findAll(node.props?.children, predicate, found);
  }
  return found;
}

function collectText(node, out = []) {
  if (typeof node === "string" || typeof node === "number") {
    out.push(String(node));
  } else if (Array.isArray(node)) {
    for (const child of node) collectText(child, out);
  } else if (node && typeof node === "object") {
    collectText(node.props?.children, out);
  }
  return out;
}

async function mountPromptStudio(t, { kind = "cleanup", settings = {}, processText }) {
  let unmount = async () => {};
  t.after(async () => {
    await unmount();
  });

  const reasoningCalls = [];
  installBrowserGlobals(t, {
    initialStorage: { _providerSettingsMigrated: "1", uploadTranscriptionMigrated: "true" },
    window: {
      location: { search: "" },
      electronAPI: { getPlatform: () => "linux" },
      dispatchEvent: () => true,
    },
  });
  const container = installHookDom(t);
  globalThis.__psReasoningMock = async (...args) => {
    reasoningCalls.push(args);
    if (processText) return processText(...args);
    return "cleaned output";
  };
  t.after(() => {
    delete globalThis.__psReasoningMock;
  });

  const vite = await createRendererServer(t, {
    cachePrefix: "whisprlocal-prompt-studio-self-hosted-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `
        const t = (key, options) => (options ? key + " " + JSON.stringify(options) : key);
        export function useTranslation() { return { t }; }
        export const initReactI18next = { type: "3rdParty", init() {} };
      `,
      "/services/ReasoningService": `
        export default {
          processText: (...args) => globalThis.__psReasoningMock(...args),
          clearApiKeyCache() {},
        };
      `,
    },
  });

  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  usePolicyStore.setState({ status: "unmanaged", policy: null, appVersion: "0.5.2" });

  const { default: PromptStudio } = await vite.ssrLoadModule("/components/ui/PromptStudio.tsx");

  useSettingsStore.setState({
    useCleanupModel: true,
    cleanupMode: "self-hosted",
    cleanupProvider: "custom",
    cleanupCloudBaseUrl: "",
    cleanupRemoteUrl: "",
    cleanupModel: "",
    useDictationAgent: true,
    dictationAgentMode: "self-hosted",
    dictationAgentProvider: "",
    dictationAgentRemoteUrl: "",
    dictationAgentModel: "",
    useDictationTranslation: true,
    translationMode: "self-hosted",
    translationProvider: "",
    translationRemoteUrl: "",
    translationModel: "",
    translationTargetLanguage: "fr",
    snippets: [{ trigger: "PrivateTrigger", replacement: "Hidden" }],
    ...settings,
  });

  let tree;
  function Harness() {
    tree = PromptStudio({ kind });
    return null;
  }
  const root = createRoot(container);
  const act = (fn) => React.act(async () => fn());
  await act(() => root.render(React.createElement(Harness)));
  unmount = async () => act(() => root.unmount());

  // Switch to the Test tab.
  const testTab = findAll(
    tree,
    (node) => node.type === "button" && collectText(node).includes("promptStudio.tabs.test")
  )[0];
  assert.ok(testTab, "expected Test tab button");
  await act(() => testTab.props.onClick());

  const runButton = () =>
    findAll(
      tree,
      (node) => node.props?.className === "w-full" && typeof node.props?.onClick === "function"
    )[0];

  return {
    reasoningCalls,
    text: () => collectText(tree),
    runTest: async () => act(() => runButton().props.onClick()),
    setStore: async (patch) => act(() => useSettingsStore.setState(patch)),
  };
}

test("Prompt Studio cleanup runs on self-hosted mode without cloud base URL or model id", async (t) => {
  const studio = await mountPromptStudio(t, {
    kind: "cleanup",
    settings: {
      cleanupMode: "self-hosted",
      cleanupProvider: "custom",
      cleanupCloudBaseUrl: "",
      cleanupRemoteUrl: "llm.example.org/v1",
      cleanupModel: "",
    },
  });

  assert.ok(
    studio.text().includes("settingsPage.aiModels.modes.selfHosted"),
    "provider badge must show Self-Hosted, not OpenAI or Custom endpoint"
  );

  await studio.runTest();
  assert.equal(studio.reasoningCalls.length, 1);
  assert.equal(studio.reasoningCalls[0][1], "");
  assert.equal(studio.reasoningCalls[0][3].inferenceScope, "dictationCleanup");
  assert.ok(studio.text().includes("cleaned output"));
});

test("Prompt Studio cleanup and dictationAgent report missing endpoint when self-hosted URL is blank", async (t) => {
  for (const kind of ["cleanup", "dictationAgent", "translate"]) {
    await t.test(kind, async (t) => {
      const studio = await mountPromptStudio(t, { kind });
      assert.ok(studio.text().includes("settingsPage.aiModels.modes.selfHosted"));
      await studio.runTest();
      assert.equal(studio.reasoningCalls.length, 0);
      assert.ok(studio.text().includes("notes.actions.errors.noEndpoint"));
    });
  }
});

test("Prompt Studio dictationAgent and translate forward self-hosted lanUrl and key", async (t) => {
  await t.test("dictationAgent", async (t) => {
    const studio = await mountPromptStudio(t, {
      kind: "dictationAgent",
      settings: {
        dictationAgentMode: "self-hosted",
        dictationAgentRemoteUrl: "https://agent.example.org/v1",
        dictationAgentCustomApiKey: "agent-secret",
        dictationAgentModel: "qwen3-self-hosted",
      },
    });
    await studio.runTest();
    assert.equal(studio.reasoningCalls.length, 1);
    assert.equal(studio.reasoningCalls[0][1], "qwen3-self-hosted");
    assert.equal(studio.reasoningCalls[0][3].lanUrl, "https://agent.example.org/v1");
    assert.equal(studio.reasoningCalls[0][3].customApiKey, "agent-secret");
    assert.doesNotMatch(studio.reasoningCalls[0][3].systemPrompt, /PrivateTrigger/);
    assert.equal(studio.reasoningCalls[0][3].requiresAgent, true);
  });

  await t.test("translate", async (t) => {
    const studio = await mountPromptStudio(t, {
      kind: "translate",
      settings: {
        translationMode: "self-hosted",
        translationRemoteUrl: "https://translate.example.org/v1",
        translationCustomApiKey: "translate-secret",
        translationModel: "gemma-self-hosted",
        translationTargetLanguage: "fr",
      },
    });
    await studio.runTest();
    assert.equal(studio.reasoningCalls.length, 1);
    assert.equal(studio.reasoningCalls[0][1], "gemma-self-hosted");
    assert.equal(studio.reasoningCalls[0][3].lanUrl, "https://translate.example.org/v1");
    assert.equal(studio.reasoningCalls[0][3].customApiKey, "translate-secret");
    assert.doesNotMatch(studio.reasoningCalls[0][3].systemPrompt, /PrivateTrigger/);
  });
});

test("Prompt Studio cleanup displays Local and runs imported GGUF models", async (t) => {
  const studio = await mountPromptStudio(t, {
    kind: "cleanup",
    settings: {
      cleanupMode: "local",
      cleanupProvider: "imported",
      cleanupModel: "imported:my-custom.gguf",
    },
  });
  assert.ok(studio.text().includes("Local"));
  await studio.runTest();
  assert.equal(studio.reasoningCalls.length, 1);
  assert.equal(studio.reasoningCalls[0][1], "imported:my-custom.gguf");
});
