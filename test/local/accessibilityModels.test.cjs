const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { Readable } = require("node:stream");
const {
  createAccessibilityModels,
  CURATED_VOICES,
  normaliseText,
} = require("../../src/local/accessibilityModels.cjs");

const registryData = {
  whisperModels: {
    tiny: { name: "Tiny", fileName: "ggml-tiny.bin", expectedSizeBytes: 4096 },
    base: { name: "Base", fileName: "ggml-base.bin", expectedSizeBytes: 8192 },
  },
  localProviders: [
    {
      id: "qwen",
      models: [
        { id: "qwen3.5-4b-q4_k_m", name: "Qwen3.5 4B" },
        { id: "qwen3-32b-q4_k_m", name: "Qwen3 32B" },
      ],
    },
  ],
};

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wl-a11y-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function script(dir, name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
  return file;
}

// Fake Piper TTS: records argv/stdin, writes a small WAV to --output_file.
function fakePiper(dir, { hang = false } = {}) {
  const log = path.join(dir, "piper.log");
  const bin = script(
    dir,
    "piper",
    `
const args = process.argv.slice(2);
if (args.includes("--help")) { console.error("usage: piper --model FILE --output_file FILE"); process.exit(0); }
let input = "";
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  require("fs").writeFileSync(${JSON.stringify(log)}, JSON.stringify({ args, input }));
  if (${hang}) return setInterval(() => {}, 1000);
  const out = args[args.indexOf("--output_file") + 1];
  require("fs").writeFileSync(out, Buffer.alloc(200, 1));
});`
  );
  return { bin, log };
}

function fakePlayer(dir, { hang = false } = {}) {
  const log = path.join(dir, "play.log");
  script(
    dir,
    "pw-play",
    `
const f = process.argv[2];
require("fs").writeFileSync(${JSON.stringify(log)}, JSON.stringify({ f, exists: require("fs").existsSync(f), mode: (require("fs").statSync(require("path").dirname(f)).mode & 0o777) }));
if (${hang}) setInterval(() => {}, 1000);`
  );
  return log;
}

function voiceFiles(dir, name = "fr_FR-test-medium") {
  const onnx = path.join(dir, `${name}.onnx`);
  const buf = Buffer.alloc(1024 * 1024 + 10, 0);
  buf[0] = 0x08;
  fs.writeFileSync(onnx, buf);
  fs.writeFileSync(
    `${onnx}.json`,
    JSON.stringify({
      audio: { sample_rate: 22050 },
      phoneme_id_map: { a: [1] },
      num_speakers: 1,
      language: { code: "fr_FR", family: "fr" },
    })
  );
  return { onnx, config: `${onnx}.json` };
}

function setup(t, extra = {}) {
  const root = tmp(t);
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const models = createAccessibilityModels({
    voicesDir: path.join(root, "voices"),
    whisperModelsDir: path.join(root, "whisper"),
    registryData,
    envPath: bin,
    tmpRoot: root,
    assertAllowed: () => {},
    ...extra,
  });
  t.after(() => models.dispose());
  return { root, bin, models };
}

test("text is collapsed to one stdin line", () => {
  assert.equal(normaliseText("  Bonjour\n\tle\u0000 monde\r\n "), "Bonjour le monde");
  assert.equal(normaliseText(42), "");
});

test("curated voices are pinned with sizes, hashes and permissive licences", () => {
  assert.deepEqual([...new Set(CURATED_VOICES.map((v) => v.language))].sort(), [
    "en",
    "es",
    "fr",
    "pt",
  ]);
  for (const v of CURATED_VOICES) {
    assert.match(
      v.onnx.url,
      /^https:\/\/huggingface\.co\/rhasspy\/piper-voices\/resolve\/(?:v1\.0\.0|[0-9a-f]{40})\//
    );
    assert.match(v.onnx.sha256, /^[0-9a-f]{64}$/);
    assert.match(v.config.sha256, /^[0-9a-f]{64}$/);
    assert.ok(
      ["CC-BY-4.0", "CC-BY-SA-4.0", "CC0-1.0", "Public domain", "Apache-2.0"].includes(v.license)
    );
  }
});

