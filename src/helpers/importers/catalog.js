// The same allowlist drives the native file chooser and the settings UI.
// No profile locations, directory scanning or renderer-supplied paths.
export const IMPORT_FORMATS = [
  ["generic", "", "csv json txt yaml yml md markdown srt vtt plist"],
  ["markdown-folder", "Markdown / Obsidian", "md markdown txt"],
  ["notion", "Notion", "md markdown csv"],
  ["google-keep", "Google Keep", "json html htm"],
  ["google-docs", "Google Docs / Meet", "docx md markdown html htm"],
  ["gboard", "Gboard", "txt tsv"],
  ["wispr-flow", "Wispr Flow", "csv json"],
  ["macwhisper", "MacWhisper", "json srt vtt md markdown csv txt"],
  ["apple-notes", "Apple Notes", "md markdown html htm txt"],
  ["fireflies", "Fireflies.ai", "json md markdown docx csv srt vtt"],
  ["otter", "Otter.ai", "txt docx srt vtt md markdown"],
].map(([id, name, formats]) => ({ id, name, extensions: [...formats.split(" "), "zip"] }));
