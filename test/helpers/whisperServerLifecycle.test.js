const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const path = require("node:path");
const WhisperServerManager = require("../../src/helpers/whisperServer");

function createFakeProcess() {
  const proc = new EventEmitter();
  proc.exitCode = null;
  proc.signalCode = null;
  proc.killed = false;
  proc.kill = (signal) => {
    proc.killed = true;
    proc.lastSignal = signal;
  };
  return proc;
}

test("real async stop marks server not-ready immediately and serializes concurrent start", async () => {
  const manager = new WhisperServerManager();
  const proc1 = createFakeProcess();
  const proc2 = createFakeProcess();
  let spawns = 0;

  manager._doStart = async (modelPath) => {
    spawns += 1;
    manager.process = spawns === 1 ? proc1 : proc2;
    manager.ready = true;
    manager.modelPath = modelPath;
    manager.port = 8178 + spawns;
  };

  await manager._policyAllowedStart("/models/ggml-turbo.bin", {});
  assert.equal(manager.getStatus().running, true);

  // Start a real async stop whose child has not emitted "close" yet.
  const stopping = manager.stop();
  assert.equal(manager.ready, false, "ready flips false synchronously before close");
  assert.equal(manager.getStatus().running, false, "status reports not running during teardown");
  assert.ok(manager.stopPromise, "stopPromise is exposed while stopping");

  // A concurrent start must wait for stop() to finish rather than hitting the fast-path
  // on the dying process or spawning concurrently.
  const restart = manager._policyAllowedStart("/models/ggml-turbo.bin", {});
  await Promise.resolve();
  assert.equal(spawns, 1, "replacement does not spawn while old process is still exiting");

  proc1.exitCode = 0;
  proc1.emit("close", 0, null);
  await Promise.all([stopping, restart]);

  assert.equal(spawns, 2);
  assert.equal(manager.process, proc2);
  assert.equal(manager.ready, true);
  assert.equal(manager.stopPromise, null);
});

const BASE = "/models/ggml-base.bin";
const TURBO = "/models/ggml-turbo.bin";

// A manager that really stops and swaps servers, over stubbed child processes
// and requests the test finishes one by one.
function makeModelSwapManager() {
  const manager = new WhisperServerManager();
  const loads = [];
  const requests = [];
  manager._doStart = async (modelPath) => {
    loads.push(path.basename(modelPath));
    const proc = createFakeProcess();
    proc.kill = () => {
      setImmediate(() => {
        proc.exitCode = 0;
        proc.emit("close", 0);
      });
    };
    manager.process = proc;
    manager.ready = true;
    manager.modelPath = modelPath;
  };
  manager._transcribe = async () => {
    const request = { proc: manager.process, model: manager.modelPath, ...Promise.withResolvers() };
    requests.push(request);
    assert.ok(request.proc, "the server was replaced before this request was sent");
    await request.promise;
    assert.equal(manager.process, request.proc, "the server was replaced under this request");
    return { text: path.basename(request.model) };
  };
  const transcribe = async (modelPath) => {
    await manager._policyAllowedStart(modelPath);
    // The policy gate puts a few async steps between the load and its request
    for (let i = 0; i < 5; i++) await null;
    return manager.transcribe(Buffer.alloc(0));
  };
  return { manager, loads, requests, transcribe };
}

// Let a queued start finish both its post-load yield and the child's async close.
const settle = async () => {
  for (let turn = 0; turn < 4; turn++) await new Promise((resolve) => setImmediate(resolve));
};

test("a different model waits for the request that loaded the current one", async () => {
  const { loads, requests, transcribe } = makeModelSwapManager();
  const upload = transcribe(BASE);
  const dictation = transcribe(TURBO);
  await settle();
  assert.deepEqual(loads, ["ggml-base.bin"], "the dictation's model waits");

  requests[0].resolve();
  assert.deepEqual(await upload, { text: "ggml-base.bin" });
  await settle();
  requests[1].resolve();
  assert.deepEqual(await dictation, { text: "ggml-turbo.bin" });
  assert.deepEqual(loads, ["ggml-base.bin", "ggml-turbo.bin"]);
});

test("a different model gets its turn between back-to-back requests on the current one", async () => {
  const { loads, requests, transcribe } = makeModelSwapManager();
  const firstChunk = transcribe(BASE);
  await settle();
  const dictation = transcribe(TURBO);
  // A meeting sends its next chunk as soon as one ends
  const nextChunk = firstChunk.then(() => transcribe(BASE));
  await settle();

  requests[0].resolve();
  await settle();
  assert.deepEqual(loads, ["ggml-base.bin", "ggml-turbo.bin"]);
  requests[1].resolve();
  assert.deepEqual(await dictation, { text: "ggml-turbo.bin" });
  await settle();
  requests[2].resolve();
  assert.deepEqual(await nextChunk, { text: "ggml-base.bin" });
});