test("detectPiper refuses missing Piper and the GTK mouse tool, accepts Piper TTS", async (t) => {
  const { bin, models } = setup(t);
  assert.equal((await models.detectPiper()).code, "PIPER_MISSING");
  fs.writeFileSync(path.join(bin, "piper"), "#! /usr/bin/python3\nimport gi\n", { mode: 0o755 });
  assert.equal((await models.detectPiper()).code, "PIPER_WRONG_PROGRAM");
  fs.rmSync(path.join(bin, "piper"));
  const { bin: piper } = fakePiper(bin);
  const found = await models.detectPiper();
  assert.equal(found.ok, true);
  assert.equal(found.path, fs.realpathSync(piper));
  assert.equal((await models.setPiperPath("relative/piper")).ok, false);
});

test("import Piper voice pair validates and installs; refuses bad files", async (t) => {
  const { root, models } = setup(t);
  const src = path.join(root, "src");
  fs.mkdirSync(src);
  const { onnx } = voiceFiles(src);
  const result = await models.importPiperVoice({ onnxPath: onnx });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.voice.id, "fr_FR-test-medium");
  assert.equal(result.voice.sampleRate, 22050);
  assert.equal((await models.importPiperVoice({ onnxPath: onnx })).code, "ALREADY_INSTALLED");
  const list = await models.listVoices();
  assert.deepEqual(
    list.installed.map((v) => v.id),
    ["fr_FR-test-medium"]
  );
  assert.ok(list.available.every((v) => v.installed === false));

  const bad = path.join(src, "bad.onnx");
  fs.writeFileSync(bad, Buffer.alloc(2 * 1024 * 1024, 0x41));
  fs.writeFileSync(`${bad}.json`, "{}");
  assert.equal((await models.importPiperVoice({ onnxPath: bad })).code, "INVALID_VOICE");
  assert.equal((await models.importPiperVoice({ onnxPath: "x.onnx" })).code, "INVALID_PATH");
  assert.equal((await models.removeVoice("../etc")).code, "UNKNOWN_VOICE");
  assert.equal((await models.removeVoice("fr_FR-test-medium")).ok, true);
});

test("import Whisper .bin by standard name or explicit size", async (t) => {
  const { root, models } = setup(t);
  const ggml = (size) => {
    const b = Buffer.alloc(size, 0);
    b.writeUInt32LE(0x67676d6c, 0);
    return b;
  };
  const named = path.join(root, "ggml-base.bin");
  fs.writeFileSync(named, ggml(8192));
  const r1 = await models.importWhisperModel({ filePath: named });
  assert.equal(r1.ok, true, r1.message);
  assert.equal(r1.size, "base");
  assert.equal(fs.statSync(r1.destination).mode & 0o777, 0o600);

  const custom = path.join(root, "my-model.bin");
  fs.writeFileSync(custom, ggml(4000));
  const missing = await models.importWhisperModel({ filePath: custom });
  assert.equal(missing.code, "UNKNOWN_WHISPER_SIZE");
  assert.deepEqual(missing.supportedSizes, ["tiny", "base"]);
  const concurrent = await Promise.all([
    models.importWhisperModel({ filePath: custom, size: "tiny" }),
    models.importWhisperModel({ filePath: custom, size: "tiny" }),
  ]);
  assert.equal(concurrent.find((result) => result.ok)?.fileName, "ggml-tiny.bin");
  assert.equal(concurrent.find((result) => !result.ok)?.code, "ALREADY_INSTALLED");
  assert.equal(
    (await models.importWhisperModel({ filePath: custom, size: "tiny" })).code,
    "ALREADY_INSTALLED"
  );
  assert.equal(
    (await models.importWhisperModel({ filePath: custom, size: "base" })).code,
    "SIZE_MISMATCH"
  );
  const notGgml = path.join(root, "ggml-tiny.bin");
  fs.writeFileSync(notGgml, Buffer.alloc(4096, 7));
  assert.equal(
    (await models.importWhisperModel({ filePath: notGgml, replace: true })).code,
    "INVALID_MODEL"
  );
});

