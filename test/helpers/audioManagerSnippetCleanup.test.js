const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

test("dictation cleanup skips standalone snippet triggers and guards embedded snippets", async (t) => {
  const { window } = installBrowserGlobals(t, { window: { dispatchEvent() {} } });
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  t.after(() => delete navigator.onLine);

  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-audio-snippet-cleanup-",
    mockModules: {
      "/utils/logger":
        "export default { debug() {}, info() {}, warn() {}, error() {}, logReasoning() {} };",
    },
  });
  const AudioManager = (await vite.ssrLoadModule("/helpers/audioManager.js")).default;
  const service = (await vite.ssrLoadModule("/services/ReasoningService.ts")).default;
  t.after(() => service.destroy());
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  usePolicyStore.setState({ status: "unmanaged", policy: null });

  const snippets = [
    { trigger: "my sig", replacement: "Best,\nChad" },
    { trigger: "my email", replacement: "a@home.com" },
    { trigger: "my work email", replacement: "a@work.com" },
    { trigger: "Review this PR", replacement: "Critically review this PR." },
    { trigger: "OpenWhispr review", replacement: "Run OpenWhispr review." },
  ];

  const createManager = (overrides = {}) =>
    Object.assign(
      Object.create(AudioManager.prototype),
      {
        voiceAgentRequested: false,
        translationRequested: false,
        pendingCleanupFailure: null,
        getEffectiveSttLanguage: () => "en",
        getWhisperPrompt: () => null,
        isDictionaryEcho: () => false,
        isReasoningAvailable: async () => true,
        resolveActiveAppRule: async () => null,
        consumeToneStyle: async () => null,
        finalizeChineseScript: async (text) => text,
      },
      overrides
    );

  await t.test("local cleanup skips standalone triggers and guards embedded snippets", async () => {
    useSettingsStore.setState({
      useCleanupModel: true,
      cleanupMode: "local",
      cleanupProvider: "local",
      cleanupModel: "openwhispr-text-edit-2b-v1-q4_k_m",
      customPrompts: { cleanup: "" },
      preferredLanguage: "en",
      customDictionary: ["OpenWhispr"],
      snippets,
      sharedDictionaryHints: { space: [], workspace: [] },
    });

    const localCalls = [];
    let nextReply = "";
    window.electronAPI.processLocalReasoning = async (userContent, _model, _agent, config) => {
      localCalls.push({ userContent, systemPrompt: config.systemPrompt });
      return { success: true, text: nextReply };
    };

    let toneCalls = 0;
    const manager = createManager({
      consumeToneStyle: async () => {
        toneCalls += 1;
        return null;
      },
    });

    // 1. Standalone trigger bypasses cleanup LLM and consumeToneStyle completely.
    const standalone = await manager.processTranscription("my sig.", "local-parakeet");
    assert.equal(standalone, "my sig.");
    assert.equal(localCalls.length, 0);
    assert.equal(toneCalls, 0);

    // 2. Unrelated dictation sends NO snippet triggers in the system prompt.
    nextReply = "Search open or installed websites.";
    const plain = await manager.processTranscription(
      "search open or installed websites",
      "local-parakeet"
    );
    assert.equal(plain, "Search open or installed websites.");
    assert.equal(localCalls.length, 1);
    assert.ok(localCalls[0].systemPrompt.includes("OpenWhispr"));
    assert.ok(!localCalls[0].systemPrompt.includes("Review this PR"));
    assert.ok(!localCalls[0].systemPrompt.includes("my sig"));

    // 3. Embedded spoken trigger is passed on-demand as a spelling hint (never unspoken triggers),
    //    and normal self-corrections / stutters that drop an earlier trigger are kept.
    nextReply = "Send it to my work email.";
    const selfCorrected = await manager.processTranscription(
      "send it to my email uh i mean my work email",
      "local-parakeet"
    );
    assert.equal(selfCorrected, "Send it to my work email.");
    assert.equal(localCalls.length, 2);
    assert.ok(localCalls[1].systemPrompt.includes("my email"));
    assert.ok(localCalls[1].systemPrompt.includes("my work email"));
    assert.ok(!localCalls[1].systemPrompt.includes("Review this PR"));

    nextReply = "Add my sig at the end.";
    const destuttered = await manager.processTranscription(
      "add my sig my sig at the end",
      "local-parakeet"
    );
    assert.equal(destuttered, "Add my sig at the end.");

    // 4. Embedded trigger preserved by cleanup keeps the cleaned text.
    nextReply = "Please add my sig before sending.";
    const preserved = await manager.processTranscription(
      "um please add my sig before sending",
      "local-parakeet"
    );
    assert.equal(preserved, "Please add my sig before sending.");

    // 5. Legitimate STT spelling repair into a trigger is allowed.
    nextReply = "Please run OpenWhispr review.";
    const repaired = await manager.processTranscription(
      "um please run open whisper review",
      "local-parakeet"
    );
    assert.equal(repaired, "Please run OpenWhispr review.");

    // 6. Hallucinated ungrounded trigger falls back to raw transcript AND surfaces a visible toast.
    nextReply = "It says you can search Review this PR or type in a URL.";
    const hallucinated = await manager.processTranscription(
      "it says you can search open or installed websites or type in a URL",
      "local-parakeet"
    );
    assert.equal(
      hallucinated,
      "it says you can search open or installed websites or type in a URL"
    );
    assert.equal(
      manager._takePendingResultExtras().cleanupFailure?.messageKey,
      "hooks.audioRecording.errorDescriptions.cleanupUnexpectedSnippet"
    );

    // 7. An explicit custom cleanup prompt skips the snippet guard.
    useSettingsStore.setState({ customPrompts: { cleanup: "Summarize in 3 words." } });
    nextReply = "Review this PR now.";
    const customRewritten = await manager.processTranscription(
      "um please add my sig before sending",
      "local-parakeet"
    );
    assert.equal(customRewritten, "Review this PR now.");

    useSettingsStore.setState({ customPrompts: { cleanup: "" } });
  });
});
