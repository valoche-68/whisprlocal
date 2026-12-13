const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

test("deleting a speech model clears every matching scope and preserves other choices", async (t) => {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, { cachePrefix: "whisprlocal-speech-deletion-" });
  const { useSettingsStore, clearMissingLocalModelSelections } = await vite.ssrLoadModule(
    "/stores/settingsStore.ts"
  );
  useSettingsStore.setState({
    whisperModel: "large",
    meetingWhisperModel: "large",
    uploadWhisperModel: "turbo",
    fallbackWhisperModel: "large",
    parakeetModel: "parakeet",
    meetingParakeetModel: "parakeet",
    uploadParakeetModel: "other",
    cohereModel: "cohere-transcribe-03-2026",
    meetingCohereModel: "cohere-transcribe-03-2026",
    uploadCohereModel: "cohere-other",
    cleanupMode: "local",
    cleanupModel: "qwen3-4b",
    chatAgentMode: "self-hosted",
    chatAgentModel: "remote-llm",
  });
  clearMissingLocalModelSelections((id) => id !== "large", "whisper");
  let state = useSettingsStore.getState();
  for (const key of ["whisperModel", "meetingWhisperModel", "fallbackWhisperModel"])
    assert.equal(state[key], "", key);
  assert.equal(state.uploadWhisperModel, "turbo");
  assert.equal(state.parakeetModel, "parakeet");
  clearMissingLocalModelSelections((id) => id !== "parakeet", "parakeet");
  state = useSettingsStore.getState();
  assert.equal(state.parakeetModel, "");
  assert.equal(state.meetingParakeetModel, "");
  assert.equal(state.uploadParakeetModel, "other");
  assert.equal(state.cohereModel, "cohere-transcribe-03-2026");

  // Cohere models share the sherpa-onnx/parakeet deletion path and must be cleared too.
  clearMissingLocalModelSelections((id) => id !== "cohere-transcribe-03-2026", "parakeet");
  state = useSettingsStore.getState();
  assert.equal(state.cohereModel, "");
  assert.equal(state.meetingCohereModel, "");
  assert.equal(state.uploadCohereModel, "cohere-other");

  // Clearing "all" drops every local LLM, Whisper, Parakeet, and Cohere selection
  // while leaving non-local (self-hosted) LLM selections untouched.
  clearMissingLocalModelSelections(() => false, "all");
  state = useSettingsStore.getState();
  for (const key of [
    "uploadWhisperModel",
    "uploadParakeetModel",
    "uploadCohereModel",
    "cleanupModel",
  ]) {
    assert.equal(state[key], "", key);
  }
  assert.equal(state.chatAgentModel, "remote-llm");
});