test("downloadVoice follows policy-checked redirects and verifies hashes", async (t) => {
  const voice = CURATED_VOICES[0];
  const config = Buffer.from(JSON.stringify({ audio: { sample_rate: 22050 }, phoneme_id_map: {} }));
  const onnx = Buffer.alloc(64, 8);
  const fixed = {
    ...voice,
    onnx: {
      ...voice.onnx,
      size: onnx.length,
      sha256: crypto.createHash("sha256").update(onnx).digest("hex"),
    },
    config: {
      ...voice.config,
      size: config.length,
      sha256: crypto.createHash("sha256").update(config).digest("hex"),
    },
  };
  const checked = [];
  const httpGet = async (url) => {
    if (url.includes("huggingface.co"))
      return {
        status: 302,
        headers: { location: url.replace("https://huggingface.co", "https://cdn-lfs.hf.co") },
        body: Readable.from([]),
      };
    const data = url.endsWith(".json") ? config : onnx;
    return { status: 200, headers: {}, body: Readable.from([data]) };
  };
  const curatedVoices = [fixed];
  const { root, models } = setup(t, {
    httpGet,
    curatedVoices,
    assertAllowed: (u) => checked.push(new URL(u).host),
  });
  const progress = [];
  const result = await models.downloadVoice(voice.id, {
    onProgress: (p) => progress.push(p.receivedBytes),
  });
  assert.equal(result.ok, true, result.message);
  assert.deepEqual([...new Set(checked)].sort(), ["cdn-lfs.hf.co", "huggingface.co"]);
  assert.equal(progress.at(-1), onnx.length + config.length);
  assert.equal((await models.downloadVoice(voice.id)).code, "ALREADY_INSTALLED");
  await models.removeVoice(voice.id);

  fixed.onnx = { ...fixed.onnx, sha256: "0".repeat(64) };
  const bad = await models.downloadVoice(voice.id);
  assert.equal(bad.code, "CHECKSUM_MISMATCH");
  assert.equal((await models.listVoices()).installed.length, 0);
  assert.deepEqual(
    fs.readdirSync(path.join(root, "voices")).filter((f) => f.startsWith(".")),
    []
  );
  assert.equal((await models.downloadVoice("nope")).code, "UNKNOWN_VOICE");
});

test("speak synthesises via stdin into a private temp dir, plays, cleans up", async (t) => {
  const { root, bin, models } = setup(t);
  const { log } = fakePiper(bin);
  const playLog = fakePlayer(bin);
  const src = path.join(root, "src");
  fs.mkdirSync(src);
  await models.importPiperVoice({ onnxPath: voiceFiles(src).onnx });
  assert.equal((await models.speak("x", { voiceId: "missing" })).code, "VOICE_MISSING");
  const result = await models.speak("--help; rm -rf /\nsecond line", {
    voiceId: "fr_FR-test-medium",
  });
  assert.equal(result.ok, true, result.message);
  const call = JSON.parse(fs.readFileSync(log, "utf8"));
  assert.equal(call.input, "--help; rm -rf / second line\n");
  assert.ok(!call.args.some((a) => a.includes("rm -rf")));
  const played = JSON.parse(fs.readFileSync(playLog, "utf8"));
  assert.equal(played.exists, true);
  assert.equal(played.mode, 0o700);
  assert.equal(fs.existsSync(played.f), false);
  assert.deepEqual(
    fs.readdirSync(root).filter((f) => f.startsWith("whisprlocal-tts-")),
    []
  );
  assert.equal((await models.status()).ready, true);
});

