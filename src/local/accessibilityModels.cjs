"use strict";
// Local accessibility models: Piper text-to-speech (external executable), curated
// Piper voices, imported Piper voices and imported whisper.cpp models.
//
// Contract: every public method resolves to { ok: true, ... } or
// { ok: false, code, message } and never throws. Nothing here keeps a model
// loaded: each synthesis is one short-lived Piper process, each playback one
// short-lived player process, both killed on abort/timeout. Text goes to Piper
// on stdin, never on the command line, and no shell is ever used.
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn: nodeSpawn } = require("node:child_process");
const { pipeline } = require("node:stream/promises");
const { Transform } = require("node:stream");

const HF = "https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0";
const HF_PORTUGUESE =
  "https://huggingface.co/rhasspy/piper-voices/resolve/7d1912925c997866f80a3948d2122926c87a6058";
// Pinned Piper release for the additional French models.
const HF_FRENCH =
  "https://huggingface.co/rhasspy/piper-voices/resolve/9642c3d66c983be64ac78d7c95eaa30aee17f638";
// Each download is pinned and verified. Dataset and training provenance are in the model cards.
const CURATED_VOICES = Object.freeze([
  {
    id: "fr_FR-siwis-medium",
    language: "fr",
    locale: "fr_FR",
    name: "Siwis (français)",
    license: "CC-BY-4.0",
    attribution: "SIWIS French speech synthesis database, University of Edinburgh",
    sampleRate: 22050,
    onnx: {
      url: `${HF}/fr/fr_FR/siwis/medium/fr_FR-siwis-medium.onnx`,
      size: 63201294,
      sha256: "641d1ab097da2b81128c076810edb052b385decc8be3381814802a64a73baf99",
    },
    config: {
      url: `${HF}/fr/fr_FR/siwis/medium/fr_FR-siwis-medium.onnx.json`,
      size: 4875,
      sha256: "39479916c2db192b5ac9764daddd0c744d83e023ad890c6976c0633ae4df8959",
    },
  },
  {
    id: "fr_FR-mls-medium",
    language: "fr",
    locale: "fr_FR",
    name: "MLS (français)",
    license: "CC-BY-4.0",
    attribution: "Multilingual LibriSpeech (OpenSLR 94), Piper voice by Rhasspy / OHF-Voice",
    sampleRate: 22050,
    onnx: {
      url: `${HF_FRENCH}/fr/fr_FR/mls/medium/fr_FR-mls-medium.onnx`,
      size: 76733750,
      sha256: "0ed223f78466917f2bae05ee90096ce69ab1fdeb251f55590d0e7422d234e162",
    },
    config: {
      url: `${HF_FRENCH}/fr/fr_FR/mls/medium/fr_FR-mls-medium.onnx.json`,
      size: 7036,
      sha256: "252b0b0a6e4cc4949e23eccb956f9c779986c32f934f2f7e2191e5fdc2edca61",
    },
  },
  // This UPMC revision requires Piper 1.5 or later.
  {
    id: "fr_FR-upmc-medium",
    language: "fr",
    locale: "fr_FR",
    name: "UPMC (français)",
    license: "CC-BY-SA-4.0",
    attribution:
      "MaryTTS UPMC Jessica and Pierre, Hi-Fi TTS reader 92, Piper voice by Rhasspy / OHF-Voice",
    sampleRate: 22050,
    onnx: {
      url: `${HF_FRENCH}/fr/fr_FR/upmc/medium/fr_FR-upmc-medium.onnx`,
      size: 76753841,
      sha256: "5fb1f33170653efe62f5d209d7c89743c5402e24e6010cb0b66cd39ec836e315",
    },
    config: {
      url: `${HF_FRENCH}/fr/fr_FR/upmc/medium/fr_FR-upmc-medium.onnx.json`,
      size: 6307,
      sha256: "ee6df9a4ee72b042c0f8dc666bf3045c8a0c126c71b7bc5e45d2c61bcbdf8954",
    },
  },
  {
    id: "en_GB-alba-medium",
    language: "en",
    locale: "en_GB",
    name: "Alba (English)",
    license: "CC-BY-4.0",
    attribution: "Alba speech corpus, University of Edinburgh",
    sampleRate: 22050,
    onnx: {
      url: `${HF}/en/en_GB/alba/medium/en_GB-alba-medium.onnx`,
      size: 63201294,
      sha256: "401369c4a81d09fdd86c32c5c864440811dbdcc66466cde2d64f7133a66ad03b",
    },
    config: {
      url: `${HF}/en/en_GB/alba/medium/en_GB-alba-medium.onnx.json`,
      size: 4888,
      sha256: "aa965a2f02ecced632c2694e1fc72bbff6d65f265fab567ca945918c73dd89f4",
    },
  },
  {
    id: "es_ES-carlfm-x_low",
    language: "es",
    locale: "es_ES",
    name: "Carlfm (España)",
    license: "Public domain",
    attribution: "carlfm01 Spanish speech dataset",
    sampleRate: 16000,
    onnx: {
      url: `${HF}/es/es_ES/carlfm/x_low/es_ES-carlfm-x_low.onnx`,
      size: 28130791,
      sha256: "d69677323a907cd4963f42b29c20a98b5d6bfa7f3e64df339915e4650c00d125",
    },
    config: {
      url: `${HF}/es/es_ES/carlfm/x_low/es_ES-carlfm-x_low.onnx.json`,
      size: 4159,
      sha256: "d9bdfa9ff01eb2bc9e62e7d2593939d1e4c4d8eb7cf75f972731539d12399966",
    },
  },
  {
    id: "es_MX-claude-high",
    language: "es",
    locale: "es_MX",
    name: "Claude (México)",
    license: "Apache-2.0",
    attribution: "HirCoir Piper-TTS-Spanish",
    sampleRate: 22050,
    onnx: {
      url: `${HF}/es/es_MX/claude/high/es_MX-claude-high.onnx`,
      size: 63122309,
      sha256: "3ef40a71ea63852cd8ab7e6fa7d2ecdcfa67a0b47c9c48e3f10e02ee02083ea0",
    },
    config: {
      url: `${HF}/es/es_MX/claude/high/es_MX-claude-high.onnx.json`,
      size: 4963,
      sha256: "1afc81f703c0e4cb3b4d7c0dca096b8b54a98806807f0170cf5eb5557723c12d",
    },
  },
  {
    id: "pt_BR-cadu-medium",
    language: "pt",
    locale: "pt_BR",
    name: "Cadu (Brasil)",
    license: "CC0-1.0",
    attribution: "OHF-Voice voice datasets and the rdh base model",
    sampleRate: 22050,
    onnx: {
      url: `${HF_PORTUGUESE}/pt/pt_BR/cadu/medium/pt_BR-cadu-medium.onnx`,
      size: 63221984,
      sha256: "d5a662e3f606d5a49dd29ba9ce90c304ae45dd9543f8b0c773bcb0de282499de",
    },
    config: {
      url: `${HF_PORTUGUESE}/pt/pt_BR/cadu/medium/pt_BR-cadu-medium.onnx.json`,
      size: 6256,
      sha256: "28c27ae86debf5e304176c5be533bbb3a483e456f42272eeb7dbfede48dae741",
    },
  },
  {
    id: "pt_PT-tugao-medium",
    language: "pt",
    locale: "pt_PT",
    name: "Tugão (Portugal)",
    license: "CC0-1.0",
    attribution: "OHF-Voice voice datasets and the Hi-Fi TTS Cori Samuel base model",
    sampleRate: 22050,
    onnx: {
      url: `${HF_PORTUGUESE}/pt/pt_PT/tug%C3%A3o/medium/pt_PT-tug%C3%A3o-medium.onnx`,
      size: 63221984,
      sha256: "f90d87efaa88ba0d24018f7e74a0ea3feeddeb407bf46332322a3824e9451219",
    },
    config: {
      url: `${HF_PORTUGUESE}/pt/pt_PT/tug%C3%A3o/medium/pt_PT-tug%C3%A3o-medium.onnx.json`,
      size: 6280,
      sha256: "511b014b3baeeb7dabc0c96b35ebdc1a039e9436f6912ec94cd85e6a7a6a533e",
    },
  },
]);

