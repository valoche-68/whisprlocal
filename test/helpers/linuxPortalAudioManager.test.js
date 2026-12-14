const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { EventEmitter } = require("node:events");
const childProcess = require("node:child_process");

const managerModulePath = require.resolve("../../src/helpers/linuxPortalAudioManager");
const originalLoad = Module._load;

function createFakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killedWith = [];
  child.kill = (signal) => {
    child.killedWith.push(signal);
    return true;
  };
  return child;
}

function loadManager({ spawn }) {
  delete require.cache[managerModulePath];
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === "child_process") {
      return { ...childProcess, spawn };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return require("../../src/helpers/linuxPortalAudioManager");
  } finally {
    Module._load = originalLoad;
  }
}

function withLinuxPlatform(t) {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "linux", configurable: true });
  t.after(() => Object.defineProperty(process, "platform", original));
}

test("getCapability waits for stdio close so late stdout after exit is parsed and cached accurately", async (t) => {
  withLinuxPlatform(t);
  const child = createFakeChild();
  const LinuxPortalAudioManager = loadManager({
    spawn: () => {
      process.nextTick(() => {
        // Node can emit "exit" before buffered stdout chunks finish draining.
        child.emit("exit", 0, null);
        process.nextTick(() => {
          child.stdout.emit(
            "data",
            Buffer.from(
              JSON.stringify({
                ok: true,
                portalVersion: null,
                supportsPersistMode: false,
                supportsRestoreToken: false,
                supportsSystemAudio: true,
                supportsNativeCapture: true,
                source: "pipewire-loopback",
              }) + "\n"
            )
          );
          child.emit("close", 0, null);
        });
      });
      return child;
    },
  });

  const manager = new LinuxPortalAudioManager();
  manager.resolveBinary = () => "/mock/linux-system-audio-helper";
  manager._prepareBinary = () => "/mock/linux-system-audio-helper";

  const capability = await manager.getCapability();
  assert.equal(capability.available, true);
  assert.equal(capability.supportsSystemAudio, true);
  assert.equal(capability.supportsNativeCapture, true);
  assert.equal(capability.source, "pipewire-loopback");
});

test("start waits for close to capture structured stderr error arriving after exit", async (t) => {
  withLinuxPlatform(t);
  const child = createFakeChild();
  const LinuxPortalAudioManager = loadManager({
    spawn: () => {
      process.nextTick(() => {
        child.emit("exit", 2, null);
        process.nextTick(() => {
          child.stderr.emit(
            "data",
            Buffer.from(
              JSON.stringify({
                type: "error",
                code: "pipewire_error",
                message: "Failed to connect PipeWire stream",
              }) + "\n"
            )
          );
          child.emit("close", 2, null);
        });
      });
      return child;
    },
  });

  const manager = new LinuxPortalAudioManager();
  manager.cachedCapability = { available: true, supportsSystemAudio: true };
  manager._prepareBinary = () => "/mock/linux-system-audio-helper";

  await assert.rejects(
    () => manager.start(),
    (error) => {
      assert.equal(error.code, "pipewire_error");
      assert.equal(error.message, "Failed to connect PipeWire stream");
      return true;
    }
  );
  assert.equal(manager.process, null);
});

test("post-start structured stderr error is delivered once without a duplicate generic exit error", async (t) => {
  withLinuxPlatform(t);
  const child = createFakeChild();
  const LinuxPortalAudioManager = loadManager({
    spawn: () => child,
  });

  const manager = new LinuxPortalAudioManager();
  manager.cachedCapability = { available: true, supportsSystemAudio: true };
  manager._prepareBinary = () => "/mock/linux-system-audio-helper";

  const errors = [];
  const starting = manager.start({
    onError: (err) => errors.push(err),
  });
  await new Promise((resolve) => setImmediate(resolve));
  child.stderr.emit("data", Buffer.from(JSON.stringify({ type: "start" }) + "\n"));
  await starting;

  // Helper emits exit before draining the final JSON error line on stderr, then closes.
  child.emit("exit", 2, null);
  child.stderr.emit(
    "data",
    Buffer.from(
      JSON.stringify({
        type: "error",
        code: "stdout_closed",
        message: "System audio consumer closed the PCM output pipe",
      }) + "\n"
    )
  );
  child.emit("close", 2, null);

  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, "stdout_closed");
  assert.equal(errors[0].message, "System audio consumer closed the PCM output pipe");
  assert.equal(manager.process, null);
});

test("late stderr output and close from a stopped child cannot affect a new capture session", async (t) => {
  withLinuxPlatform(t);
  const children = [];
  const LinuxPortalAudioManager = loadManager({
    spawn: () => {
      const child = createFakeChild();
      children.push(child);
      return child;
    },
  });

  const manager = new LinuxPortalAudioManager();
  manager.cachedCapability = { available: true, supportsSystemAudio: true };
  manager._prepareBinary = () => "/mock/linux-system-audio-helper";

  const firstErrors = [];
  const firstStart = manager.start({ onError: (err) => firstErrors.push(err) });
  await new Promise((resolve) => setImmediate(resolve));
  children[0].stderr.emit("data", Buffer.from(JSON.stringify({ type: "start" }) + "\n"));
  await firstStart;

  // Begin stopping child 0, then start child 1 right after detach.
  const stopping = manager.stop();
  assert.deepEqual(children[0].killedWith, ["SIGTERM"]);
  assert.equal(manager.process, null);

  const secondErrors = [];
  const secondWarnings = [];
  const secondStart = manager.start({
    onError: (err) => secondErrors.push(err),
    onWarning: (warn) => secondWarnings.push(warn),
  });
  await new Promise((resolve) => setImmediate(resolve));
  children[1].stderr.emit("data", Buffer.from(JSON.stringify({ type: "start" }) + "\n"));
  await secondStart;

  // Late stderr and close events from child 0 must be completely ignored.
  children[0].stderr.emit(
    "data",
    Buffer.from(
      JSON.stringify({ type: "warning", code: "stale", message: "stale warning" }) +
        "\n" +
        JSON.stringify({ type: "error", code: "stale_error", message: "stale error" }) +
        "\n"
    )
  );
  children[0].emit("close", 0, "SIGTERM");
  await stopping;

  assert.deepEqual(firstErrors, []);
  assert.deepEqual(secondErrors, []);
  assert.deepEqual(secondWarnings, []);
  assert.equal(manager.process, children[1]);

  // Cleanly stop child 1.
  const stopSecond = manager.stop();
  children[1].emit("close", 0, "SIGTERM");
  await stopSecond;
});