test("stop aborts a hanging synthesis and playback, and cleans up", async (t) => {
  const { root, bin, models } = setup(t);
  fakePiper(bin, { hang: true });
  fakePlayer(bin);
  const src = path.join(root, "src");
  fs.mkdirSync(src);
  await models.importPiperVoice({ onnxPath: voiceFiles(src).onnx });
  const pending = models.speak("Bonjour", { voiceId: "fr_FR-test-medium" });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(models.isSpeaking(), true);
  assert.equal(models.stop().stopped, true);
  assert.equal((await pending).code, "ABORTED");
  assert.equal(models.isSpeaking(), false);
  assert.deepEqual(
    fs.readdirSync(root).filter((f) => f.startsWith("whisprlocal-tts-")),
    []
  );

  fs.rmSync(path.join(bin, "piper"));
  fakePiper(bin);
  const playLog = fakePlayer(bin, { hang: true });
  const controller = new AbortController();
  const playing = models.speak("Hello", {
    voiceId: "fr_FR-test-medium",
    signal: controller.signal,
  });
  for (let i = 0; i < 50 && !fs.existsSync(playLog); i++)
    await new Promise((r) => setTimeout(r, 50));
  controller.abort();
  assert.equal((await playing).code, "ABORTED");
  assert.deepEqual(
    fs.readdirSync(root).filter((f) => f.startsWith("whisprlocal-tts-")),
    []
  );
});

test("read-aloud uses the selected voice for its language or a matching regional voice", () => {
  const { chooseVoice } = require("../../src/local/accessibilityLanguages.cjs");
  const voices = [
    { id: "siwis", locale: "fr_FR" },
    { id: "cadu", locale: "pt_BR" },
    { id: "tugao", locale: "pt_PT" },
    { id: "carlfm", locale: "es_ES" },
  ];
  assert.equal(chooseVoice(voices, "tugao", "pt")?.id, "tugao");
  assert.equal(chooseVoice(voices, "siwis", "pt")?.id, "cadu");
  assert.equal(chooseVoice(voices, "siwis", "es")?.id, "carlfm");
  assert.equal(chooseVoice(voices, "siwis", "en"), undefined);
  assert.equal(chooseVoice(voices, "tugao", "auto")?.id, "tugao");
});

test("translation catalog reuses the GGUF localProviders registry", (t) => {
  const { models } = setup(t);
  const r = models.translationCatalog();
  assert.equal(r.source, "localProviders");
  assert.deepEqual(
    r.models.filter((m) => m.recommendedForTranslation).map((m) => m.id),
    ["qwen3.5-4b-q4_k_m"]
  );
});

test("removeVoice deletes only that voice and stops a reading that uses it", async (t) => {
  const { root, bin, models } = setup(t);
  fakePiper(bin);
  fakePlayer(bin, { hang: true });
  const src = path.join(root, "src");
  fs.mkdirSync(src);
  await models.importPiperVoice({ onnxPath: voiceFiles(src).onnx });
  await models.importPiperVoice({ onnxPath: voiceFiles(src, "en_GB-test-medium").onnx });

  const reading = models.speak("Bonjour", { voiceId: "fr_FR-test-medium" });
  for (let i = 0; i < 50 && !fs.existsSync(path.join(bin, "play.log")); i++)
    await new Promise((r) => setTimeout(r, 50));
  const removed = await models.removeVoice("fr_FR-test-medium");
  assert.equal(removed.ok, true, removed.message);
  assert.ok(removed.freedBytes > 1024 * 1024);
  assert.equal((await reading).code, "ABORTED");
  assert.deepEqual(fs.readdirSync(path.join(root, "voices")), ["en_GB-test-medium"]);
  assert.deepEqual(
    (await models.listVoices()).installed.map((v) => v.id),
    ["en_GB-test-medium"]
  );

  assert.equal((await models.removeVoice("fr_FR-test-medium")).code, "UNKNOWN_VOICE");
  assert.equal((await models.removeVoice("../voices")).code, "UNKNOWN_VOICE");
  assert.deepEqual(fs.readdirSync(path.join(root, "voices")), ["en_GB-test-medium"]);
});
