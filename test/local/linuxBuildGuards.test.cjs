const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..", "..");
const {
  verifyLinuxModelFiles,
  verifyLinuxNativeHelpers,
  verifyLinuxOnnxRuntime,
} = require("../../scripts/afterPack");
const fastPasteBuild = require("../../scripts/build-linux-fast-paste");
const systemAudioBuild = require("../../scripts/build-linux-system-audio");
const textMonitorBuild = require("../../scripts/build-linux-text-monitor");

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeExecutable(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
}

test("afterPack verifyLinuxNativeHelpers passes when all required Linux helpers are bundled", (t) => {
  const binDir = makeTempDir(t, "afterpack-linux-bin-");
  const expected = [
    "linux-key-listener-x64",
    "linux-fast-paste",
    "linux-system-audio-helper",
    "linux-text-monitor",
  ];
  for (const name of expected) {
    fs.writeFileSync(path.join(binDir, name), "elf", { mode: 0o644 });
  }

  assert.doesNotThrow(() => verifyLinuxNativeHelpers(binDir, "x64"));
  for (const name of expected) {
    const mode = fs.statSync(path.join(binDir, name)).mode & 0o777;
    assert.equal(mode, 0o755, `${name} should be marked executable`);
  }
});

test("afterPack verifyLinuxNativeHelpers fails when any required Linux helper is missing or not a file", (t) => {
  const expected = [
    "linux-key-listener-x64",
    "linux-fast-paste",
    "linux-system-audio-helper",
    "linux-text-monitor",
  ];

  for (const omitted of expected) {
    const binDir = makeTempDir(t, "afterpack-linux-missing-");
    for (const name of expected) {
      if (name === omitted) continue;
      fs.writeFileSync(path.join(binDir, name), "elf", { mode: 0o755 });
    }
    assert.throws(
      () => verifyLinuxNativeHelpers(binDir, "x64"),
      new RegExp(`missing Linux native helper.*${omitted}`)
    );
  }

  // A directory with the helper name must not satisfy the binary check.
  const dirFixture = makeTempDir(t, "afterpack-linux-dir-");
  for (const name of expected) {
    const p = path.join(dirFixture, name);
    if (name === "linux-text-monitor") fs.mkdirSync(p);
    else fs.writeFileSync(p, "elf", { mode: 0o755 });
  }
  assert.throws(
    () => verifyLinuxNativeHelpers(dirFixture, "x64"),
    /missing Linux native helper.*linux-text-monitor/
  );
});

test("native Linux build scripts fail non-zero in CI and degrade gracefully locally", (t) => {
  for (const mod of [fastPasteBuild, systemAudioBuild]) {
    assert.equal(mod.isCIEnv({ CI: "true" }), true);
    assert.equal(mod.isCIEnv({ CI: "1" }), true);
    assert.equal(mod.isCIEnv({ CI: "false" }), false);
    assert.equal(mod.isCIEnv({ CI: "0" }), false);
    assert.equal(mod.isCIEnv({}), false);
    assert.equal(mod.resolveFailureExitCode({ CI: "true" }), 1);
    assert.equal(mod.resolveFailureExitCode({ CI: "false" }), 0);
    assert.equal(mod.resolveFailureExitCode({}), 0);
  }
  assert.equal(textMonitorBuild.isCIEnv({ CI: "true" }), true);
  assert.equal(textMonitorBuild.isCIEnv({ CI: "false" }), false);

  // Execute copies of the real build scripts in an isolated sandbox with failing compilers/pkg-config.
  const sandbox = makeTempDir(t, "wl-native-build-guards-");
  const scriptsDir = path.join(sandbox, "scripts");
  const libDir = path.join(scriptsDir, "lib");
  const resDir = path.join(sandbox, "resources");
  const fakeBin = path.join(sandbox, "fake-bin");
  fs.mkdirSync(libDir, { recursive: true });
  fs.mkdirSync(resDir, { recursive: true });
  fs.mkdirSync(fakeBin, { recursive: true });

  fs.copyFileSync(
    path.join(ROOT, "scripts", "lib", "linux-baseline-flags.js"),
    path.join(libDir, "linux-baseline-flags.js")
  );
  for (const scriptName of [
    "build-linux-fast-paste.js",
    "build-linux-system-audio.js",
    "build-linux-text-monitor.js",
  ]) {
    fs.copyFileSync(path.join(ROOT, "scripts", scriptName), path.join(scriptsDir, scriptName));
  }
  for (const srcName of [
    "linux-fast-paste.c",
    "linux-system-audio-helper.c",
    "linux-text-monitor.c",
  ]) {
    fs.writeFileSync(path.join(resDir, srcName), "int main(void) { return 0; }\n");
  }
  for (const tool of ["gcc", "cc", "pkg-config"]) {
    writeExecutable(path.join(fakeBin, tool), "#!/bin/sh\nexit 1\n");
  }

  for (const scriptName of [
    "build-linux-fast-paste.js",
    "build-linux-system-audio.js",
    "build-linux-text-monitor.js",
  ]) {
    const scriptPath = path.join(scriptsDir, scriptName);
    const ciRes = spawnSync(process.execPath, [scriptPath], {
      cwd: sandbox,
      env: { PATH: fakeBin, CI: "true" },
      encoding: "utf8",
    });
    assert.equal(
      ciRes.status,
      1,
      `${scriptName} must exit 1 in CI on build failure (stderr: ${ciRes.stderr})`
    );

    const localRes = spawnSync(process.execPath, [scriptPath], {
      cwd: sandbox,
      env: { PATH: fakeBin, CI: "" },
      encoding: "utf8",
    });
    assert.equal(
      localRes.status,
      0,
      `${scriptName} must exit 0 locally on build failure (stderr: ${localRes.stderr})`
    );
  }
});

