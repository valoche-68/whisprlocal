# WhisprLocal

**Your voice, your machine, your models.** An independent Linux desktop edition of [OpenWhispr](https://github.com/OpenWhispr/openwhispr), focused on local and explicitly configured self-hosted inference.

[Français](README.fr.md) · [Website](https://valoche-68.github.io/whisprlocal/) · [Downloads](https://github.com/valoche-68/whisprlocal/releases) · [Contributing](.github/CONTRIBUTING.md) · [Upstream tracking](docs/UPSTREAM.md)

> WhisprLocal is an independent derivative. It is **not affiliated with, endorsed by, or operated by OpenWhispr, Gizmo Labs, or OpenAI**. Whisper is a model originally released by OpenAI; using it does not imply any affiliation.

The development branch integrates selected Linux and local-mode changes through **OpenWhispr 1.12.7**. See the [integration notes](docs/UPSTREAM.md) and source pin in [`upstream.json`](upstream.json).

## What stays familiar

The official layout, themes, new assistant window and local setup screen are retained. Dictation, keyboard shortcuts, clipboard and automatic paste, notes, meetings, audio-file imports, dictionary, snippets, assistants and local usage statistics work with local models or supported self-hosted endpoints.

Whisper unloads after the complete transcription finishes: **5 seconds by default**, with 5 / 10 / 30 / 60 / 300 second choices and a persistent on/off switch. Settings take effect immediately. The next dictation reloads the model. Official CUDA packs bundle their CUDA 12 runtime libraries; no Python environment is required.

## What is different

| Included                                            | Removed                                                          |
| --------------------------------------------------- | ---------------------------------------------------------------- |
| Local speech and language models                    | Accounts, login and official synchronization                     |
| Self-hosted servers and optional server credentials | AI cloud providers and provider API keys                         |
| Authenticated loopback API                          | Subscriptions, billing, plans and team workspaces                |
| Bundled CLI and MCP over stdio                      | Remote MCP and the cloud CLI                                     |
| Model and GPU engine downloads                      | Account-based calendar and third-party connectors                |
| Local usage statistics                              | Telemetry and diagnostic uploads, with no switch to restore them |

The assistant supports text workflows with local and self-hosted models. Live meeting transcription uses local models.

## Supported platform

**Linux x86_64 only.** Windows, macOS and Android are not supported or published by this project. Historical cross-platform source remains in the upstream history. GPU acceleration is optional; supported NVIDIA hardware uses the complete official CUDA pack, and CPU inference remains available.

## Install

Download the `.deb`, `.AppImage` or `.tar.gz` and `SHA256SUMS` from this repository's [Releases](https://github.com/valoche-68/whisprlocal/releases). Verify downloaded artifacts before installation:

```sh
sha256sum --check SHA256SUMS --ignore-missing
```

For Debian packages, use your distribution's package installer. For AppImage, make the file executable and launch it. AppImage may require your distribution's FUSE compatibility package.

For an unpacked installation in your user account, extract the archive and run **`resources/install.sh` inside its extracted application folder**. It installs versioned files under `~/.local/opt/WhisprLocal`, creates a menu entry and links `~/.local/bin/whisprlocal`. Ensure `~/.local/bin` is on your `PATH`.

No model is downloaded automatically merely to import an existing profile. The existing compatible OpenWhispr model cache is reused. Model and engine downloads require a network connection; transcription with downloaded local models works offline.

## Keep your existing settings

Updates from WhisprLocal 0.1.0 use the existing WhisprLocal profile and model cache. The migration command below is for importing a profile from OpenWhispr.

Close OpenWhispr and WhisprLocal first. From the new extracted application, run:

```sh
./whisprlocal --cli profile migrate "$HOME/.config/open-whispr"
```

This creates a private full backup, then imports selected preferences, shortcuts, the local database and retained audio into **`~/.config/whisprlocal`**. Existing destination profiles are never overwritten. Cookies, account sessions, cloud credentials, synchronization identities and private logs are excluded. Compatible GPU packs are preserved; outdated packs must be replaced with complete official packs. Self-hosted server credentials may need to be entered again when the old application encrypted them using its account-specific storage.

The original profile and installation are preserved. Read the private `migration-report.json` in the new profile for your backup location. Never upload a profile, backup, token, private log or model to this repository.

## CLI, API and MCP

The desktop application must be open. The bundled client uses the application's authenticated local bridge; no npm CLI, online account or cloud key is needed.

```sh
whisprlocal --cli notes list
whisprlocal --cli notes search --q "meeting"
whisprlocal --cli dictionary list
whisprlocal --cli history list
whisprlocal --cli transcribe file /absolute/path/audio.wav --language fr
whisprlocal --cli --help
```

API operations include notes (list/search/read/create/update/delete), folders (list/create), dictionary and snippets (list/update), history (list/read/delete/delete audio) and file transcription with installed models. Run `--help` for flags and JSON input. The bridge binds to **127.0.0.1** and writes its technical token to `~/.whisprlocal/cli-bridge.json` with mode **0600**. The CLI and MCP read it automatically. Do not share this file.

For an MCP client, use the **absolute path to your installed executable**. The Integrations screen provides a configuration to copy:

```json
{
  "mcpServers": {
    "whisprlocal": {
      "command": "/home/your-user/.local/bin/whisprlocal",
      "args": ["--mcp"]
    }
  }
}
```

MCP uses newline-delimited JSON-RPC over stdio. Tool calls modify the same local data as the desktop application; configure your MCP client's approval settings accordingly. Both clients give an explicit error when WhisprLocal is closed.

## Live captions and read aloud

Use **Live captions** below Integrations to caption the default audio output, or choose a specific output under Settings. After allowing captions in Settings, start or stop them from the tray icon's context menu. Drag the handle in the upper-right corner of the caption box to move it. WhisprLocal remembers its position.

The speech recognition model converts audio to text. Choose Whisper or a compatible Sherpa engine such as NVIDIA Parakeet v3. Captions use pauses in speech to decide when to send each segment for recognition. For English-to-French captions, select English as the source and French as the output. Qwen3 1.7B is one option for translating the recognized text. When the source and destination match or the output is set to **Original**, WhisprLocal displays the recognized text directly. For automatic input, skipping translation on a match depends on the recognition engine reporting the detected language. English, French, Spanish and Portuguese are available as source and output languages.

Use **Read aloud** to play pasted text, or press the global shortcut (default **Ctrl+Shift+F9**) to read an active selection exposed through AT-SPI or the Linux primary selection. Record a new shortcut in **Settings → Shortcuts**. Choose a Piper voice for the output language. Install the optional [Piper TTS](https://github.com/OHF-Voice/piper1-gpl) command (for example with `pipx install piper-tts`) and select its executable in settings. Some distributions use the name Piper for a mouse configuration utility.

Open **Browse models** to explore public Hugging Face repositories by model name, repository ID, or link. Choose Whisper GGML from speech recognition, compatible text GGUF from translation, or Piper voices from read aloud. Sort by trends, likes, downloads, creation date, or last update. Translation also offers parameter filters and sorting when the Hub reports the model size. WhisprLocal downloads compatible files from supported publishers. You can also import a local GGML file, and WhisprLocal detects its Whisper variant. The translation settings accept compatible llama.cpp `.gguf` files. Read-aloud settings accept Piper voices with an adjacent `.onnx.json`. Inference runs locally. The caption and translation engines unload after five seconds of inactivity. Piper exits after synthesis.

## Privacy and network behavior

There is no account client, telemetry sender, diagnostic uploader or official synchronization transport in the local edition. Local statistics remain in SQLite. The application blocks OpenWhispr web domains and unconfigured network destinations in Node HTTP/fetch and Electron sessions.

Network access is retained for model and engine downloads from their sources (GitHub and Hugging Face), this project's GitHub release feed, and server origins you explicitly configure. A self-hosted server receives the audio or text you send to it. Local does not mean air-gapped: you can disconnect the network once your models are installed.

See [`docs/PRIVACY.md`](docs/PRIVACY.md) for the implemented boundary and verification scope.

## Updates and rollback

Updates are fetched exclusively from **`valoche-68/whisprlocal`**. WhisprLocal never switches to an unmodified official OpenWhispr build.

- **AppImage:** integrated `electron-updater` support.
- **Managed unpacked installation:** download the archive, verify SHA256, extract to a versioned staging folder and switch the `current` symlink after the application exits. The preceding version remains under `previous`.
- **Debian:** download and verify the package, then request administrator authentication for installation.

The hourly upstream monitor prepares a migration branch and draft pull request. Successful checks make it ready for human review; conflicts produce a blocking file report. **No automatic merge or public release.** The manually launched release workflow builds Linux artifacts and creates a **draft release** for human publication. Build/test jobs do not receive publication credentials.

## Build and contribute

Node.js **24+**, npm, a Linux x86_64 build environment, GCC, GLib development headers and PipeWire development headers are required. Dependencies and helper downloads need internet access during the build.

```sh
npm ci --ignore-scripts
npm run apply:patches
npm rebuild better-sqlite3 --runtime=node
npm run typecheck
node scripts/whisprlocal/checks.cjs
npm run test:local
node node_modules/electron/install.js
node node_modules/ffmpeg-static/install.js
npm run download:embedding-model -- --for-build
npm run build:linux -- --publish never
```

`electron-builder` rebuilds native dependencies for Electron when packaging. No licensed proprietary brand font download or upstream signing identity is used. The existing open-source font fallbacks are bundled locally.

## Credits and license

Derived from [OpenWhispr](https://github.com/OpenWhispr/openwhispr) by the OpenWhispr Team and its contributors. The complete imported history and original [MIT license](LICENSE) are retained. Speech and language models, GPU engines and bundled dependencies have their own licenses. Thanks to the upstream authors and the whisper.cpp, llama.cpp and sherpa-onnx communities.
