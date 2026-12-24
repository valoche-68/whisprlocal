const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const preflightChecks = [
  ["scripts/sync-model-registry.mjs", "--check"],
  ["scripts/check-i18n.js", "--local-edition"],
  // After npm ci --ignore-scripts, the first Electron import fetches the binary.
  // Resolve it once before parallel test workers race to install the same files.
  ["-e", 'require("electron")'],
];
for (const args of preflightChecks) {
  const result = spawnSync(process.execPath, args, { stdio: "inherit" });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
const files = fs
  .readdirSync("test/helpers")
  .filter((f) =>
    /^(whisper|llama|gpu|cliBridge|localServer|clipboardRestore|transcriptionRoute|selfHosted|transcriptionAuth|linuxAutostart|linuxAppImage|linuxUrlSchemeHandler).*\.test\.js$/.test(
      f
    )
  )
  .map((f) => "test/helpers/" + f);
files.push(
  "test/scripts/verifyLinuxSqlite.test.js",
  "test/scripts/buildLinuxTextMonitor.test.js",
  "test/scripts/downloadSherpaOnnx.test.js",
  "test/scripts/downloadUtils.test.js",
  "test/helpers/downloadUtils.test.js",
  "test/helpers/audioStorageDeletion.test.js",
  "test/helpers/audioStorageFilename.test.js",
  "test/helpers/retentionSettings.test.js",
  "test/helpers/transcriptRetention.test.js",
  "test/helpers/modelDirUtils.test.js",
  "test/helpers/selectionManager.test.js",
  "test/helpers/autoStartPolicy.test.js",
  "test/helpers/xwayland.test.js",
  "test/helpers/linuxGpuCompositing.test.js",
  "test/helpers/settingsStoreSpeechDeletion.test.js",
  "test/hooks/modelDownloadErrors.test.js",
  "test/helpers/secretKeys.test.js",
  "test/helpers/localEditionDatabase.test.js",
  "test/helpers/updater.test.js",
  "test/hooks/useUpdaterInstallation.test.js",
  "test/helpers/kdeRetiredAgentShortcut.test.js",
  "test/helpers/qdrantManager.test.js",
  "test/helpers/uiLanguageStartup.test.js",
  "test/components/onboardingFlow.test.js",
  "test/components/setupEligibility.test.js",
  "test/components/localIntegrations.test.js",
  "test/components/toneStyleSection.test.js",
  "test/components/localDictationAgentSettings.test.js",
  "test/helpers/huggingFaceWhisperHub.test.js",
  "test/helpers/huggingFacePagingIpc.test.js",
  "test/helpers/localGgufModels.test.js",
  "test/helpers/localModelPolicyGate.test.js",
  "test/helpers/modelManagerBridgeDownloadStatus.test.js",
  "test/helpers/trayQuickActions.test.js",
  "test/components/localAccessibilityModels.test.js",
  "test/components/huggingFaceWhisperBrowser.test.js",
  "test/components/localModelPickerImported.test.js",
  "test/components/whisperModelImportPicker.test.js",
  "test/components/notesOnboardingLocal.test.js",
  "test/components/insightsCacheWiring.test.js",
  "test/components/backgroundModelDownloadTray.test.js",
  "test/components/localOffInstalledModels.test.js",
  "test/components/richTextEditorBlocks.test.js",
  "test/helpers/plasmaWorkAreas.test.js",
  "test/helpers/localWhisperDictionary.test.js",
  "test/helpers/parakeetModelManifest.test.js",
  "test/helpers/parakeetModelDeletion.test.js",
  "test/helpers/retiredLocalModels.test.js",
  "test/helpers/deviceCleanupContract.test.js",
  "test/helpers/parakeetModelRegistry.test.js",
  "test/helpers/parakeetWsStartup.test.js",
  "test/helpers/mainWindowPlacementCoordinator.test.js",
  "test/helpers/windowManagerDictationWindow.test.js",
  "test/helpers/windowManagerMeetingNotification.test.js",
  "test/helpers/notificationTimer.test.js",
  "test/helpers/windowManagerWorkAreaCorrection.test.js",
  "test/utils/unsupportedSpeechLanguages.test.js",
  "test/helpers/linuxKeyListenerHotkey.test.js",
  "test/helpers/linuxKeyListenerRelease.test.js",
  "test/helpers/hotkeyModeInfoIpc.test.js",
  "test/helpers/hotkeyActivationMode.test.js",
  "test/helpers/hotkeyStartup.test.js",
  "test/helpers/hotkeySlotRollback.test.js",
  "test/helpers/kdeShortcutPushToTalk.test.js",
  "test/helpers/hotkeyGnomeKeymapReasons.test.js",
  "test/helpers/gnomeGlobalShortcutsPortal.test.js",
  "test/helpers/gnomeShortcutFormat.test.js",
  "test/helpers/gnomeShortcutKeymap.test.js",
  "test/helpers/linuxPortalAudioManager.test.js",
  "test/helpers/linux-system-audio-helper.test.js",
  "test/services/importedLocalGgufRoutes.test.js",
  "test/services/promptStudioSelfHosted.test.js",
  "test/utils/withHttpsScheme.test.js",
  "test/helpers/linuxHotkeyRefusalRenderer.test.js",
  "test/helpers/linuxKeyManager.test.js",
  "test/helpers/pushToTalkForceStop.test.js",
  "test/helpers/markdownToPlainText.test.js",
  "test/helpers/mediaPlayer.test.js",
  "test/helpers/useAudioRecordingMediaSession.test.js",
  "test/helpers/transcriptJoiner.test.js",
  "test/helpers/hyprlandConfigPersistence.test.js",
  "test/helpers/meetingLocalChunk.test.js",
  "test/helpers/meetingLocalStopRace.test.js",
  "test/helpers/meetingSpeakerReconcile.test.js",
  "test/helpers/meetingDiarizationEpochTimestamps.test.js",
  "test/helpers/audioManagerCancelLifecycle.test.js",
  "test/helpers/audioManagerInterruptedRecording.test.js",
  "test/helpers/audioManagerPasteRecovery.test.js",
  "test/helpers/audioManagerPcmTapLifecycle.test.js",
  "test/helpers/audioManagerPipelineOptions.test.js",
  "test/scripts/downloadWhisperCpp.test.js",
  "test/helpers/llamaPromptLookup.test.js",
  "test/components/orukeetOrganization.test.js",
  "test/config/localSetup.test.js",
  "test/config/cleanupPromptProfiles.test.js",
  "test/services/localCleanupPromptProfile.test.js",
  "test/utils/cleanupOutput.test.js",
  "test/utils/splitAtSentenceEnds.test.js"
);
const os = require("node:os");
const path = require("node:path");
const cache = fs.mkdtempSync(path.join(os.tmpdir(), "whisprlocal-tests-"));
const result = spawnSync(process.execPath, ["--import", "tsx", "--test", ...files], {
  stdio: "inherit",
  env: {
    ...process.env,
    REQUIRE_DB_TESTS: "1",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    XDG_CACHE_HOME: cache,
    DESKTOP_SESSION: "",
    XDG_SESSION_DESKTOP: "",
    KDE_FULL_SESSION: "",
    KDE_SESSION_VERSION: "",
    XDG_SESSION_TYPE: "x11",
    WAYLAND_DISPLAY: "",
    XDG_CURRENT_DESKTOP: "",
  },
});
fs.rmSync(cache, { recursive: true, force: true });
process.exitCode = result.status ?? 1;