// GGUF models already in the registry that handle FR<->EN well at small sizes.
const TRANSLATION_RECOMMENDED = [
  "qwen3.5-4b-q4_k_m",
  "gemma-4-e4b-it-q4_k_m",
  "ministral-3-3b-instruct-2512-q4_k_m",
  "qwen3.5-2b-q4_k_m",
];

const PLAYERS = [
  { bin: "pw-play", args: (f) => [f] },
  { bin: "paplay", args: (f) => [f] },
  { bin: "aplay", args: (f) => ["-q", f] },
  { bin: "ffplay", args: (f) => ["-nodisp", "-autoexit", "-loglevel", "quiet", f] },
];

const MAX_TEXT = 5000;
const MAX_VOICE_BYTES = 512 * 1024 * 1024;
const MAX_CONFIG_BYTES = 2 * 1024 * 1024;
const PROBE_TIMEOUT_MS = 5000;
const SYNTH_TIMEOUT_MS = 120000;
const PLAY_TIMEOUT_MS = 10 * 60 * 1000;
const KILL_GRACE_MS = 1500;
const WHISPER_MAGIC = 0x67676d6c; // "ggml", little-endian uint32 at offset 0
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/;

const ok = (extra = {}) => ({ ok: true, ...extra });
const fail = (code, message, extra = {}) => ({ ok: false, code, message, ...extra });
const abortedResult = () => fail("ABORTED", "Cancelled");

