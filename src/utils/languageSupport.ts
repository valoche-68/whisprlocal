import registry from "../config/languageRegistry.json";

function buildLanguageSet(key: "whisper" | "assemblyai"): Set<string> {
  const set = new Set<string>();
  for (const lang of registry.languages) {
    if (lang[key]) {
      set.add(lang.code);
      const base = lang.code.split("-")[0];
      if (base !== lang.code) set.add(base);
    }
  }
  return set;
}

const WHISPER_LANGUAGES = buildLanguageSet("whisper");
const ASSEMBLYAI_UNIVERSAL3_PRO_LANGUAGES = buildLanguageSet("assemblyai");

const LANGUAGE_INSTRUCTIONS: Record<string, string> = Object.fromEntries(
  registry.languages
    .filter(
      (l): l is typeof l & { instruction: string } =>
        "instruction" in l && typeof l.instruction === "string"
    )
    .map((l) => [l.code, l.instruction])
);

const LANGUAGE_INSTRUCTION_BY_LOWER: Record<string, string> = Object.fromEntries(
  Object.entries(LANGUAGE_INSTRUCTIONS).map(([code, instruction]) => [
    code.toLowerCase(),
    instruction,
  ])
);

const LANGUAGE_SEARCH_ALIASES: Record<string, string> = {
  "en-GB": "british great britain england australian new zealand commonwealth irish scottish",
  "en-US": "american",
  hi: "hindustani",
};

/**
 * Languages matching a picker's search: those whose code or name contains it, then
 * those with an alias word starting with it, so an alias never outranks a name.
 */
export function searchLanguages<T>(
  languages: readonly T[],
  query: string,
  getCodeAndNames: (language: T) => [code: string, ...names: string[]]
): T[] {
  const normalized = query.trim().toLocaleLowerCase();
  const byName: T[] = [];
  const byAlias: T[] = [];
  for (const language of languages) {
    const terms = getCodeAndNames(language);
    if (terms.some((term) => term.toLocaleLowerCase().includes(normalized))) byName.push(language);
    else if (` ${LANGUAGE_SEARCH_ALIASES[terms[0]] ?? ""}`.includes(` ${normalized}`))
      byAlias.push(language);
  }
  return [...byName, ...byAlias];
}

export function getBaseLanguageCode(language: string | null | undefined): string | undefined {
  if (typeof language !== "string") return undefined;
  const base = language.trim().replace(/_/g, "-").split("-")[0].toLowerCase();
  return !base || base === "auto" ? undefined : base;
}

export function getLanguageInstruction(language: string | undefined): string {
  if (!language) return "";
  const normalized = language.trim().replace(/_/g, "-");
  if (!normalized) return "";
  return (
    LANGUAGE_INSTRUCTIONS[normalized] ||
    LANGUAGE_INSTRUCTION_BY_LOWER[normalized.toLowerCase()] ||
    buildGenericInstruction(normalized)
  );
}

function buildGenericInstruction(langCode: string): string {
  const template = registry._genericTemplate || "";
  return template.replace("{{code}}", langCode);
}

// The languages a speech model would be asked to transcribe that it doesn't support:
// the selected language, or under auto the languages the user said they speak.
export function getUnsupportedSpeechLanguages(
  supported: ReadonlySet<string>,
  preferredLanguage: string | null | undefined,
  spokenLanguages: readonly string[] | null | undefined
): string[] {
  const expected = getBaseLanguageCode(preferredLanguage)
    ? [preferredLanguage as string]
    : Array.isArray(spokenLanguages)
      ? spokenLanguages
      : [];
  const seen = new Set<string>();
  const unsupported: string[] = [];
  for (const code of expected) {
    const base = getBaseLanguageCode(code);
    if (!base || supported.has(base)) continue;
    const normalized = code.trim().replace(/_/g, "-");
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unsupported.push(normalized);
  }
  return unsupported;
}

const DISPLAY_NAME_TAG_ALIASES: Record<string, string> = {
  "zh-cn": "zh-Hans",
  "zh-tw": "zh-Hant",
};

export function formatLanguageList(languageTags: readonly string[], uiLanguage = "en"): string {
  const locale =
    typeof uiLanguage === "string" && uiLanguage.trim()
      ? uiLanguage.trim().replace(/_/g, "-")
      : "en";
  let names: Intl.DisplayNames | null = null;
  try {
    names = new Intl.DisplayNames([locale], { type: "language", fallback: "none" });
  } catch {
    names = null;
  }
  const labels = languageTags
    .map((tag) => {
      if (typeof tag !== "string") return "";
      const bcp47 = tag.trim().replace(/_/g, "-");
      if (!bcp47) return "";
      const displayTag = DISPLAY_NAME_TAG_ALIASES[bcp47.toLowerCase()] ?? bcp47;
      if (names && displayTag) {
        try {
          const named = names.of(displayTag);
          if (named) return named;
        } catch {
          // Fall through to registry lookup for non-BCP-47 inputs.
        }
      }
      const exact = getLanguageLabel(bcp47);
      if (exact !== bcp47) return exact;
      const base = getBaseLanguageCode(bcp47);
      const baseLabel = base ? getLanguageLabel(base) : "";
      return baseLabel && baseLabel !== base ? baseLabel : bcp47;
    })
    .filter(Boolean);
  if (labels.length === 0) return "";
  try {
    return new Intl.ListFormat(locale, { type: "conjunction" }).format(labels);
  } catch {
    return labels.join(", ");
  }
}

export function getLanguageLabel(code: string | null | undefined): string {
  if (!code) return "";
  const entry = registry.languages.find((l) => l.code === code);
  return entry?.label ?? code;
}

export { WHISPER_LANGUAGES, ASSEMBLYAI_UNIVERSAL3_PRO_LANGUAGES };
