import {
  importGenericFiles,
  importMarkdownFolderPaths,
  importMacWhisperFiles,
} from "./sources/companionImporters.js";
import {
  importAppleNotesPaths,
  importFirefliesPaths,
  importOtterPaths,
} from "./sources/additionalImporters.js";
import {
  importGoogleKeepPaths,
  importGoogleDocsPaths,
  importGboardPaths,
} from "./sources/googleImport.js";
import { importNotionPaths } from "./sources/notionImport.js";
import { importWisprFlowFiles } from "./sources/wisprFlowImport.js";
import { mergeImportBundles } from "./shared/sanitize.js";

const importers = new Map([
  ["generic", importGenericFiles],
  ["markdown-folder", importMarkdownFolderPaths],
  ["notion", importNotionPaths],
  ["google-keep", importGoogleKeepPaths],
  ["google-docs", importGoogleDocsPaths],
  ["gboard", importGboardPaths],
  ["wispr-flow", importWisprFlowFiles],
  ["macwhisper", importMacWhisperFiles],
  ["apple-notes", importAppleNotesPaths],
  ["fireflies", importFirefliesPaths],
  ["otter", importOtterPaths],
]);

export async function runImporterForPaths(source, paths) {
  const parse = importers.get(source);
  if (!parse) throw new Error("Unknown import format");
  const parsed = await parse(paths);
  const bundle = mergeImportBundles(source, [parsed], parsed.folderName);
  if (bundle.dictionary.length + bundle.snippets.length + bundle.notes.length > 20000)
    throw Object.assign(new Error("Too many items"), { code: "TOO_MANY_FILES" });
  if (!bundle.dictionary.length && !bundle.snippets.length && !bundle.notes.length)
    throw new Error("No recognized items");
  return bundle;
}
