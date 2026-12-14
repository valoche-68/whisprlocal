const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

const IMPORTED_MODEL = "imported:My-Custom-Model.gguf";
const IMPORTED_CLAUDE_NAMED = "imported:claude-distill-q4.gguf";

test("imported GGUF models resolve to local provider and pass unmanaged reasoningPolicy", async (t) => {
  installBrowserGlobals(t, {
    initialStorage: { _providerSettingsMigrated: "1", cleanupMode: "local" },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "whisprlocal-imported-gguf-policy-",
  });
  const { getModelProvider, resolveInferenceProvider } =
    await vite.ssrLoadModule("/models/ModelRegistry.ts");
  const { assertReasoningAllowedByPolicy } = await vite.ssrLoadModule(
    "/services/reasoningPolicy.ts"
  );
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");

  assert.equal(resolveInferenceProvider("imported", IMPORTED_MODEL), "local");
  assert.equal(resolveInferenceProvider("imported", IMPORTED_CLAUDE_NAMED), "local");
  assert.equal(resolveInferenceProvider(undefined, IMPORTED_MODEL), "local");
  assert.equal(resolveInferenceProvider(undefined, IMPORTED_CLAUDE_NAMED), "local");
  assert.equal(getModelProvider(IMPORTED_MODEL), "local");
  assert.equal(getModelProvider(IMPORTED_CLAUDE_NAMED), "local");
  assert.notEqual(getModelProvider("imported:../escape.gguf"), "local");

  usePolicyStore.setState({ status: "unmanaged", policy: null, appVersion: "0.5.2" });
  assert.doesNotThrow(() => assertReasoningAllowedByPolicy("imported", "local", IMPORTED_MODEL));
  assert.doesNotThrow(() => assertReasoningAllowedByPolicy("local", "local", IMPORTED_MODEL));
  assert.throws(() => assertReasoningAllowedByPolicy("imported", "providers", IMPORTED_MODEL), {
    code: "LOCAL_ONLY",
  });
  assert.throws(() => assertReasoningAllowedByPolicy("imported", "self-hosted", IMPORTED_MODEL), {
    code: "LOCAL_ONLY",
  });

  // Managed policies keep rejecting imported GGUF models outside the catalog.
  const policy = require("../../src/helpers/managedDevicePolicy").defaultDevicePolicy();
  policy.llm.allowedModes = ["local"];
  usePolicyStore.setState({ status: "managed", policy, appVersion: "0.5.2" });
  assert.throws(() => assertReasoningAllowedByPolicy("imported", "local", IMPORTED_MODEL), {
    code: "POLICY_MODEL_BLOCKED",
  });
  assert.throws(() => assertReasoningAllowedByPolicy("local", "local", IMPORTED_MODEL), {
    code: "POLICY_MODEL_BLOCKED",
  });
});