function errorResult(error, fallbackCode) {
  if (error?.name === "AbortError" || error?.code === "ABORT_ERR" || error?.code === "ABORTED")
    return abortedResult();
  return fail(
    error?.code && /^[A-Z_]+$/.test(error.code) ? error.code : fallbackCode,
    String(error?.message || error)
  );
}

function coded(code, message) {
  return Object.assign(new Error(message), { code });
}

async function isExecutableFile(p) {
  try {
    const real = await fsp.realpath(p);
    const st = await fsp.stat(real);
    if (!st.isFile()) return null;
    await fsp.access(real, fs.constants.X_OK);
    return real;
  } catch {
    return null;
  }
}

async function findOnPath(names, envPath = process.env.PATH || "") {
  for (const name of names)
    for (const dir of envPath.split(path.delimiter)) {
      if (!dir || !path.isAbsolute(dir)) continue;
      const candidate = path.join(dir, name);
      if (await isExecutableFile(candidate)) return candidate;
    }
  return null;
}

// Runs a child without a shell; resolves { code, signal, stderr, stdout } or
// rejects ABORTED/TIMEOUT after killing it.
function runChild(spawn, bin, args, { input, signal, timeoutMs, captureStdout = false } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(coded("ABORTED", "Cancelled"));
    let child;
    try {
      child = spawn(bin, args, {
        shell: false,
        stdio: ["pipe", captureStdout ? "pipe" : "ignore", "pipe"],
        env: { ...process.env, LC_ALL: process.env.LC_ALL || "C.UTF-8" },
      });
    } catch (error) {
      return reject(coded("SPAWN_FAILED", error.message));
    }
    let stderr = "";
    let stdout = "";
    let settled = false;
    let killReason = null;
    let killTimer = null;
    const kill = (reason) => {
      if (killReason) return;
      killReason = reason;
      try {
        child.kill("SIGTERM");
      } catch {
        /* already gone */
      }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already gone */
        }
      }, KILL_GRACE_MS);
      killTimer.unref?.();
    };
    const onAbort = () => kill("ABORTED");
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = timeoutMs ? setTimeout(() => kill("TIMEOUT"), timeoutMs) : null;
    timer?.unref?.();
    const finish = (fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      fn();
    };
    child.stderr?.on("data", (d) => {
      if (stderr.length < 8192) stderr += d;
    });
    child.stdout?.on("data", (d) => {
      if (stdout.length < 65536) stdout += d;
    });
    child.on("error", (error) =>
      finish(() =>
        reject(coded(error.code === "ENOENT" ? "NOT_FOUND" : "SPAWN_FAILED", error.message))
      )
    );
    child.on("close", (code, sig) => {
      clearTimeout(killTimer);
      finish(() => {
        if (killReason === "ABORTED") reject(coded("ABORTED", "Cancelled"));
        else if (killReason === "TIMEOUT")
          reject(coded("TIMEOUT", `${path.basename(bin)} took too long`));
        else resolve({ code, signal: sig, stderr, stdout });
      });
    });
    child.stdin?.on("error", () => {
      /* child exited before reading all input */
    });
    if (input !== undefined) child.stdin?.end(input);
    else child.stdin?.end();
  });
}

