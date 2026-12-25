const assert = require("node:assert/strict");
const test = require("node:test");

const load = () => import("../../src/components/onboarding/languageOptions.ts");

test("onboarding languages use the reference priority without auto-detect", async () => {
  const { getOnboardingLanguageOptions, displayOnboardingLanguageLabel } = await load();
  const options = getOnboardingLanguageOptions("", []);

  assert.deepEqual(
    options.slice(0, 6).map(({ code }) => code),
    ["en-US", "en-GB", "zh-CN", "es", "ar", "af"]
  );
  assert.equal(displayOnboardingLanguageLabel(options[0]), "English (US)");
  assert.equal(displayOnboardingLanguageLabel(options[1]), "English (UK)");
  assert.equal(
    options.some(({ code }) => code === "auto"),
    false
  );
});

test("search recognizes British and American aliases", async () => {
  const { getOnboardingLanguageOptions } = await load();
  for (const query of ["british", "brit", "australia", "Irish", "new zealand"]) {
    assert.equal(getOnboardingLanguageOptions(query, [])[0].code, "en-GB", query);
  }
  assert.equal(getOnboardingLanguageOptions("american", [])[0].code, "en-US");
});

test("an alias never outranks a language's own name or code", async () => {
  const { getOnboardingLanguageOptions } = await load();
  const { searchLanguages } = await import("../../src/utils/languageSupport.ts");
  const registry = require("../../src/config/languageRegistry.json");
  for (const [query, code] of [
    ["ita", "it"],
    ["gre", "el"],
    ["lt", "lt"],
  ]) {
    assert.equal(getOnboardingLanguageOptions(query, [])[0].code, code, query);
    const inSettings = searchLanguages(registry.languages, query, ({ code, label }) => [
      code,
      label,
    ]);
    assert.equal(inSettings[0].code, code, query);
  }
});

test("search keeps existing selections visible and recognizes Hindustani as Hindi", async () => {
  const { getOnboardingLanguageOptions } = await load();
  const options = getOnboardingLanguageOptions("Hind", ["en-US", "es"]);

  assert.deepEqual(
    options.slice(0, 3).map(({ code }) => code),
    ["en-US", "es", "hi"]
  );
});
