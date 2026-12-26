# Upstream migrations and releases

The repository retains OpenWhispr's history but is an independent regular GitHub repository. `upstream.json` pins the source version, tag and commit. WhisprLocal's own version belongs to `package.json` and follows a separate release sequence.

## OpenWhispr 1.12.8 integration for WhisprLocal 0.5.5

WhisprLocal 0.5.5 tracks [OpenWhispr 1.12.8](https://github.com/OpenWhispr/openwhispr/releases/tag/v1.12.8) at `58b4c8a60e56e3e1340295bcd886e287a84ec62c`. The [automated attempt](https://github.com/valoche-68/whisprlocal/actions/runs/51645877833) stopped at 579 conflicting paths. The draft branch contains a conflict report. The reviewed port on main records the upstream commit as a parent so that the next patch starts from this boundary.

- Dictation uses a shared Silero speech detector with separate audio streams, previews at natural pauses, longer Parakeet segments and more reliable cancellation. Whisper keeps the local five-second idle default.
- Notes and meeting transcripts save before shutdown. A managed Linux update waits for the final save. Local imports offer a preview and check duplicates again on confirmation.
- The snippet editor previews expansions. English spelling can follow the transcript or use a British or American preference. The assistant keeps general replies in its panel.
- Setup adds an interface language selector, Ukrainian translations and better detection of Vulkan memory on AMD and Intel systems.

WhisprLocal also isolates the home and cache used by the desktop test suite. Linux packaging checks the application archive and resources for accidentally included Whisper and GGUF weights. Users download these models separately after installation.

The [commit register](upstream-audit-v1.12.8.md) covers all 115 changes reviewed, including deferred features. WhisprLocal 0.5.4 used the previous upstream boundary.

## WhisprLocal 0.5.4

This maintenance release keeps the OpenWhispr 1.12.7 source pin from 0.5.3. It improves recording deletion and retention, refreshes on-device statistics after a history change, and preserves speaker names when a meeting transcript is finalized. Model downloads handle interruptions and compressed archives, and the Hub checks the local inventory before offering removal. Linux updates keep the selected package throughout a transfer. The website build checks package links and installation commands against the latest stable release.

## OpenWhispr 1.12.7 integration for WhisprLocal 0.5.3

This integration reviews the desktop upstream through [OpenWhispr 1.12.7](https://github.com/OpenWhispr/openwhispr/releases/tag/v1.12.7) (`afa4c34917b64e03b3a7263754f58bd32327394b`) for WhisprLocal `0.5.3`. The automated `upstream/v1.12.7` monitor branch reported 111 conflicting files across local adaptations and out-of-scope features; this manual integration selectively ports reviewed Linux and local/self-hosted improvements and records the reviewed upstream boundary via `git merge --no-ff -s ours v1.12.7`.

Ported and adapted changes cover:

- **Linux desktop & packaging**: PipeWire `Music` media role for Bluetooth A2DP during meetings, AT-SPI active-window focus tracking and `U+FFFC` rich-text expansion for auto-learn, Hyprland XWayland fractional scale forwarding, non-preemptive Wayland `xdotool` probing (KDE/Hyprland PID lookup without XWayland probes), Debian 13 `.deb` `ydotool` moved to `Recommends`, direct D-Bus MPRIS pause/resume with recording session IDs and bounded timeouts, ISO `IntlBackslash` (`<`) hotkey support across `HotkeyInput`/KDE/GNOME/Hyprland/`linux-key-listener`/`hotkeyManager`, and Hyprland Lua `pcall(dofile, ...)` loading with stale `require` migration.
- **Local STT, GPU packs, uploads & meetings**: direct GitHub release CDN downloads for pinned CUDA/Vulkan packs (bypassing `api.github.com` 403 limits), per-request `max_context=0` for Whisper recordings over 2 minutes plus Whisper/process lifecycle hardening, script-aware segment joining (`transcriptJoiner` + CJK `smartSpacing` curly quotes/ellipsis), local Sherpa/Parakeet upload progress + abort forwarding + `stopSignal` hardening, multi-threaded below-normal-priority diarization, Silero VAD `new_h`/`new_c` LSTM state preservation and in-place transient profile upgrade, post-call one-to-one voiceprint assignment (`assignProfilesToVoices`), pause-aligned local meeting chunking with overlap seam stitching (`meetingLocalChunk`), and LLM speaker turn coalescing (`coalesceTurns`).
- **Audio, languages, endpoints & utilities**: microphone alias normalization and dropdown stability (preserving WhisprLocal's Radix `<Select>` UI), Basque (`eu`) language support and Latin script classification, Simplified Chinese `么` preservation, scheme-less endpoint HTTPS normalization (preserving WhisprLocal 0.5.2 unsafe-scheme guards), colonless timezone preservation and negative timestamp clamping in note exports, control-character sanitization in markdown mirror slugs, `CommandOrControl+=` View menu zoom-in, platform-aware `killProcess`, and shell-free `execFileSync` archive extraction in `scripts/lib/download-utils.js`.

Excluded categories: mobile (`openwhispr-mobile/`), cloud/accounts/auth/billing/telemetry/online gateway diarization, Windows/macOS-only code and Windows-host test portability, screen-context screenshot fallback (`voiceAgentScreenContext` is disabled by design in WhisprLocal), unported upstream subsystems (`CohereOnnxServer`, SnippetsView modal popover, summary-diarization "Generate now" overlay), Nix/model-registry/upstream workflow metadata, and routine Dependabot package bumps.

See the complete 58-commit decision register in [docs/upstream-audit-v1.12.7.md](upstream-audit-v1.12.7.md).

## WhisprLocal 0.5.2

This maintenance release uses the same OpenWhispr 1.12.6 base. It restores retry after a cancelled or failed Debian update and keeps managed Linux autostart pointed at the active installation across updates and rollbacks. AppImage updates and links require the running executable to be inside its AppDir. The local speech settings now account for the original Cohere model's English fallback in Auto mode when warning about unsupported languages. The CLI routes audio-only history deletion to the audio endpoint, and MCP flags mutating dictionary and snippet operations as potentially destructive. Live captions surface engine errors, and read-aloud keeps line breaks between words.

## WhisprLocal 0.5.1

The reviewed [OpenWhispr 1.12.6](https://github.com/OpenWhispr/openwhispr/releases/tag/v1.12.6) port brings Clean Mode Ribbon 1 for new downloads, the local Whisper dictionary and startup deadline fixes, a speech model compatibility notice, and Linux clipboard and monitor placement fixes. Existing Ribbon installations and model selections keep working. WhisprLocal retains its own updater, KDE shortcuts, live captions, Piper and local or self-hosted routes.

The automatic merge reported conflicts across both local code and features outside this edition. The manual integration keeps the local code paths and leaves out the upstream Wayland shortcut rewrite, Cohere Transcribe 2's new ONNX runtime, hosted providers, and mobile.

## WhisprLocal 0.5.0

This release reviews the desktop upstream through [OpenWhispr 1.12.5](https://github.com/OpenWhispr/openwhispr/releases/tag/v1.12.5). The upstream monitor reported conflicts. The release incorporates reviewed Linux fixes for keyboard Hold, Plasma panel placement, microphone downmix, Note editor formatting and the pinned Whisper engine. It also brings Ribbon 1 through sherpa-onnx and Text Edit through the local llama.cpp cleanup path. The default models and existing user profiles remain intact.

The merge records the upstream review boundary. Its tree contains the selected changes, including the independent updater, read-aloud, captions and the Hugging Face model hub. Apple Neural Engine, mobile, workspace billing and hosted audio changes are outside the integration.

## Preparing future patches

`.github/workflows/upstream.yml` checks stable upstream releases hourly and on manual dispatch. The trusted script from main prepares a temporary commit on top of the new tag. It sets package version fields to their common-ancestor values and restores only `openwhispr-mobile/` from that ancestor. This removes mobile changes from the desktop patch while preserving local files and the real upstream history. Desktop conflicts still require review.

When GitHub limits anonymous API access on an installed Linux system, the managed archive and Debian updaters can also discover the stable version from the published `SHA256SUMS`. Both verify the selected artifact against the checksum file for the exact version before installing.

A clean migration retains both histories, updates `upstream.json`, pushes `upstream/vX.Y.Z` and opens a draft pull request. A separate read-only job installs and tests the exact pushed commit without publication credentials. Passing checks make the PR ready for review while it still points to that commit. There is no automatic merge.

Conflicts abort the merge, retain the current implementation and commit a report naming the affected files under `.github/upstream-conflicts/`. The PR remains a draft and Actions marks the migration as blocked. Resolve the migration manually, preserve downstream behavior and remove the blocking report before preparing a release. If a run pushed the branch but could not open a pull request, the next run opens a draft for manual review. The hourly run reports an existing PR without duplicating it or reopening a closed review. To retry, run **Review new OpenWhispr releases** manually on main. An existing branch must contain the official commit, a matching `upstream.json` and no blocking report to reach validation. The workflow reuses an open PR, or can prepare a fresh one if the prior review was closed. It never overwrites a migration branch.

The manual release workflow builds Linux x86_64 `.deb`, AppImage and `.tar.gz` artifacts with SHA256SUMS. Run it on a migration branch to check packaging and the SQLite CPU baseline using a read-only runner. The main branch also uses a separate job to create a draft release from the completed artifacts after the conflict report has been removed. A person reviews and publishes the draft.

GitHub must allow Actions to create pull requests for the monitor to open one. If organization policy prevents this, the workflow fails visibly and requires a repository administrator to adjust that setting.

Before approving a migration or release, verify the retained visual style in French and English, offline inference, configured self-hosting, CLI/MCP, GPU loading/unloading, network destinations, profile migration and updater rollback. Never replace this edition with an unmodified official build.
