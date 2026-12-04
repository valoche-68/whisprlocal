const languageNames = { en: "English", fr: "French", es: "Spanish", pt: "Portuguese" };
const languages = Object.keys(languageNames);

const languageAliases = {
  en: "en",
  english: "en",
  fr: "fr",
  french: "fr",
  francais: "fr",
  français: "fr",
  es: "es",
  spanish: "es",
  castilian: "es",
  espanol: "es",
  español: "es",
  pt: "pt",
  portuguese: "pt",
  portugues: "pt",
  português: "pt",
  german: "de",
  deutsch: "de",
  italian: "it",
  italiano: "it",
  dutch: "nl",
  nederlands: "nl",
  russian: "ru",
  japanese: "ja",
  chinese: "zh",
  mandarin: "zh",
  korean: "ko",
  arabic: "ar",
  turkish: "tr",
  polish: "pl",
  ukrainian: "uk",
  swedish: "sv",
  norwegian: "no",
  danish: "da",
  finnish: "fi",
  greek: "el",
  czech: "cs",
  romanian: "ro",
  hungarian: "hu",
  vietnamese: "vi",
  thai: "th",
  hindi: "hi",
  indonesian: "id",
  hebrew: "he",
  catalan: "ca",
};

function normalizeLanguageCode(value) {
  if (typeof value !== "string") return null;
  const cleaned = value.trim().replace(/^<\|/, "").replace(/\|>$/, "").trim().toLowerCase();
  if (
    !cleaned ||
    cleaned === "auto" ||
    cleaned === "original" ||
    cleaned === "und" ||
    cleaned === "unknown" ||
    cleaned === "multi" ||
    cleaned === "multilingual"
  ) {
    return null;
  }
  if (Object.hasOwn(languageAliases, cleaned)) return languageAliases[cleaned];
  const primary = cleaned.split(/[_-]/)[0];
  if (Object.hasOwn(languageAliases, primary)) return languageAliases[primary];
  if (/^[a-z]{2,3}$/.test(primary)) return primary;
  if (/^[a-z]+$/.test(cleaned)) return cleaned;
  return null;
}

function extractResultLanguage(result) {
  if (!result || typeof result !== "object") return null;
  return normalizeLanguageCode(
    result.detectedLanguage ??
      result.detected_language ??
      result.language ??
      result.lang ??
      result.result?.language
  );
}

function hasTranslatableText(text) {
  return typeof text === "string" && /\p{L}/u.test(text);
}

function resolveTranslationPlan({ text, source, target, detectedLanguage } = {}) {
  if (typeof text !== "string" || !text.trim()) {
    return { skip: true, source: source || "auto", target: target || "original", reason: "empty" };
  }
  if (!target || target === "original") {
    return { skip: true, source: source || "auto", target: "original", reason: "original" };
  }
  const explicitSource = normalizeLanguageCode(source);
  const normalizedTarget = normalizeLanguageCode(target);

  if (explicitSource && normalizedTarget && explicitSource === normalizedTarget) {
    return {
      skip: true,
      source: explicitSource,
      target: normalizedTarget,
      reason: "explicit-same-language",
    };
  }
  if (!hasTranslatableText(text)) {
    return {
      skip: true,
      source: explicitSource || "auto",
      target: normalizedTarget || target,
      reason: "non-linguistic",
    };
  }

  if (!explicitSource) {
    const reported = normalizeLanguageCode(detectedLanguage);
    if (reported) {
      if (normalizedTarget && reported === normalizedTarget) {
        return {
          skip: true,
          source: reported,
          target: normalizedTarget,
          reason: "detected-same-language",
        };
      }
      return {
        skip: false,
        source: reported,
        target: normalizedTarget || target,
        reason: "detected-different-language",
      };
    }
    // Models that return only text cannot confirm the detected source language.
    return { skip: false, source: "auto", target: normalizedTarget || target, reason: "translate" };
  }

  return {
    skip: false,
    source: explicitSource,
    target: normalizedTarget || target,
    reason: "translate",
  };
}