test("an external stop() cancels a caller waiting for another model's request", async () => {
  const { manager, loads, requests, transcribe } = makeModelSwapManager();
  const upload = transcribe(BASE);
  await settle();
  const dictation = transcribe(TURBO);
  await settle();

  await manager.stop();
  requests[0].reject(new Error("socket hang up"));
  await assert.rejects(upload, /socket hang up/);
  await assert.rejects(dictation, (err) => err.isStopped === true);
  assert.deepEqual(loads, ["ggml-base.bin"], "a stopped server stays stopped");
});

test("a GPU fallback restarts from inside its own request without waiting for it", async () => {
  const { manager, loads } = makeModelSwapManager();
  await manager._policyAllowedStart(TURBO, { useCuda: true });
  manager._transcribe = async () => {
    // The crashed server's model is gone by the time the fallback starts
    manager.process = null;
    manager.ready = false;
    manager.modelPath = null;
    await manager._policyAllowedStart(TURBO, { pinGpuFallback: true });
    return { text: "ok" };
  };
  assert.deepEqual(await manager.transcribe(Buffer.alloc(0)), { text: "ok" });
  assert.deepEqual(loads, ["ggml-turbo.bin", "ggml-turbo.bin"]);
});

test("different-model request waits for the first load, and an external stop() cancels waiting callers", async () => {
  const manager = new WhisperServerManager();
  const firstStart = Promise.withResolvers();
  const starts = [];

  manager._doStart = async (modelPath) => {
    starts.push(modelPath);
    if (starts.length === 1) {
      await firstStart.promise;
      if (manager._stopRequested) {
        const err = new Error("whisper-server stopped during startup");
        err.isStopped = true;
        throw err;
      }
    }
    manager.process = createFakeProcess();
    manager.ready = true;
    manager.modelPath = modelPath;
  };

  // First load (base) is in progress while a second caller asks for turbo.
  const baseLoad = manager._policyAllowedStart("/models/ggml-base.bin", {});
  const turboWaiter = manager._policyAllowedStart("/models/ggml-turbo.bin", {});

  // External stop() arrives while turboWaiter is waiting in the loop.
  const stopping = manager.stop();
  firstStart.resolve();

  await stopping;
  await assert.rejects(baseLoad, (err) => err.isStopped === true);
  await assert.rejects(turboWaiter, (err) => err.isStopped === true);
  assert.deepEqual(
    starts,
    ["/models/ggml-base.bin"],
    "waiting caller must not resurrect a stopped server"
  );
  assert.equal(manager.process, null);
});

test("a caller waiting on stopPromise aborts if another external stop() lands before it starts", async () => {
  const manager = new WhisperServerManager();
  const proc = createFakeProcess();
  let spawns = 0;

  manager._doStart = async (modelPath) => {
    spawns += 1;
    manager.process = createFakeProcess();
    manager.ready = true;
    manager.modelPath = modelPath;
  };

  manager.process = proc;
  manager.ready = true;
  manager.modelPath = "/models/ggml-base.bin";

  const firstStop = manager.stop();
  const waitingStart = manager._policyAllowedStart("/models/ggml-turbo.bin", {});
  await Promise.resolve();

  // Second external stop() lands while waitingStart is suspended on stopPromise.
  const secondStop = manager.stop();
  proc.exitCode = 0;
  proc.emit("close", 0, null);

  await Promise.all([firstStop, secondStop]);
  await assert.rejects(waitingStart, (err) => err.isStopped === true);
  assert.equal(spawns, 0, "waiting caller must not start after an external stop()");
});

test("_stopForRestart aborts whenever stopGeneration advances during teardown", async () => {
  const manager = new WhisperServerManager();
  const proc = createFakeProcess();
  manager.process = proc;
  manager.ready = true;

  const stopGen = manager.stopGeneration;
  const internalTeardown = manager._stopForRestart(stopGen);
  const externalStop = manager.stop();
  proc.exitCode = 0;
  proc.emit("close", 0, null);

  await externalStop;
  await assert.rejects(internalTeardown, (err) => err.isStopped === true);
});