test("Linux packaging requires both non-empty ONNX runtime files for the target architecture", (t) => {
  const modules = makeTempDir(t, "afterpack-onnx-");
  const dir = path.join(modules, "onnxruntime-node/bin/napi-v6/linux/x64");
  const check = () => verifyLinuxOnnxRuntime(modules, "x64");
  assert.throws(check, /onnxruntime_binding/);
  writeExecutable(path.join(dir, "onnxruntime_binding.node"), "elf");
  assert.throws(check, /libonnxruntime/);
  writeExecutable(path.join(dir, "libonnxruntime.so.1"), "");
  assert.throws(check, /libonnxruntime/);
  writeExecutable(path.join(dir, "libonnxruntime.so.1"), "elf");
  assert.doesNotThrow(check);
  assert.throws(() => verifyLinuxOnnxRuntime(modules, "arm64"), /arm64/);
});

test("Linux packaging allows bundled speech components but rejects loose user models", (t) => {
  const app = makeTempDir(t, "afterpack-models-");
  const bin = path.join(app, "resources", "bin");
  for (const component of [
    "whisper-vad/ggml-silero-v5.1.2.bin",
    "all-MiniLM-L6-v2/model.onnx",
    "diarization-models/segmentation.onnx",
    "whisper-server-linux-x64",
    "llama-server-linux-x64",
  ]) {
    writeExecutable(path.join(bin, component), "component");
  }
  assert.doesNotThrow(() => verifyLinuxModelFiles(app));
  for (const name of [
    "resources/bin/whisper-vad/ggml-large-v3-turbo.bin",
    "resources/app.asar.unpacked/models/chat.GGUF",
    "resources/models/ggml-silero-v5.1.2.bin",
    "model.gguf",
  ]) {
    const file = path.join(app, name);
    writeExecutable(file, "weights");
    assert.throws(() => verifyLinuxModelFiles(app), /user model must not ship/);
    fs.unlinkSync(file);
  }
});

test("Linux packaging inspects the actual ASAR index for Whisper and GGUF weights", async (t) => {
  const { createPackage } = require("@electron/asar");
  const root = makeTempDir(t, "afterpack-asar-");
  const app = path.join(root, "linux-unpacked");
  const archive = path.join(app, "resources", "app.asar");
  const source = path.join(root, "source");
  writeExecutable(path.join(source, "src/models/catalog.json"), '{"name":"example.gguf"}');
  await createPackage(source, archive);
  assert.doesNotThrow(() => verifyLinuxModelFiles(app));
  for (const name of ["ggml-base.en.bin", "chat-q4.gguf"]) {
    const file = path.join(source, "src/models", name);
    writeExecutable(file, "weights");
    await createPackage(source, archive);
    assert.throws(() => verifyLinuxModelFiles(app), /user model must not ship.*app\.asar/);
    fs.unlinkSync(file);
  }
});
