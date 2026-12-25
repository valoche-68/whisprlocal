import { createEmptyImportBundle } from "../types.js";
import { parseCsv, parseJsonText } from "../shared/csv.js";
import {
  isLikelyDictionaryTerm,
  mergeImportBundles,
  sanitizeDictionaryWords,
  sanitizeSnippets,
} from "../shared/sanitize.js";
import { loadSelectedEntries } from "../shared/zip.js";
const CSV_HEADER_WORDS = new Set([
  "word",
  "words",
  "phrase",
  "term",
  "vocabulary",
  "misspelling",
  "spoken",
  "from",
  "trigger",
  "correction",
  "replacement",
  "written",
  "output",
  "to",
]);

function isLikelyCsvHeader(row) {
  const firstTwo = row
    .slice(0, 2)
    .map((cell) => cell.trim().toLowerCase())
    .filter(Boolean);
  return firstTwo.length > 0 && firstTwo.every((cell) => CSV_HEADER_WORDS.has(cell));
}

export function parseWisprFlowDictionaryCsv(text) {
  const bundle = createEmptyImportBundle("wispr-flow", { folderName: "Wispr Flow" });
  const { rows, warnings } = parseCsv(text);
  bundle.warnings.push(...warnings);
  if (rows.length === 0) return bundle;

  const startIndex = isLikelyCsvHeader(rows[0]) ? 1 : 0;
  const rawWords = [];
  const rawSnippets = [];

  for (let i = startIndex; i < rows.length; i += 1) {
    const row = rows[i];
    const col0 = (row[0] ?? "").trim();
    const col1 = (row[1] ?? "").trim();
    if (!col0 && !col1) continue;

    if (col0 && col1) {
      if (isLikelyDictionaryTerm(col1)) rawWords.push(col1);
      if (col0.toLowerCase() !== col1.toLowerCase()) {
        rawSnippets.push({ trigger: col0, replacement: col1 });
      }
    } else {
      rawWords.push(col0 || col1);
    }
  }

  const dictResult = sanitizeDictionaryWords(rawWords);
  bundle.dictionary = dictResult.words;
  const snippetResult = sanitizeSnippets(rawSnippets);
  bundle.snippets = snippetResult.snippets;
  if (dictResult.tooLong > 0) {
    bundle.warnings.push({ code: "DICTIONARY_TOO_LONG", detail: String(dictResult.tooLong) });
  }
  return bundle;
}

/**
 * Parse a Wispr Flow official Snippets JSON export (`[{ name, text }]`).
 */
export function parseWisprFlowSnippetsJson(text) {
  const bundle = createEmptyImportBundle("wispr-flow", { folderName: "Wispr Flow" });
  let parsed;
  try {
    parsed = parseJsonText(text);
  } catch {
    throw Object.assign(new Error("Invalid JSON file"), { code: "INVALID_JSON" });
  }

  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.snippets)
      ? parsed.snippets
      : null;
  if (!list) {
    throw Object.assign(new Error("Unrecognized Wispr Flow snippets JSON"), {
      code: "UNRECOGNIZED_FORMAT",
    });
  }

  const rawSnippets = list
    .filter((item) => item && typeof item === "object")
    .map((item) => ({
      trigger: item.name ?? item.trigger ?? item.shortcut ?? "",
      replacement: item.text ?? item.replacement ?? item.expansion ?? "",
    }));

  const snippetResult = sanitizeSnippets(rawSnippets);
  bundle.snippets = snippetResult.snippets;
  if (snippetResult.tooLong > 0) {
    bundle.warnings.push({
      code: "SNIPPET_TRIGGER_TOO_LONG",
      detail: String(snippetResult.tooLong),
    });
  }
  return bundle;
}

export async function importWisprFlowFiles(paths) {
  const { entries, warnings } = await loadSelectedEntries(paths, {
    filter: (rel) => /\.(json|csv)$/i.test(rel),
  });
  const bundles = [];
  for (const [file, buf] of entries) {
    const parse = file.toLowerCase().endsWith(".csv")
      ? parseWisprFlowDictionaryCsv
      : parseWisprFlowSnippetsJson;
    bundles.push(parse(buf.toString("utf8")));
  }
  const merged = mergeImportBundles("wispr-flow", bundles, "Wispr Flow");
  merged.warnings.push(...warnings);
  return merged;
}