test("a concurrent GPU caller waiting on a CPU fallback startup reuses the pinned CPU server", async () => {
  const manager = new WhisperServerManager();
  const cpuStart = Promise.withResolvers();
  const starts = [];

  manager._doStart = async (modelPath, options) => {
    starts.push({ modelPath, useCuda: Boolean(options.useCuda) });
    if (starts.length === 1) {
      await cpuStart.promise;
    }
    manager.process = createFakeProcess();
    manager.ready = true;
    manager.modelPath = modelPath;
    manager.useCuda = Boolean(options.useCuda);
    manager.useVulkan = Boolean(options.useVulkan);
    manager.gpuSignature = WhisperServerManager.getGpuSignature(options);
  };

  // Fallback starts CPU with pinGpuFallback while a second caller requests CUDA.
  const fallbackStart = manager._policyAllowedStart("/models/ggml-turbo.bin", {
    useCuda: false,
    useVulkan: false,
    pinGpuFallback: true,
  });
  const concurrentCudaCaller = manager._policyAllowedStart("/models/ggml-turbo.bin", {
    useCuda: true,
    useVulkan: false,
  });

  cpuStart.resolve();
  await Promise.all([fallbackStart, concurrentCudaCaller]);

  assert.equal(starts.length, 1, "concurrent caller must reuse pinned CPU fallback");
  assert.equal(manager.gpuFallbackActive, true);
  assert.equal(manager.useCuda, false);
  assert.equal("pinGpuFallback" in manager.lastStartOptions, false);
});

test("an external stop() during an internal restart teardown aborts the restart", async () => {
  const manager = new WhisperServerManager();
  const proc1 = createFakeProcess();
  let spawns = 0;

  manager._doStart = async (modelPath) => {
    spawns += 1;
    manager.process = spawns === 1 ? proc1 : createFakeProcess();
    manager.ready = true;
    manager.modelPath = modelPath;
  };

  await manager._policyAllowedStart("/models/ggml-base.bin", {});
  assert.equal(spawns, 1);

  // Switch model: _policyAllowedStart begins awaiting internal stop of proc1.
  const restart = manager._policyAllowedStart("/models/ggml-turbo.bin", {});
  await Promise.resolve();
  assert.ok(manager.stopPromise, "internal teardown is in progress");

  // External stop() arrives while proc1 is still closing.
  const externalStop = manager.stop();
  proc1.exitCode = 0;
  proc1.emit("close", 0, null);

  await externalStop;
  await assert.rejects(restart, (err) => err.isStopped === true);
  assert.equal(spawns, 1, "must not spawn replacement after external stop()");
  assert.equal(manager.process, null);
});

test("a VAD change cannot tear down the model serving the first request", async () => {
  const { manager, loads, requests, transcribe } = makeModelSwapManager();
  const first = transcribe(BASE);
  const options = { vadEnabled: true, vadModelPath: "/models/vad.bin" };
  const change = manager.start(BASE, options);
  await settle();
  assert.equal(loads.length, 1);
  requests[0].resolve();
  await Promise.all([first, change]);
  assert.equal(loads.length, 2);
  assert.equal(manager.vadSignature, WhisperServerManager.getVadSignature(options));
});

test("a late health response after stop cannot mark a dead server ready", async () => {
  const manager = new WhisperServerManager();
  manager.process = createFakeProcess();
  const health = Promise.withResolvers();
  manager.checkHealth = () => health.promise;
  const startup = manager.waitForReady();
  const stopping = manager.stop();
  manager.process.emit("close");
  health.resolve(true);
  await stopping;
  await assert.rejects(startup, { isStopped: true });
  assert.equal(manager.ready, false);
});

test("a concurrent explicit stop cancels a GPU fallback before it can respawn", async () => {
  const manager = new WhisperServerManager();
  manager.useCuda = true;
  manager.lastStartOptions = { useCuda: true, fallbackToVulkan: true };
  manager._lastProcessInfo = () => ({ stderr: "CUDA failed", exitCode: 1 });
  manager.on("cuda-fallback", () => void manager.stop());
  manager._doStart = async () => assert.fail("a cancelled fallback must not spawn");
  await assert.rejects(manager._fallbackAndRetry(Buffer.alloc(0), "boundary", BASE, {}), {
    isStopped: true,
  });
  assert.equal(manager.ready, false);
  assert.equal(manager.gpuFallbackActive, false);
});

test("a stop during policy approval invalidates the original start", async () => {
  const { manager, loads } = makeModelSwapManager();
  const authorization = Promise.withResolvers();
  manager.localModelPolicy = {
    authorize: () => authorization.promise,
    assertCurrent() {},
    release() {},
  };
  const pending = manager.start(BASE);
  await manager.stop();
  authorization.resolve({ signal: new AbortController().signal });
  await assert.rejects(pending, { isStopped: true });
  assert.deepEqual(loads, []);
});

test("a request cannot be retried after an explicit stop and a fresh same-model start", async () => {
  const { manager } = makeModelSwapManager();
  await manager.start(BASE);
  const oldGeneration = manager.stopGeneration;
  await manager.stop();
  await manager.start(BASE);
  manager._postInference = async () => assert.fail("stopped audio cannot be replayed");
  const failed = Object.assign(new Error("socket hang up"), { isConnectionError: true });
  await assert.rejects(
    manager._retryAfterRequestFailure(failed, Buffer.alloc(0), "boundary", -1, BASE, {
      stopGeneration: oldGeneration,
    }),
    /socket hang up/
  );
});
