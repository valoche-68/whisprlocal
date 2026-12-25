# OpenWhispr v1.12.7 → v1.12.8 Commit Audit Register

The range starts after `v1.12.7` (`afa4c34917b64e03b3a7263754f58bd32327394b`) and ends at `v1.12.8` (`58b4c8a60e56e3e1340295bcd886e287a84ec62c`). All 115 non-merge commits appear once, in the order of `git log --reverse --no-merges v1.12.7..v1.12.8`.

The register contains 2 direct ports, 25 adaptations and 88 exclusions. **Ported** identifies a change carried over directly. **Adapted** identifies a partial port or a local implementation of the relevant behavior. **Excluded** identifies work left out of this integration, including features deferred for a separate migration. The decisions describe the Linux source tree. They do not certify every device, model, import format or update package.

| Commit | Title | Status | Rationale / Adaptation Notes |
| --- | --- | --- | --- |
| `7041d206` | chore(deps): bump https-proxy-agent from 7.0.6 to 9.1.0 (#3794) | Excluded | Keep the local proxy stack on the existing 7.x API. No proxy library migration in this port. |
| `e78f7c9a` | fix(onboarding): detect AMD and Intel Vulkan GPU VRAM for local setup (#3808) | Adapted | Read available DRM VRAM values on Linux, reconcile NVIDIA readings and use a vendor-neutral Vulkan setup threshold. An integrated GPU with unknown dedicated memory does not qualify by name alone. |
| `04e031b7` | chore(deps): bump zustand from 5.0.14 to 5.1.0 in /openwhispr-mobile (#3793) | Excluded | Mobile app or mobile workspace change, outside the Linux desktop build. |
| `949d9319` | chore(deps): bump electron-updater from 6.8.9 to 6.8.11 (#3792) | Excluded | Keep the existing Electron updater dependency. The managed Linux exit coordination is handled separately below. |
| `dd15c4c4` | chore(deps-dev): bump prettier from 3.9.4 to 3.10.2 (#3791) | Excluded | Formatting tool upgrade outside the runtime port. |
| `9ce09c3b` | fix(agent): clean up useAgentSurface resize listeners and frame timers on unmount (#3810) | Ported | Cancel scheduled frames and remove resize listeners when the assistant surface unmounts. See `useAgentSurface.test.js`. |
| `d029f179` | fix(transcription): use Cohere API model IDs and migrate saved selections (#3816) | Excluded | No hosted Cohere provider migration. Avoid rewriting saved model choices. |
| `d7d8ed16` | feat(mobile): add iOS Share Extension for phone call recording import (#3726) | Excluded | Mobile app or mobile workspace change, outside the Linux desktop build. |
| `ab14a454` | feat(mobile): add native Ogg-Opus decoding and WhatsApp voice note share import (#3812) | Excluded | Mobile app or mobile workspace change, outside the Linux desktop build. |
| `2d34aa3a` | feat(ios-keyboard): add spatial tap autocorrect and improve swipe decoding (#3811) | Excluded | iOS keyboard or device code, outside the Linux desktop build. |
| `0e842916` | feat: add 2026 OpenWhispr Wrapped banner and story modal (#3815) | Excluded | Annual activity recap and promotional modal are outside the local UI. |
| `59a1dfc6` | fix(mobile): recover iOS keyboard dictation handoffs and gate OpenWhispr Text Edit GGUF models (#3826) | Excluded | Mobile app or mobile workspace change, outside the Linux desktop build. |
| `3077bda1` | fix(mobile): make Wrapped banner and modal fully tappable and fix button styles (#3837) | Excluded | Mobile app or mobile workspace change, outside the Linux desktop build. |
| `187b553e` | fix(mobile): fix iOS call import, assistant selection truncation, and warm-mic heartbeat timer (#3833) | Excluded | Mobile app or mobile workspace change, outside the Linux desktop build. |
| `d2f33b58` | fix(windows): add Vulkan llama signing workflow and surface Smart App Control blocks (#3829) | Excluded | Windows code signing and Smart App Control do not apply to Linux packs. Defer the separate persistent llama Vulkan failure flags until the local retry, upgrade and reset flows can be migrated together. |
| `2ef193e7` | fix(ci): fix Vulkan signing workflow release check exit code and Azure credentials (#3841) | Excluded | CI fix for the Windows signing workflow omitted above. |
| `980030ec` | fix(windows): pin signed Windows Vulkan llama-server b12110 pack (#3843) | Excluded | Signed Windows llama binaries do not replace the pinned Linux pack. |
| `f53eb108` | feat(ios): in-keyboard Apple Intelligence cleanup, cold-start local speech, and fast iOS model downloader (#3827) | Excluded | iOS keyboard or device code, outside the Linux desktop build. |
| `2251600d` | fix(ios-keyboard): prevent premature DirectDictationRuntime init and refresh late documentID route (#3844) | Excluded | iOS keyboard or device code, outside the Linux desktop build. |
| `8cbf7bde` | fix(mobile): unload local ASR models when idle, backgrounded, or under memory pressure (#3845) | Excluded | Mobile app or mobile workspace change, outside the Linux desktop build. |
| `00bc9bc0` | feat(i18n): add Ukrainian (uk) desktop localization (#3821) | Adapted | Register Ukrainian in Electron and the renderer, with translations, prompts and emoji data. Local strings can still use fallback translations. |
| `125951d0` | fix(bedrock): parse non-Anthropic model replies by updating the Bedro… (#3840) | Excluded | Enterprise Bedrock response handling and its SDK upgrade are outside local inference. |
| `04a2ce6a` | feat(onboarding): add top-right UI language switcher (#3857) | Adapted | Add an interface language picker to the existing onboarding shell. Keep UI language separate from the spoken language. |
| `813388a5` | feat(snippets): add expandable editor modal and tabbed preview (#3855) | Adapted | Expand the snippet editor and switch between writing and previewing while keeping local trigger validation. |
| `ca2ba4c0` | fix(snippets): paste a snippet dictated on its own exactly as saved (#3848) | Adapted | Detect an isolated trigger and protect its saved replacement from cleanup. Covered by the standalone snippet and audio manager tests. |
| `b35cb35e` | Omit prompts for self-hosted Parakeet TDT (#3846) | Adapted | Recognize Parakeet model names on self-hosted routes, omit unsupported prompts and show a dictionary notice. |
| `a8d2a4bd` | fix(streaming): prevent Gemini Live dictation cutoffs on idle timeout and mid-session drops (#3865) | Excluded | Gemini Live connection management requires a hosted streaming route. |
| `417db849` | fix(meetings): cap local backlog chunk duration and warn when falling behind (#3853) | Adapted | Bound fresh backlog audio to 29 seconds per chunk, drain remaining chunks at stop, preserve echo evidence and warn when live results fall behind. Keep the existing Linux capture path. |
| `8f879df3` | feat(ios-keyboard): German QWERTZ without umlaut keys, better German autocorrect (#3866) | Excluded | iOS keyboard or device code, outside the Linux desktop build. |
| `da05d867` | feat(dictation): support British English spelling across auto-detect, cleanup, and raw STT (#3856) | Adapted | Add English UK and US spelling choices for dictation, including automatic detection, raw transcripts and cleanup. Respect saved dictionary spellings. |
| `63468eb2` | feat(meetings): add Shared mic toggle for hybrid meeting diarization (#3854) | Excluded | Defer the shared microphone switch. Hybrid voice assignment, echo filtering and speaker identity reconciliation would require a separate migration of the local diarization pipeline. |
| `0b341dd6` | feat(tone-style): add per-app and website dictation rules (#3858) | Excluded | Keep existing tone controls. Per-application and website matching would require additional context collection and rule storage. |
| `6bdb9426` | fix(transcription): harden the self-hosted prompt fallback and Dictionary notice (#3869) | Adapted | Retry a rejected self-hosted prompt without that field and remember successful fallback by endpoint and model for the session. |
| `5213eb3e` | feat(whisper): opt in to unloading the local Whisper model when idle (#3185) | Adapted | Serialize Whisper shutdown and fence restarts and GPU fallback against concurrent stops. Preserve the existing five-second default and `WHISPER_IDLE_TIMEOUT_MS` override. |
| `dd7c560c` | feat(tone-style): match website rules by address on Windows (#3871) | Excluded | Windows address bar matching depends on the excluded website rules. |
| `3eaf2577` | feat(notes): replace blocking onboarding gate with empty-state Templates & Actions showcase (#3870) | Excluded | Retain the local Notes onboarding flow. The upstream templates and actions showcase assumes a different first-run experience. |
| `6201b9a6` | feat(transcription): add opt-in Smart output mode for Gemini BYOK dictation (#3831) | Excluded | Gemini Smart output requires the hosted Gemini dictation route. |
| `ae89116d` | chore(mobile): bump Expo SDK 58 patch versions to match expo-doctor (#3874) | Excluded | Mobile app or mobile workspace change, outside the Linux desktop build. |
| `1a94805e` | fix(mobile): omit prompts for self-hosted Parakeet and retry on 400 prompt rejection (#3867) | Excluded | Mobile app or mobile workspace change, outside the Linux desktop build. |
| `5bfd86c1` | feat(policy): wipe local device data through MDM and workspace removal (#3852) | Excluded | Remote device erasure and workspace removal commands conflict with local control of stored data. |
| `85508419` | feat(writing): add Writing hub with Rewrites tab and custom rewrites (#3860) | Excluded | The Writing hub, custom transformation rules and their shortcuts require a new editor, persistence and navigation model. Existing cleanup controls remain. |
| `04721586` | fix(api-keys): group transcriptions:write with transcriptions:read and show scope names (#3889) | Excluded | Hosted API key scope management has no corresponding local account page. |
| `493a8e32` | fix(mobile): paginate dictation history, harden Notes recording, and sync mobile transcriptions (#3891) | Excluded | Mobile app or mobile workspace change, outside the Linux desktop build. |
| `fc1bdad7` | feat(mac): add custom aurora gradient DMG installer background (#3895) | Excluded | DMG artwork is specific to macOS distribution. |
| `34ff0ff1` | refactor(i18n): standardize user-facing hotkey terminology to shortcut (#3894) | Excluded | Avoid a wholesale terminology change across divergent shortcut labels and translations. |
| `dec515a9` | feat(nav): split Writing hub into standalone sidebar items (#3921) | Excluded | Sidebar links depend on the excluded Writing hub and rewrite editor. |
| `30a1ee62` | fix(ios-keyboard): fix backspace double-delete, space rollover, and missed-space undo (#3917) | Excluded | iOS keyboard or device code, outside the Linux desktop build. |
| `26e27fe4` | refactor(settings): simplify desktop Preferences tab into four groups (#3922) | Excluded | Keep the Linux preferences layout and its existing device and accessibility settings. |
| `d8c5d14b` | feat(import): add competitor data importers and unified Import Hub (#3923) | Adapted | Import explicitly selected local exports through Settings. Preview additions and recheck duplicates inside a transaction before adding dictionary entries, snippets or notes. No automatic discovery of other profiles. |
| `a4b8d72a` | docs(mobile): say Android is live on Google Play and link both stores (#3932) | Excluded | Mobile app or mobile workspace change, outside the Linux desktop build. |
| `218f0ce1` | fix(ios-keyboard): redesign emoji picker to match native iOS layout (#3930) | Excluded | iOS keyboard or device code, outside the Linux desktop build. |
| `17a41ae6` | feat(mobile): align iOS design system with desktop theme tokens and unlock dark mode (#3927) | Excluded | Mobile app or mobile workspace change, outside the Linux desktop build. |
| `e1804eee` | feat(mobile): add Parakeet TDT-CTC 110M as a small English on-device model (#3925) | Excluded | Mobile app or mobile workspace change, outside the Linux desktop build. |
| `57427fdc` | feat(annotate): add circle-to-select screen annotation for coding agents (#3727) | Excluded | Screen annotation and sending captures to coding agents are outside the local workflow. |
| `5fbdb0c1` | feat(ios-keyboard): pin dictation pill to trailing edge in toolbar (#3942) | Excluded | iOS keyboard or device code, outside the Linux desktop build. |
| `2495e6f2` | feat(mobile): add custom Tone & Style rules and keyboard menu language/layout switching (#3940) | Excluded | Mobile app or mobile workspace change, outside the Linux desktop build. |
| `ce95634a` | fix(mobile): get Mobile CI green: dependency audit, typecheck and theme token test (#3951) | Excluded | Mobile app or mobile workspace change, outside the Linux desktop build. |
| `b3c1dd31` | feat(mobile): keyboard assistant uses notes and calendar, and answers questions (#3941) | Excluded | Mobile app or mobile workspace change, outside the Linux desktop build. |
| `262064b7` | fix(cleanup): prevent dictionary prompt leaks and unintended snippet expansion (#3943) | Adapted | Separate dictionary hints from snippet triggers in cleanup, chat and Prompt Studio. Check generated text for prompt leaks and unintended expansions. |
| `d9b638bc` | feat(mobile): keyboard assistant uses the calendar when the app isn't running (#3952) | Excluded | Mobile app or mobile workspace change, outside the Linux desktop build. |
| `60506191` | feat(model-registry): add Claude Sonnet 5.6 (#3948) | Excluded | Hosted Claude model registry entry. The local model catalog stays independent. |
| `e237ce3e` | feat(model-registry): add Claude Opus 5.6 (#3947) | Excluded | Hosted Claude model registry entry. No local weights or loader changes. |
| `c73f096f` | chore(deps-dev): bump eslint-config-prettier in /openwhispr-mobile (#3910) | Excluded | Mobile app or mobile workspace change, outside the Linux desktop build. |
| `c7ad53ef` | chore(deps-dev): bump typescript-eslint from 8.63.0 to 8.76.0 (#3911) | Excluded | Development lint upgrade deferred to separate dependency maintenance. |
| `c165651c` | chore(deps): bump @aws-sdk/credential-providers (#3908) | Excluded | AWS credential provider upgrade is unrelated to local and self-hosted inference. |
| `ef94e359` | feat(agent): hands-free voice calls on the agent window (#3154) | Excluded | Hands-free agent calls introduce a separate voice session and model lifecycle. |
| `37f9e682` | feat(control-panel): add Explore OpenWhispr post-onboarding feature guide (#3955) | Excluded | Promotional guide leads into upstream account and feature screens absent from this edition. |
| `7897cdd4` | nix: update to 1.12.7 (#3809) | Excluded | The upstream Nix package version does not control Linux release artifacts here. |
| `3b935c26` | feat(model-registry): add GPT-6.3 Astra for OpenAI reasoning (#3919) | Excluded | Hosted OpenAI reasoning model listing is outside the local model catalog. |
| `090a096e` | fix(build): use the meeting AEC helper filename for cache checks (#3918) | Ported | Use the actual meeting echo cancellation helper filename for cache checks. See `downloadMeetingAecHelper.test.js`. |
| `d0a9f742` | chore(deps-dev): bump vite from 8.1.6 to 8.4.5 (#3864) | Excluded | Vite version change deferred to build-tool maintenance. |
| `1f736581` | chore(deps-dev): bump semver from 6.3.1 to 6.3.2 in /openwhispr-mobile (#3859) | Excluded | Mobile app or mobile workspace change, outside the Linux desktop build. |
| `4611d792` | fix(windows): grant sandbox read access and explain startup failures (#3878) | Excluded | Windows sandbox ACLs and startup dialogs are platform-specific. |
| `1260c5ca` | fix(calendar): ask to reconnect Outlook when Microsoft refuses the login (#3954) | Excluded | Outlook sign-in and reconnect prompts require Microsoft account integration. |
| `b5485fca` | fix(chat): keep Claude turns from failing after transcript reads or a screenshot (#3949) | Excluded | Claude message formatting after hosted tool and screenshot calls lies outside the supported routes. |
| `42418917` | fix(wipe): register voice-harness and voice-models in local data wipe inventory (#3956) | Excluded | Neither the voice call runtime nor remote wipe inventory is part of this port. |
| `13e74281` | fix(macos): point the settings auto-paste card at App Protection Over… (#3892) | Excluded | macOS App Protection settings do not control Linux paste permissions. |
| `6e6559f8` | test: close SQLite handles before Windows database fixture cleanup (#3957) | Excluded | Windows-specific SQLite fixture cleanup, unrelated to local runtime persistence. |
| `a143fead` | fix(audio): stop AudioManager.cleanup revoking the shared PCM worklet URL (#3935) | Adapted | Centralize the shared PCM worklet URL lifetime so closing one recorder leaves other users working. Omit the wipe inventory changes. See `audioManagerWorkletUrl.test.js`. |
| `d18fbabb` | fix(mobile): record on-device meetings straight to the note's file (#3944) | Excluded | Mobile app or mobile workspace change, outside the Linux desktop build. |
| `4b84d48f` | feat(mobile): streamline iOS onboarding flow (v4) (#3926) | Excluded | Mobile app or mobile workspace change, outside the Linux desktop build. |
| `73a1d1af` | fix(mobile): keep notes syncing past one bad note, and search inside transcripts (#3946) | Excluded | Mobile app or mobile workspace change, outside the Linux desktop build. |
| `8307e737` | test: dispose IPC services before removing Windows user data fixtures (#3959) | Excluded | Windows user-data fixture teardown only. No change to production IPC lifetime. |
| `b6075f7c` | fix(dictation): drop prompted trailing no-speech hallucinations (#3937) | Adapted | Filter brief, low-confidence prompted tails and dictionary echoes. Longer repetitions can still remain. |
| `53e56fe7` | fix(linux): show the app icon in the taskbar instead of a generic one (#3902) | Adapted | Resolve the Linux window icon from the packaged or development assets. Keep WhisprLocal launcher identity and omit upstream OAuth protocol registration. |
| `1302a63c` | test: fix suites that fail on Windows or under Electron's Node (#3960) | Excluded | Upstream Windows and Electron test environment changes do not replace the Linux checks. |
| `c063bde2` | fix(macos): clear skipped Accessibility state on grant and reconcile on continue (#3962) | Excluded | macOS Accessibility grant reconciliation is platform-specific. |
| `bedf539b` | fix(tone): preserve grammatical form of address across cleanup, tones, and rewrites (#3964) | Adapted | Preserve grammatical forms of address during cleanup and rewriting, including tu/vous and du/Sie. Keep existing user prompt overrides. |
| `98105f6b` | fix(cloud): bound cloud-reason timeouts and route streaming WebSockets via system proxy (#3963) | Excluded | Hosted reasoning timeouts and WebSocket proxy routing concern cloud services. |
| `8ace947e` | fix(hotkeys): fix Windows AZERTY/AltGr capture, blocked-listener recovery, and Voice Assistant shortcut prompt (#3961) | Excluded | Windows keyboard layout and listener recovery are platform-specific. Keep the existing Linux shortcut setup instead of the upstream assistant prompt. |
| `5cc15d91` | chore(deps): bump better-auth and @better-auth/sso to 1.7.31 (#3974) | Excluded | No hosted sign-in or SSO dependency update. |
| `0de03c3c` | feat(transcription): Raise CoreML segment cap and add CLI cleanup (#3976) | Adapted | Take the lower silence threshold and separate empty-decode retry threshold in the local Parakeet server. Leave CoreML and the new CLI cleanup path out. |
| `62ae25b0` | perf(macos): Optimize CoreML Parakeet transport, warmup, and window reuse (#3980) | Excluded | CoreML transport and warmup apply to Apple hardware. |
| `c860d769` | fix(build): clean stale SwiftPM cache when CoreML Package.swift changes (#3981) | Excluded | SwiftPM cache cleanup applies to the Apple CoreML build. |
| `ce571b0f` | ci: run the desktop test suite on Windows (#3972) | Excluded | Windows workflow addition outside Linux CI. |
| `72ed1b6f` | fix(mobile): reconnect meetings sooner and replay in small frames (#3945) | Excluded | Mobile app or mobile workspace change, outside the Linux desktop build. |
| `31cd9efe` | ci: require the Windows desktop tests in Desktop CI (#3986) | Excluded | Required Windows check depends on the omitted Windows job. |
| `dfc7234a` | fix(mobile): more accurate meeting transcripts and summaries, and a Stop that returns at once (#3950) | Excluded | Mobile app or mobile workspace change, outside the Linux desktop build. |
| `3b6e328b` | chore(mobile): bump iOS app version to 1.5.0 (#3989) | Excluded | Mobile app or mobile workspace change, outside the Linux desktop build. |
| `d32a3a67` | perf(macos): Pipeline CoreML encoder on GPU and joint on CPU (#3982) | Excluded | Apple CoreML encoder and joint scheduling has no Linux runtime equivalent. |
| `15458b89` | fix(ios-keyboard): keep custom rule out of Tap to speak pill (#3990) | Excluded | iOS keyboard or device code, outside the Linux desktop build. |
| `b2662dec` | feat(desktop): local-first desktop voice control, app launcher, Guide overlay, and cross-platform agents (#3953) | Adapted | Reuse only the standalone stop-phrase matcher from `desktop/voiceStop.mjs` in assistant intent classification. Exclude computer control, app launching and the guide overlay. |
| `fbed021b` | fix(desktop): save unsaved notes and transcripts before quitting, plus upload, sign-in and WAV fixes (#3988) | Adapted | Flush pending editor writes and meeting transcripts before quitting, restarting or installing. Report failed upload note creation and bound WAV reads to available data. Omit sign-in changes. |
| `f3e5c66c` | fix(wrapped): eliminate desktop Wrapped banner CPU leak and blur overhead (#3991) | Excluded | No Wrapped banner or modal to optimize. |
| `f5095d15` | fix(desktop): harden quit save, cross-window sync settling, meeting flush, uploads, tokenStore, and WAV parsing (#3992) | Adapted | Serialize exit requests, retry failed note and transcript saves, preserve late meeting lines and validate truncated WAV headers. Delay the managed Linux updater until final save and file flush. Omit cloud sync and token handling. |
| `26e959c9` | feat(stt): Add shared Silero VAD and natural-pause rolling preview (#3997) | Adapted | Share local Silero inference across separate speech streams, with acoustic fallback and pause-aware preview buffering. Use the existing local model path and release resources at shutdown. |
| `84bc1221` | perf(parakeet): Raise offline sherpa-onnx segment cap to 30s (#3999) | Adapted | Raise the default offline sherpa-onnx cap to 30 seconds. Keep the 15-second Qwen3-ASR limit to reduce truncation risk. |
| `b8c547fe` | fix(macos): Fix CoreML 110M decoder state and Unified cache skips (#4000) | Excluded | CoreML decoder state and Apple model cache logic do not run on Linux. |
| `d809db34` | fix(ios-keyboard): remove icons from Language and Keyboard Layout submenus (#3996) | Excluded | iOS keyboard or device code, outside the Linux desktop build. |
| `82bf717f` | feat(desktop): gate computer control behind a reversible release switch (#4003) | Excluded | A switch for the omitted computer-control feature would expose an unusable option. |
| `3a8e543a` | fix(assistant): fence voice-draft streaming setup on connect timeout and abort (#4004) | Excluded | The upstream voice-draft adapter and hosted streaming cancellation changes are separate from the local recording and preview pipeline. |
| `97e559fb` | Keep assistant answers in the panel unless placement is explicit (#4001) | Adapted | Classify explicit insert and edit requests in the assistant window. Route general answers to the panel and release unused selection sessions. Omit desktop action and capture tools. |
| `d856689e` | chore(release): prepare 1.12.8 (#4005) | Adapted | Record the upstream release as the target of this selective port. Keep independent WhisprLocal versioning, packaging and update feeds. |
| `d4731991` | fix(macos): allow explicit assistant paste in dormant-AX Chromium and Electron apps (#4006) | Excluded | Dormant Accessibility activation in macOS applications has no Linux counterpart. |
| `58b4c8a6` | fix(assistant): support multilingual and natural highlighted-text edit phrasings (#4007) | Adapted | Recognize multilingual requests to edit highlighted text and distinguish questions from edits. Adapt selection prompts and local routing, with assistant delivery tests. |