function translationSystemPrompt(source, target, { live = false } = {}) {
  const oneLine = live ? " sur une seule ligne" : "";
  if (target === "fr") {
    const from = { en: "anglais", es: "espagnol", pt: "portugais" }[source];
    return `Traduis le texte${from ? ` ${from}` : ""} en français naturel. Réponds uniquement par la traduction${oneLine}, sans guillemets ni commentaire.`;
  }
  if (target === "es") {
    const from = { en: "inglés", fr: "francés", pt: "portugués" }[source];
    return `Traduce el texto${from ? ` del ${from}` : ""} al español natural. Responde solo con la traducción${live ? " en una sola línea" : ""}, sin comillas ni comentarios.`;
  }
  if (target === "pt") {
    const from = { en: "inglês", fr: "francês", es: "espanhol" }[source];
    return `Traduz o texto${from ? ` de ${from}` : ""} para português natural. Responde apenas com a tradução${live ? " numa única linha" : ""}, sem aspas nem comentários.`;
  }
  const from = languageNames[source];
  return `Translate the${from ? ` ${from}` : ""} text into natural English. Output only the translation${live ? " on one line" : ""}, with no quotes or commentary.`;
}

function translationMessages(text, source, target, { live = false } = {}) {
  return [
    { role: "system", content: translationSystemPrompt(source, target, { live }) },
    { role: "user", content: text },
  ];
}

function translationPrompt(text, source, target) {
  const quoted = text.replaceAll('"""', '" " "');
  if (target === "fr") {
    const input = { en: "anglais", es: "espagnol", pt: "portugais" }[source] ?? "fourni";
    return `Traduis le texte ${input} suivant en français. Écris uniquement le texte en français.\n\nTexte ${input} : """${quoted}"""\nTraduction française :`;
  }
  if (target === "es") {
    return `Traduce el siguiente texto al español. Escribe solo la traducción en español.\n\nTexto original: """${quoted}"""\nTraducción al español:`;
  }
  if (target === "pt") {
    return `Traduz o texto seguinte para português. Escreve apenas a tradução em português.\n\nTexto original: """${quoted}"""\nTradução em português:`;
  }
  return `Translate the following ${languageNames[source] || "source"} text to English. Write only the English translation.\n\nSource: """${quoted}"""\nEnglish translation:`;
}

function translationMaxTokens(text, { live = false } = {}) {
  const length = typeof text === "string" ? text.trim().length : 0;
  if (live) return Math.min(256, Math.max(48, Math.ceil(length * 0.7) + 32));
  return Math.min(768, Math.max(96, Math.ceil(length * 0.85) + 64));
}

function stripThinking(text) {
  if (typeof text !== "string") return "";
  const innermostClosed = /<think>(?:(?!<think>)[\s\S])*?<\/think>/i;
  let out = text;
  let next = out.replace(innermostClosed, "");
  while (next !== out) {
    out = next;
    next = out.replace(innermostClosed, "");
  }
  return next
    .replace(/<think>[\s\S]*$/i, "")
    .replace(/<\/think>/gi, "")
    .trim();
}

function cleanTranslationOutput(text, { live = false, sourceText = "" } = {}) {
  let out = stripThinking(text);
  if (!out) return "";
  if (out.startsWith('"""') && out.endsWith('"""') && out.length > 6) {
    out = out.slice(3, -3).trim();
  }
  const sourceTrimmed = typeof sourceText === "string" ? sourceText.trim() : "";
  const wrappedInQuotes =
    out.length > 2 &&
    ((out.startsWith('"') && out.endsWith('"')) || (out.startsWith("«") && out.endsWith("»")));
  const sourceWasQuoted = sourceTrimmed.startsWith('"') || sourceTrimmed.startsWith("«");
  if (wrappedInQuotes && !sourceWasQuoted) {
    out = out.slice(1, -1).trim();
  }
  if (live) {
    out = out
      .replace(/\s*\r?\n+\s*/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }
  return out;
}

function languageOfVoice(voice) {
  return (voice.locale || voice.language || "").split(/[_-]/)[0].toLowerCase();
}

function chooseVoice(installed, preferred, language) {
  const voice = installed.find(({ id }) => id === preferred);
  if (!languages.includes(language)) return voice;
  if (voice && (!languageOfVoice(voice) || languageOfVoice(voice) === language)) return voice;
  return installed.find((entry) => languageOfVoice(entry) === language);
}

module.exports = {
  languageNames,
  languages,
  normalizeLanguageCode,
  extractResultLanguage,
  hasTranslatableText,
  resolveTranslationPlan,
  translationSystemPrompt,
  translationMessages,
  translationPrompt,
  translationMaxTokens,
  cleanTranslationOutput,
  chooseVoice,
};
