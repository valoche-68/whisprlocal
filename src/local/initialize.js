if (!localStorage.getItem("whisprlocalProfileImported")) {
  const values = window.electronAPI?.readMigrationPreferences?.() || {};
  for (const [key, value] of Object.entries(values))
    if (typeof value === "string") localStorage.setItem(key, value);
  localStorage.setItem("whisprlocalProfileImported", "true");
}
// Remove the one-shot migration file once localStorage holds the imported values
// (and clean up any leftover file on upgraded profiles) so Reset App Data never
// re-imports stale preferences after localStorage is cleared.
window.electronAPI?.consumeMigrationPreferences?.();
// Must be imported before settingsStore. Never import account sessions or cloud secrets.
// A legacy Custom speech setup stored its explicitly configured server under provider keys.
for (const [modeKey, legacy, remote] of [
  ["transcriptionMode", "cloudTranscription", "remoteTranscription"],
  ["uploadTranscriptionMode", "uploadCloudTranscription", "uploadRemoteTranscription"],
]) {
  if (
    localStorage.getItem(modeKey) !== "self-hosted" ||
    localStorage.getItem(`${legacy}Provider`) !== "custom" ||
    localStorage.getItem(`${remote}Url`)?.trim()
  ) continue;
  const legacyUrl = localStorage.getItem(`${legacy}BaseUrl`)?.trim();
  if (!legacyUrl) continue;
  try {
    const url = new URL(legacyUrl);
    const host = url.hostname.replace(/\.+$/, "");
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username || url.password ||
      /(^|\.)(openwhispr|openwhisper)\.com$/i.test(host)
    ) continue;
    localStorage.setItem(`${remote}Url`, legacyUrl);
    const model = localStorage.getItem(`${legacy}Model`);
    if (model && !localStorage.getItem(`${remote}Model`)?.trim())
      localStorage.setItem(`${remote}Model`, model);
  } catch {
    // Leave an invalid legacy value unused.
  }
}
// Protect migrated or existing scope preferences from settingsStore's legacy
// one-shot migrations when migration sentinel flags were absent.
if (localStorage.getItem("meetingFollowsTranscription") !== "false") {
  const hasMeetingTranscriptionConfig = [
    "meetingTranscriptionMode",
    "meetingUseLocalWhisper",
    "meetingWhisperModel",
    "meetingLocalTranscriptionProvider",
    "meetingParakeetModel",
    "meetingCohereModel",
    "meetingRemoteTranscriptionUrl",
  ].some((key) => localStorage.getItem(key) !== null);
  if (!hasMeetingTranscriptionConfig) {
    for (const [src, dst] of [
      ["whisperModel", "meetingWhisperModel"],
      ["localTranscriptionProvider", "meetingLocalTranscriptionProvider"],
      ["parakeetModel", "meetingParakeetModel"],
      ["cohereModel", "meetingCohereModel"],
    ]) {
      const value = localStorage.getItem(src);
      if (value !== null) localStorage.setItem(dst, value);
    }
  }
  localStorage.setItem("meetingFollowsTranscription", "false");
}
if (
  localStorage.getItem("meetingFollowsReasoning") !== "false" &&
  [
    "noteFormattingMode",
    "noteFormattingProvider",
    "noteFormattingModel",
    "noteFormattingRemoteUrl",
  ].some((key) => localStorage.getItem(key) !== null)
) {
  localStorage.setItem("meetingFollowsReasoning", "false");
}
if (localStorage.getItem("uploadTranscriptionMigrated") !== "true") {
  const hasUploadTranscriptionConfig = [
    "uploadTranscriptionMode",
    "uploadUseLocalWhisper",
    "uploadWhisperModel",
    "uploadLocalTranscriptionProvider",
    "uploadParakeetModel",
    "uploadCohereModel",
    "uploadRemoteTranscriptionUrl",
    "uploadRemoteTranscriptionModel",
  ].some((key) => localStorage.getItem(key) !== null);
  if (!hasUploadTranscriptionConfig) {
    for (const [src, dst] of [
      ["whisperModel", "uploadWhisperModel"],
      ["localTranscriptionProvider", "uploadLocalTranscriptionProvider"],
      ["parakeetModel", "uploadParakeetModel"],
      ["cohereModel", "uploadCohereModel"],
      ["transcriptionMode", "uploadTranscriptionMode"],
      ["useLocalWhisper", "uploadUseLocalWhisper"],
    ]) {
      const value = localStorage.getItem(src);
      if (value !== null) localStorage.setItem(dst, value);
    }
  } else if (
    localStorage.getItem("uploadTranscriptionMode") === "local" &&
    localStorage.getItem("uploadSelfHostedMigrated") === null
  ) {
    localStorage.setItem("uploadSelfHostedMigrated", "true");
  }
  localStorage.setItem("uploadTranscriptionMigrated", "true");
}
const modes = [
  "transcriptionMode",
  "meetingTranscriptionMode",
  "uploadTranscriptionMode",
  "cleanupMode",
  "noteFormattingMode",
  "translationMode",
  "chatAgentMode",
  "dictationAgentMode",
  "dictationAgentVisionMode",
];
for (const key of modes) {
  const availableModes = key === "meetingTranscriptionMode" ? ["local"] : ["local", "self-hosted"];
  if (!availableModes.includes(localStorage.getItem(key)))
    localStorage.setItem(key, "local");
}
for (const [key, mode] of [
  ["useLocalWhisper", "transcriptionMode"],
  ["meetingUseLocalWhisper", "meetingTranscriptionMode"],
  ["uploadUseLocalWhisper", "uploadTranscriptionMode"],
])
  localStorage.setItem(key, localStorage.getItem(mode) === "local" ? "true" : "false");
if (localStorage.getItem("_providerSettingsMigrated") !== "1")
  localStorage.setItem("_providerSettingsMigrated", "1");
for (const key of [
  "cloudBackupEnabled",
  "insightsSyncEnabled",
  "telemetryEnabled",
  "isSignedIn",
  "allowOpenAIFallback",
  // Screen-aware inference is not implemented by this local edition.
  "voiceAgentScreenContext",
  "useDictationAgentVisionModel",
])
  localStorage.setItem(key, "false");
localStorage.setItem("authenticationSkipped", "true");
localStorage.setItem("skipAuth", "true");
