const languageNames = { en: "English", fr: "French", es: "Spanish", pt: "Portuguese" };
const languages = Object.keys(languageNames);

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

function languageOfVoice(voice) {
  return (voice.locale || voice.language || "").split(/[_-]/)[0].toLowerCase();
}

function chooseVoice(installed, preferred, language) {
  const voice = installed.find(({ id }) => id === preferred);
  if (!languages.includes(language)) return voice;
  if (voice && (!languageOfVoice(voice) || languageOfVoice(voice) === language)) return voice;
  return installed.find((entry) => languageOfVoice(entry) === language);
}

module.exports = { languageNames, languages, translationPrompt, chooseVoice };
