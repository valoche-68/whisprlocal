const test = require("node:test");
const assert = require("node:assert/strict");
const { loadAudioManager } = require("./harness/audioManager");

async function setupManager(t, settings = {}) {
  const loaded = await loadAudioManager(t, {
    cachePrefix: "openwhispr-english-spelling-test-",
    settingsKey: "__englishSpellingTestSettings",
    settings: {
      preferredLanguage: "en-GB",
      englishVariantPreference: "as-transcribed",
      chineseScriptPreference: "as-transcribed",
      useCleanupModel: false,
      customDictionary: [],
      sharedDictionary: [],
      snippets: [],
      customPrompts: {},
      translationEnabled: false,
      translationTargetLanguage: "en-GB",
      useLocalWhisper: true,
      isSignedIn: false,
      ...settings,
    },
  });
  const manager = loaded.createManager({
    voiceAgentRequested: false,
    translationRequested: false,
    pendingSelectionEdit: null,
  });
  return { ...loaded, manager };
}

test("local raw dictation uses the requested spelling without cleanup", async (t) => {
  const { manager } = await setupManager(t);
  const raw = "My favorite color is at the center.";
  assert.equal(
    await manager.processTranscription(raw, "local"),
    "My favourite colour is at the centre."
  );
  const auto = { preferredLanguage: "auto", englishVariantPreference: "en-GB" };
  assert.equal(manager.finalizeEnglishSpelling("color", auto, "en"), "colour");
  assert.equal(manager.finalizeEnglishSpelling("Color rojo", auto, "es"), "Color rojo");
  assert.equal(manager.finalizeEnglishSpelling(raw, auto), "My favourite colour is at the centre.");
});

test("finalizeEnglishSpelling respects selection edits, translation target, and dictionary/snippet hints", async (t) => {
  const { manager } = await setupManager(t);
  const baseSettings = {
    preferredLanguage: "en-GB",
    englishVariantPreference: "as-transcribed",
    customDictionary: ["favorite"],
    sharedDictionaryHints: { space: [], workspace: ["World Trade Center"] },
    snippets: [{ trigger: "/color", replacement: "#ff0000" }],
    translationEnabled: false,
    translationTargetLanguage: "fr",
  };

  // Preserves personal dictionary, shared dictionary, and punctuated snippet triggers
  assert.equal(
    manager.finalizeEnglishSpelling(
      "Use /color for favorite color at the World Trade Center and organize the center.",
      baseSettings
    ),
    "Use /color for favorite colour at the World Trade Center and organise the centre."
  );

  // Selection edits skip deterministic conversion
  manager.pendingSelectionEdit = { selectedText: "color" };
  assert.equal(
    manager.finalizeEnglishSpelling("My favorite color.", baseSettings),
    "My favorite color."
  );
  manager.pendingSelectionEdit = null;

  // Successful translation to en-GB converts; successful translation to fr skips conversion
  manager.translationRequested = true;
  manager.translationApplied = true;
  assert.equal(
    manager.finalizeEnglishSpelling("My color.", {
      ...baseSettings,
      preferredLanguage: "fr",
      translationTargetLanguage: "en-GB",
    }),
    "My colour."
  );
  assert.equal(
    manager.finalizeEnglishSpelling("Le color est bon.", {
      ...baseSettings,
      preferredLanguage: "en-GB",
      translationTargetLanguage: "fr",
    }),
    "Le color est bon."
  );

  // Failed translation from en-GB to fr falls back to translationSourceLanguage (en-GB)
  manager.translationApplied = false;
  assert.equal(
    manager.finalizeEnglishSpelling("My color.", {
      ...baseSettings,
      translationSourceLanguage: "en-GB",
      translationTargetLanguage: "fr",
    }),
    "My colour."
  );
});