test("imported GGUF models work across cleanup, chat, assistant, and notes routes", async (t) => {
  const localReasoningCalls = [];
  const serverStartCalls = [];

  installBrowserGlobals(t, {
    initialStorage: { _providerSettingsMigrated: "1" },
    window: {
      electronAPI: {
        processLocalReasoning: async (text, modelId, agentName, config) => {
          localReasoningCalls.push({ text, modelId, agentName, config });
          if (config?.responseFormat?.type === "json_object") {
            return { success: true, text: JSON.stringify({ replacement: "Edited text." }) };
          }
          return { success: true, text: `ok:${modelId}` };
        },
        llamaServerStart: async (modelId) => {
          serverStartCalls.push(modelId);
          return { success: true, port: 9412 };
        },
        llamaServerCancelStart: async () => {},
        cancelLocalReasoning: async () => {},
      },
    },
  });

  const vite = await createRendererServer(t, {
    cachePrefix: "whisprlocal-imported-gguf-routes-",
  });
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const {
    useSettingsStore,
    selectResolvedNoteFormatting,
  } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { default: ReasoningService } = await vite.ssrLoadModule("/services/ReasoningService.ts");
  const { resolveDictationAgentInference } = await vite.ssrLoadModule(
    "/helpers/dictationAgentInference.js"
  );
  const { editSelectedText } = await vite.ssrLoadModule("/services/editSelectedText.ts");
  const { buildNoteFormattingOverrides } = await vite.ssrLoadModule(
    "/helpers/noteFormattingOverrides.js"
  );
  const { generateNoteTitle } = await vite.ssrLoadModule("/utils/generateTitle.ts");
  t.after(() => ReasoningService.destroy());

  usePolicyStore.setState({ status: "unmanaged", policy: null, appVersion: "0.5.2" });
  useSettingsStore.setState({
    useCleanupModel: true,
    cleanupMode: "local",
    cleanupProvider: "imported",
    cleanupModel: IMPORTED_CLAUDE_NAMED,
    useDictationAgent: true,
    dictationAgentMode: "local",
    dictationAgentProvider: "imported",
    dictationAgentModel: IMPORTED_MODEL,
    chatAgentMode: "local",
    chatAgentProvider: "imported",
    chatAgentModel: IMPORTED_MODEL,
    noteFormattingMode: "local",
    noteFormattingProvider: "",
    noteFormattingModel: "",
  });

  // 1) Cleanup route (implicit cleanup reads cleanupProvider = "imported").
  const cleaned = await ReasoningService.processText("hello world", IMPORTED_CLAUDE_NAMED, "Whispr");
  assert.equal(cleaned, `ok:${IMPORTED_CLAUDE_NAMED}`);
  assert.equal(localReasoningCalls.at(-1).modelId, IMPORTED_CLAUDE_NAMED);

  // 2) Chat route (both direct provider="imported" and chatTurnEngine's provider="local").
  const fetchMock = t.mock.method(
    globalThis,
    "fetch",
    async (url) => {
      assert.equal(String(url), "http://127.0.0.1:9412/v1/chat/completions");
      return new Response('data: {"choices":[{"delta":{"content":"chat reply"}}]}\n\ndata: [DONE]\n\n', {
        headers: { "Content-Type": "text/event-stream" },
      });
    }
  );
  for (const chatProvider of ["imported", "local"]) {
    const chunks = [];
    for await (const chunk of ReasoningService.processTextStreamingAI(
      [{ role: "user", content: "hi" }],
      IMPORTED_MODEL,
      chatProvider,
      { systemPrompt: "Answer concisely." }
    )) {
      chunks.push(chunk);
    }
    assert.ok(chunks.some((chunk) => chunk.type === "content" && chunk.text === "chat reply"));
  }
  assert.deepEqual(serverStartCalls, [IMPORTED_MODEL, IMPORTED_MODEL]);
  assert.equal(fetchMock.mock.callCount(), 2);

  // 3) Assistant route (dictation agent inference + selection edit).
  const settings = useSettingsStore.getState();
  const agent = resolveDictationAgentInference(settings, { isCloudAgent: false });
  assert.equal(agent.reachable, true);
  assert.equal(agent.displayProvider, "local");
  assert.equal(agent.config.provider, "local");
  const agentReply = await ReasoningService.processText("summarize", agent.model, "Whispr", {
    ...agent.config,
    requiresAgent: true,
    systemPrompt: "Follow instructions.",
  });
  assert.equal(agentReply, `ok:${IMPORTED_MODEL}`);
  assert.equal(localReasoningCalls.at(-1).modelId, IMPORTED_MODEL);

  const edited = await editSelectedText("Fix punctuation", "hello world", {
    signal: new AbortController().signal,
  });
  assert.equal(edited, "Edited text.");
  assert.equal(localReasoningCalls.at(-1).modelId, IMPORTED_MODEL);

  // 4) Notes route (including inheriting imported:* from cleanup even after cleanup switches modes).
  useSettingsStore.setState({ cleanupMode: "self-hosted" });
  const noteFormatting = selectResolvedNoteFormatting(useSettingsStore.getState());
  assert.equal(noteFormatting.mode, "local");
  assert.equal(noteFormatting.model, IMPORTED_CLAUDE_NAMED);
  const overrides = buildNoteFormattingOverrides(noteFormatting, false);
  assert.equal(overrides.provider, "local");
  const noteReply = await ReasoningService.processText("note body", noteFormatting.model, null, {
    ...overrides,
    systemPrompt: "Format this note.",
  });
  assert.equal(noteReply, `ok:${IMPORTED_CLAUDE_NAMED}`);

  const title = await generateNoteTitle("Meeting transcript about roadmap", noteFormatting.model, overrides);
  assert.equal(title, `ok:${IMPORTED_CLAUDE_NAMED}`);

  // 5) Under a managed local-only policy, imported models stay refused without calling inference.
  const callsBeforeManaged = localReasoningCalls.length;
  const startsBeforeManaged = serverStartCalls.length;
  const managedPolicy = require("../../src/helpers/managedDevicePolicy").defaultDevicePolicy();
  managedPolicy.llm.allowedModes = ["local"];
  usePolicyStore.setState({ status: "managed", policy: managedPolicy, appVersion: "0.5.2" });

  await assert.rejects(
    ReasoningService.processText("blocked", IMPORTED_MODEL, null, { provider: "imported" }),
    { code: "POLICY_MODEL_BLOCKED" }
  );
  await assert.rejects(
    ReasoningService.processTextStreamingAI(
      [{ role: "user", content: "blocked" }],
      IMPORTED_MODEL,
      "imported",
      { systemPrompt: "Answer" }
    ).next(),
    { code: "POLICY_MODEL_BLOCKED" }
  );
  assert.equal(localReasoningCalls.length, callsBeforeManaged);
  assert.equal(serverStartCalls.length, startsBeforeManaged);
});
