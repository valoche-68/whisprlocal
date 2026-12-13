# Upstream migrations and releases

The repository retains OpenWhispr's history but is an independent regular GitHub repository. `upstream.json` pins the source version, tag and commit. WhisprLocal's own version belongs to `package.json` and follows a separate release sequence.

## WhisprLocal 0.5.2

This maintenance release uses the same OpenWhispr 1.12.6 base. It restores retry after a cancelled or failed Debian update and keeps managed Linux autostart pointed at the active installation across updates and rollbacks. AppImage updates and links require the running executable to be inside its AppDir. The local speech settings now account for the original Cohere model's English fallback in Auto mode when warning about unsupported languages. The CLI routes audio-only history deletion to the audio endpoint, and MCP flags mutating dictionary and snippet operations as potentially destructive. Live captions surface engine errors, and read-aloud keeps line breaks between words.

## WhisprLocal 0.5.1

The reviewed [OpenWhispr 1.12.6](https://github.com/OpenWhispr/openwhispr/releases/tag/v1.12.6) port brings Clean Mode Ribbon 1 for new downloads, the local Whisper dictionary and startup deadline fixes, a speech model compatibility notice, and Linux clipboard and monitor placement fixes. Existing Ribbon installations and model selections keep working. WhisprLocal retains its own updater, KDE shortcuts, live captions, Piper and local or self-hosted routes.

The automatic merge reported conflicts across both local code and features outside this edition. The manual integration keeps the local code paths and leaves out the upstream Wayland shortcut rewrite, Cohere Transcribe 2's new ONNX runtime, hosted providers, and mobile.

## WhisprLocal 0.5.0

This release reviews the desktop upstream through [OpenWhispr 1.12.5](https://github.com/OpenWhispr/openwhispr/releases/tag/v1.12.5). The upstream monitor reported conflicts. The release incorporates reviewed Linux fixes for keyboard Hold, Plasma panel placement, microphone downmix, Note editor formatting and the pinned Whisper engine. It also brings Ribbon 1 through sherpa-onnx and Text Edit through the local llama.cpp cleanup path. The default models and existing user profiles remain intact.

The merge records the upstream review boundary. Its tree contains the selected changes, including the independent updater, read-aloud, captions and the Hugging Face model hub. Apple Neural Engine, mobile, workspace billing and hosted audio changes are outside the integration.

`.github/workflows/upstream.yml` checks stable upstream releases hourly and on manual dispatch. A trusted script from the existing main branch imports the tag without executing its code. Only upstream's package-version metadata is normalized to the preceding upstream version before merging; this avoids changing the downstream identity and does not resolve source conflicts.

A clean migration retains both histories, updates `upstream.json`, pushes `upstream/vX.Y.Z` and opens a draft pull request. A separate read-only job installs and tests the exact pushed commit without publication credentials. Passing checks make the PR ready for review while it still points to that commit. There is no automatic merge.

Conflicts abort the merge, retain the current implementation and commit a report naming the affected files under `.github/upstream-conflicts/`. The PR remains a draft and Actions marks the migration as blocked. Resolve the migration manually, preserve downstream behavior and remove the blocking report before preparing a release. If a run pushed the branch but could not open a pull request, the next run opens a draft for manual review. The monitor preserves existing branches and prior pull requests.

The manual release workflow builds Linux x86_64 `.deb`, AppImage and `.tar.gz` artifacts with SHA256SUMS. Run it on a migration branch to check packaging and the SQLite CPU baseline using a read-only runner. The main branch also uses a separate job to create a draft release from the completed artifacts after the conflict report has been removed. A person reviews and publishes the draft.

GitHub must allow Actions to create pull requests for the monitor to open one. If organization policy prevents this, the workflow fails visibly and requires a repository administrator to adjust that setting.

Before approving a migration or release, verify the retained visual style in French and English, offline inference, configured self-hosting, CLI/MCP, GPU loading/unloading, network destinations, profile migration and updater rollback. Never replace this edition with an unmodified official build.