function normaliseText(text) {
  if (typeof text !== "string") return "";
  // One line: both Piper CLIs treat each stdin line as a separate utterance.
  return text
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function validateVoiceConfig(raw) {
  let json;
  try {
    json = JSON.parse(raw);
  } catch {
    throw coded("INVALID_VOICE", "The voice configuration is not valid JSON");
  }
  const rate = json?.audio?.sample_rate;
  if (
    !Number.isInteger(rate) ||
    rate < 8000 ||
    rate > 96000 ||
    typeof json.phoneme_id_map !== "object"
  )
    throw coded("INVALID_VOICE", "This is not a Piper voice configuration (.onnx.json)");
  return {
    sampleRate: rate,
    locale: typeof json.language?.code === "string" ? json.language.code : null,
    language: typeof json.language?.family === "string" ? json.language.family : null,
    speakers: Number.isInteger(json.num_speakers) ? json.num_speakers : 1,
  };
}

async function readHead(file, n) {
  const fh = await fsp.open(file, "r");
  try {
    const buf = Buffer.alloc(n);
    const { bytesRead } = await fh.read(buf, 0, n, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

async function regularFile(p, what) {
  if (typeof p !== "string" || !path.isAbsolute(p))
    throw coded("INVALID_PATH", `Choose the ${what} file`);
  let st;
  try {
    st = await fsp.stat(p);
  } catch {
    throw coded("NOT_FOUND", `The ${what} file was not found`);
  }
  if (!st.isFile()) throw coded("INVALID_PATH", `The ${what} path is not a file`);
  return st;
}

// Publish only a complete copy. A concurrent install must keep its file.
async function installCopy(src, dir, name, { replace = false } = {}) {
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const dest = path.join(dir, name);
  if (!replace && fs.existsSync(dest))
    throw coded("ALREADY_INSTALLED", `${name} is already installed`);
  const tmp = path.join(dir, `.${name}.${crypto.randomBytes(6).toString("hex")}.part`);
  try {
    await fsp.copyFile(src, tmp, fs.constants.COPYFILE_EXCL);
    await fsp.chmod(tmp, 0o600);
    if (replace) await fsp.rename(tmp, dest);
    else await fsp.link(tmp, dest);
  } catch (error) {
    if (!replace && error.code === "EEXIST")
      throw coded("ALREADY_INSTALLED", `${name} is already installed`);
    throw error;
  } finally {
    await fsp.rm(tmp, { force: true });
  }
  return dest;
}

// Default HTTPS GET without redirect following (callers handle redirects so
// every hop goes through the network policy).
function defaultHttpGet(url, { signal }) {
  const lib = url.startsWith("https:") ? require("node:https") : require("node:http");
  return new Promise((resolve, reject) => {
    const req = lib.get(url, { signal, headers: { "user-agent": "WhisprLocal" } }, (res) =>
      resolve({ status: res.statusCode, headers: res.headers, body: res })
    );
    req.on("error", reject);
  });
}

function createAccessibilityModels(options = {}) {
  const {
    voicesDir,
    whisperModelsDir,
    registryData,
    piperPath: configuredPiper = null,
    spawn = nodeSpawn,
    httpGet = defaultHttpGet,
    assertAllowed = require("./networkPolicy.cjs").assertAllowed,
    tmpRoot = os.tmpdir(),
    envPath = process.env.PATH || "",
    curatedVoices = CURATED_VOICES,
  } = options;
  if (!voicesDir || !path.isAbsolute(voicesDir))
    throw new Error("voicesDir must be an absolute path");

  let piperPath = configuredPiper;
  let current = null; // { controller, promise }
  const downloads = new Map();

  async function detectPiper({ path: candidate } = {}) {
    try {
      const target = candidate ?? piperPath;
      const resolved = target
        ? await isExecutableFile(target)
        : await findOnPath(["piper", "piper-tts"], envPath);
      if (target && !path.isAbsolute(target))
        return fail("INVALID_PATH", "Choose the Piper executable");
      if (!resolved)
        return fail(
          "PIPER_MISSING",
          target
            ? "The Piper executable was not found or is not executable"
            : "Piper is not installed. Install Piper TTS and choose its executable."
        );
      const head = (await readHead(resolved, 4096)).toString("latin1");
      // Debian/Ubuntu's "piper" package is a GTK gaming-mouse configurator.
      if (head.startsWith("#!") && /\bimport gi\b|ratbag/i.test(head))
        return fail(
          "PIPER_WRONG_PROGRAM",
          `${resolved} is the Piper mouse configuration tool, not Piper text-to-speech`
        );
      const probe = await runChild(spawn, resolved, ["--help"], {
        timeoutMs: PROBE_TIMEOUT_MS,
        captureStdout: true,
      });
      const help = `${probe.stdout}\n${probe.stderr}`;
      if (!/--model/.test(help) || !/output[_-]file/.test(help))
        return fail("PIPER_WRONG_PROGRAM", `${resolved} does not look like Piper text-to-speech`);
      return ok({ path: resolved });
    } catch (error) {
      return errorResult(error, "PIPER_MISSING");
    }
  }

  async function setPiperPath(p) {
    if (p === null) {
      piperPath = null;
      return ok({ path: null });
    }
    const result = await detectPiper({ path: p });
    if (result.ok) piperPath = result.path;
    return result;
  }

  async function detectPlayer() {
    for (const player of PLAYERS) {
      const bin = await findOnPath([player.bin], envPath);
      if (bin) return ok({ player: player.bin, path: bin });
    }
    return fail(
      "PLAYER_MISSING",
      "No audio player found (install pipewire, pulseaudio-utils or alsa-utils)"
    );
  }

  async function voiceAt(id) {
    if (!SAFE_ID.test(id)) return null;
    const dir = path.join(voicesDir, id);
    const onnx = path.join(dir, `${id}.onnx`);
    const config = `${onnx}.json`;
    try {
      const [o, c] = await Promise.all([fsp.stat(onnx), fsp.stat(config)]);
      if (!o.isFile() || !c.isFile() || c.size > MAX_CONFIG_BYTES) return null;
      const meta = validateVoiceConfig(await fsp.readFile(config, "utf8"));
      const curated = curatedVoices.find((v) => v.id === id);
      const sourceUrl =
        !curated &&
        (await fsp
          .readFile(path.join(dir, "source.json"), "utf8")
          .then((source) => JSON.parse(source).url)
          .catch(() => ""));
      return {
        id,
        onnx,
        config,
        size: o.size,
        curated: Boolean(curated),
        ...meta,
        name: curated?.name || id,
        license: curated?.license || null,
        ...(/^https:\/\/huggingface\.co\/rhasspy\/piper-voices\/blob\/[a-f0-9]{40}\//.test(
          sourceUrl ?? ""
        )
          ? { sourceUrl }
          : {}),
      };
    } catch {
      return null;
    }
  }

  async function listVoices() {
    try {
      let names = [];
      try {
        names = await fsp.readdir(voicesDir);
      } catch {
        /* no voices yet */
      }
      const installed = (await Promise.all(names.map(voiceAt))).filter(Boolean);
      return ok({
        installed,
        available: curatedVoices.map(({ onnx, config, ...v }) => ({
          ...v,
          sizeBytes: onnx.size + config.size,
          installed: installed.some((i) => i.id === v.id),
          downloading: downloads.has(v.id),
        })),
      });
    } catch (error) {
      return errorResult(error, "LIST_FAILED");
    }
  }

  async function fetchVerified({ url, size, sha256 }, dest, { signal, onBytes }) {
    let target = url;
    let res;
    for (let hop = 0; ; hop++) {
      assertAllowed(target);
      res = await httpGet(target, { signal });
      if (res.status >= 300 && res.status < 400 && res.headers.location) {
        res.body?.resume?.();
        if (hop >= 5) throw coded("DOWNLOAD_FAILED", "Too many redirects");
        target = new URL(res.headers.location, target).toString();
        continue;
      }
      break;
    }
    if (res.status !== 200) {
      res.body?.resume?.();
      throw coded("DOWNLOAD_FAILED", `Download failed (HTTP ${res.status})`);
    }
    const hash = crypto.createHash("sha256");
    let received = 0;
    const meter = new Transform({
      transform(chunk, _enc, cb) {
        received += chunk.length;
        if (received > size)
          return cb(coded("DOWNLOAD_FAILED", "Download is larger than expected"));
        hash.update(chunk);
        onBytes?.(chunk.length);
        cb(null, chunk);
      },
    });
    await pipeline(res.body, meter, fs.createWriteStream(dest, { flags: "wx", mode: 0o600 }), {
      signal,
    });
    if (received !== size || hash.digest("hex") !== sha256)
      throw coded("CHECKSUM_MISMATCH", "The downloaded voice failed verification");
  }

  async function downloadVoice(id, { signal, onProgress } = {}) {
    const voice = curatedVoices.find((v) => v.id === id);
    if (!voice) return fail("UNKNOWN_VOICE", "Unknown voice");
    if (downloads.has(id)) return fail("BUSY", "This voice is already downloading");
    if (await voiceAt(id)) return fail("ALREADY_INSTALLED", "This voice is already installed");
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) controller.abort();
    downloads.set(id, controller);
    const staging = path.join(voicesDir, `.${id}.${crypto.randomBytes(6).toString("hex")}.part`);
    const total = voice.onnx.size + voice.config.size;
    let done = 0;
    try {
      await fsp.mkdir(staging, { recursive: true, mode: 0o700 });
      const onBytes = (n) => {
        done += n;
        try {
          onProgress?.({ id, receivedBytes: done, totalBytes: total });
        } catch {
          /* listener errors must not break the download */
        }
      };
      await fetchVerified(voice.config, path.join(staging, `${id}.onnx.json`), {
        signal: controller.signal,
        onBytes,
      });
      await fetchVerified(voice.onnx, path.join(staging, `${id}.onnx`), {
        signal: controller.signal,
        onBytes,
      });
      validateVoiceConfig(await fsp.readFile(path.join(staging, `${id}.onnx.json`), "utf8"));
      await fsp.rename(staging, path.join(voicesDir, id));
      return ok({ voice: await voiceAt(id) });
    } catch (error) {
      return controller.signal.aborted ? abortedResult() : errorResult(error, "DOWNLOAD_FAILED");
    } finally {
      downloads.delete(id);
      signal?.removeEventListener("abort", onAbort);
      await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  }

  function cancelDownload(id) {
    const c = downloads.get(id);
    if (!c) return ok({ cancelled: false });
    c.abort();
    return ok({ cancelled: true });
  }

  async function importPiperVoice({ onnxPath, configPath, replace = false } = {}) {
    try {
      const onnxStat = await regularFile(onnxPath, "voice model (.onnx)");
      if (!onnxPath.toLowerCase().endsWith(".onnx"))
        return fail("INVALID_VOICE", "The voice model must be an .onnx file");
      const cfgPath = configPath || `${onnxPath}.json`;
      const cfgStat = await regularFile(cfgPath, "voice configuration (.onnx.json)");
      if (onnxStat.size < 1024 * 1024 || onnxStat.size > MAX_VOICE_BYTES)
        return fail("INVALID_VOICE", "The voice model size is not plausible for a Piper voice");
      if (cfgStat.size > MAX_CONFIG_BYTES)
        return fail("INVALID_VOICE", "The voice configuration is too large");
      // ONNX is a protobuf ModelProto; field 1 (ir_version, varint) comes first.
      const head = await readHead(onnxPath, 1);
      if (head[0] !== 0x08) return fail("INVALID_VOICE", "This file is not an ONNX model");
      validateVoiceConfig(await fsp.readFile(cfgPath, "utf8"));
      const id = path
        .basename(onnxPath)
        .replace(/\.onnx$/i, "")
        .replace(/[^A-Za-z0-9_.-]/g, "_")
        .replace(/^[._-]+/, "")
        .slice(0, 96);
      if (!SAFE_ID.test(id)) return fail("INVALID_VOICE", "The voice file name cannot be used");
      const dir = path.join(voicesDir, id);
      if (!replace && fs.existsSync(dir))
        return fail("ALREADY_INSTALLED", "A voice with this name is already installed");
      const staging = path.join(voicesDir, `.${id}.${crypto.randomBytes(6).toString("hex")}.part`);
      try {
        await installCopy(cfgPath, staging, `${id}.onnx.json`);
        await installCopy(onnxPath, staging, `${id}.onnx`);
        if (replace) await fsp.rm(dir, { recursive: true, force: true });
        await fsp.rename(staging, dir);
      } finally {
        await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
      }
      return ok({ voice: await voiceAt(id) });
    } catch (error) {
      return errorResult(error, "IMPORT_FAILED");
    }
  }

  // Removes one installed voice folder (curated or imported). A reading that uses it
  // is stopped first; Piper is a short-lived process, so nothing else keeps it open.
  async function removeVoice(id) {
    try {
      if (!SAFE_ID.test(String(id))) return fail("UNKNOWN_VOICE", "Unknown voice");
      if (downloads.has(id)) return fail("BUSY", "Cancel the voice download before deleting it");
      const voice = await voiceAt(id);
      if (!voice) return fail("UNKNOWN_VOICE", "This voice is not installed");
      const reading = current;
      if (reading?.voiceId === id) {
        reading.controller.abort();
        await reading.promise.catch(() => {});
      }
      // Rename first so a concurrent synthesis or listing never sees a half-deleted voice.
      const trash = path.join(
        voicesDir,
        `.${id}.${crypto.randomBytes(6).toString("hex")}.removing`
      );
      await fsp.rename(path.join(voicesDir, id), trash);
      await fsp.rm(trash, { recursive: true, force: true });
      return ok({ id, freedBytes: voice.size });
    } catch (error) {
      return errorResult(error, "REMOVE_FAILED");
    }
  }

  function whisperCatalog() {
    return Object.entries(registryData?.whisperModels || {}).map(([size, m]) => ({
      size,
      name: m.name,
      fileName: m.fileName,
      expectedSizeBytes: m.expectedSizeBytes || null,
    }));
  }

  // Accepts a whisper.cpp ggml .bin selected by the user. The model size comes
  // from an explicit `size` or a registry file name (ggml-base.bin, ...).
  async function importWhisperModel({ filePath, size, replace = false } = {}) {
    try {
      if (!whisperModelsDir || !path.isAbsolute(whisperModelsDir))
        return fail("NOT_CONFIGURED", "The Whisper model folder is not configured");
      const st = await regularFile(filePath, "Whisper model (.bin)");
      const catalog = whisperCatalog();
      const entry = size
        ? catalog.find((m) => m.size === size)
        : catalog.find((m) => m.fileName.toLowerCase() === path.basename(filePath).toLowerCase());
      if (!entry)
        return fail(
          "UNKNOWN_WHISPER_SIZE",
          size
            ? "Unsupported Whisper model size"
            : "Rename the file to a standard name (for example ggml-base.bin) or choose its size",
          { supportedSizes: catalog.map((m) => m.size) }
        );
      if (!filePath.toLowerCase().endsWith(".bin"))
        return fail("INVALID_MODEL", "Whisper models are .bin files");
      const head = await readHead(filePath, 4);
      if (head.length < 4 || head.readUInt32LE(0) !== WHISPER_MAGIC)
        return fail("INVALID_MODEL", "This file is not a whisper.cpp (ggml) model");
      if (entry.expectedSizeBytes) {
        const ratio = st.size / entry.expectedSizeBytes;
        if (ratio < 0.6 || ratio > 1.4)
          return fail("SIZE_MISMATCH", `This file does not match the ${entry.name} model size`);
      }
      const destination = await installCopy(filePath, whisperModelsDir, entry.fileName, {
        replace,
      });
      return ok({ size: entry.size, fileName: entry.fileName, destination });
    } catch (error) {
      return errorResult(error, "IMPORT_FAILED");
    }
  }

  function translationCatalog() {
    const models = [];
    for (const provider of registryData?.localProviders || [])
      for (const m of provider.models || [])
        models.push({
          id: m.id,
          provider: provider.id,
          name: m.name,
          size: m.size || null,
          recommendedForTranslation: TRANSLATION_RECOMMENDED.includes(m.id),
        });
    return ok({ source: "localProviders", models });
  }

  async function catalog() {
    const voices = await listVoices();
    return ok({
      tts: voices.ok ? voices : { installed: [], available: [] },
      whisper: whisperCatalog(),
      translation: translationCatalog().models,
    });
  }

  // Synthesises text to a WAV in a private temp dir. The caller must call
  // cleanup() (speak() does it itself).
  async function synthesize(text, { voiceId, signal } = {}) {
    const clean = normaliseText(text);
    if (!clean) return fail("EMPTY_TEXT", "Nothing to read");
    if (clean.length > MAX_TEXT)
      return fail("TEXT_TOO_LONG", `Text is limited to ${MAX_TEXT} characters`);
    const voice = await voiceAt(String(voiceId || ""));
    if (!voice) return fail("VOICE_MISSING", "Download or import a voice first");
    const piper = await detectPiper();
    if (!piper.ok) return piper;
    let dir;
    const cleanup = () =>
      dir ? fsp.rm(dir, { recursive: true, force: true }).catch(() => {}) : Promise.resolve();
    try {
      dir = await fsp.mkdtemp(path.join(tmpRoot, "whisprlocal-tts-"));
      await fsp.chmod(dir, 0o700);
      const wavPath = path.join(dir, `${crypto.randomBytes(8).toString("hex")}.wav`);
      const run = await runChild(
        spawn,
        piper.path,
        ["--model", voice.onnx, "--config", voice.config, "--output_file", wavPath],
        { input: `${clean}\n`, signal, timeoutMs: SYNTH_TIMEOUT_MS }
      );
      let st = null;
      try {
        st = await fsp.stat(wavPath);
      } catch {
        /* no output */
      }
      if (run.code !== 0 || !st || st.size <= 44)
        throw coded(
          "SYNTHESIS_FAILED",
          `Piper could not read this text${run.stderr ? `: ${run.stderr.trim().split("\n").pop()}` : ""}`
        );
      return ok({ wavPath, sampleRate: voice.sampleRate, cleanup });
    } catch (error) {
      await cleanup();
      return errorResult(error, "SYNTHESIS_FAILED");
    }
  }

  async function playFile(wavPath, { signal } = {}) {
    const player = await detectPlayer();
    if (!player.ok) return player;
    const spec = PLAYERS.find((p) => p.bin === player.player);
    try {
      const run = await runChild(spawn, player.path, spec.args(wavPath), {
        signal,
        timeoutMs: PLAY_TIMEOUT_MS,
      });
      if (run.code !== 0)
        return fail("PLAYBACK_FAILED", `${player.player} could not play the audio`);
      return ok({ player: player.player });
    } catch (error) {
      return errorResult(error, "PLAYBACK_FAILED");
    }
  }

  // Reads text aloud. A new call (or stop()) cancels the one in progress.
  // Resolves when playback ends: { ok: true } or { ok: false, code: "ABORTED" }.
  function speak(text, { voiceId, signal } = {}) {
    current?.controller.abort();
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) controller.abort();
    const entry = { controller, voiceId: String(voiceId || "") };
    entry.promise = (async () => {
      const synth = await synthesize(text, { voiceId, signal: controller.signal });
      if (!synth.ok) return synth;
      try {
        if (controller.signal.aborted) return abortedResult();
        return await playFile(synth.wavPath, { signal: controller.signal });
      } finally {
        await synth.cleanup();
      }
    })().finally(() => {
      signal?.removeEventListener("abort", onAbort);
      if (current === entry) current = null;
    });
    current = entry;
    return entry.promise;
  }

  function stop() {
    const active = Boolean(current);
    current?.controller.abort();
    return ok({ stopped: active });
  }

  function isSpeaking() {
    return Boolean(current);
  }

  async function status() {
    const [piper, player, voices] = await Promise.all([
      detectPiper(),
      detectPlayer(),
      listVoices(),
    ]);
    return ok({
      piper,
      player,
      voices: voices.ok ? voices.installed.map((v) => v.id) : [],
      speaking: isSpeaking(),
      ready: piper.ok && player.ok && voices.ok && voices.installed.length > 0,
    });
  }

  async function dispose() {
    stop();
    for (const c of downloads.values()) c.abort();
    await current?.promise.catch(() => {});
  }

  return {
    status,
    catalog,
    detectPiper,
    setPiperPath,
    detectPlayer,
    listVoices,
    downloadVoice,
    cancelDownload,
    importPiperVoice,
    removeVoice,
    importWhisperModel,
    translationCatalog,
    synthesize,
    speak,
    stop,
    isSpeaking,
    dispose,
  };
}

module.exports = {
  createAccessibilityModels,
  CURATED_VOICES,
  TRANSLATION_RECOMMENDED,
  normaliseText,
  validateVoiceConfig,
};
