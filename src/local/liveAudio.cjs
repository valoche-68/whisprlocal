const { execFile, spawn } = require("node:child_process");
const { promisify } = require("node:util");
const run = promisify(execFile);

const RATE = 16_000;
const FRAME_BYTES = RATE * 2 * 4;
const MAX_QUEUED_FRAMES = 2;

function wav(pcm) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function hasAudio(pcm) {
  // Check 100 ms windows so a brief voice segment in an otherwise quiet frame survives.
  const samples = 1600;
  for (let offset = 0; offset + samples * 2 <= pcm.length; offset += samples * 2) {
    let power = 0;
    for (let i = offset; i < offset + samples * 2; i += 2) {
      power += pcm.readInt16LE(i) ** 2;
    }
    if (power / samples > 30 ** 2) return true;
  }
  return false;
}

async function listMonitors(options = {}) {
  const { stdout } = await run("pactl", ["list", "short", "sources"], {
    timeout: 4000,
    ...options,
  });
  return stdout
    .split("\n")
    .map((line) => line.split("\t")[1])
    .filter((name) => name?.endsWith(".monitor"));
}

async function captureMonitor({ signal, onAudio, onError, paused, output }) {
  const options = { timeout: 4000, signal };
  const monitor =
    output || (await run("pactl", ["get-default-sink"], options)).stdout.trim() + ".monitor";
  if (!(await listMonitors(options)).includes(monitor)) {
    throw new Error("The default audio output has no PipeWire/PulseAudio monitor.");
  }
  signal.throwIfAborted();
  const child = spawn(
    "parec",
    [
      "--device=" + monitor,
      "--raw",
      "--rate=" + RATE,
      "--channels=1",
      "--format=s16le",
      "--latency-msec=100",
    ],
    { stdio: ["ignore", "pipe", "pipe"], signal }
  );
  let frame = Buffer.allocUnsafe(FRAME_BYTES);
  let filled = 0;
  let queue = [];
  let draining = null;
  let stderr = "";
  let killTimer;
  const closed = new Promise((resolve) =>
    child.once("close", () => {
      clearTimeout(killTimer);
      signal.removeEventListener("abort", escalate);
      resolve();
    })
  );

  function escalate() {
    killTimer = setTimeout(() => child.kill("SIGKILL"), 1500);
    killTimer.unref();
  }
  signal.addEventListener("abort", escalate, { once: true });
  if (signal.aborted) escalate();
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk.toString()).slice(-1024);
  });

  async function drain() {
    try {
      while (queue.length && !signal.aborted) {
        const next = queue.shift();
        if (!paused()) await onAudio(wav(next));
      }
    } catch (error) {
      if (!signal.aborted) onError(error);
    }
  }

  child.stdout.on("data", (chunk) => {
    if (signal.aborted) return;
    if (paused()) {
      filled = 0;
      queue = [];
      return;
    }
    for (let offset = 0; offset < chunk.length;) {
      const count = Math.min(chunk.length - offset, FRAME_BYTES - filled);
      filled += chunk.copy(frame, filled, offset, offset + count);
      offset += count;
      if (filled !== FRAME_BYTES) continue;
      if (hasAudio(frame)) {
        queue.push(frame);
        if (queue.length > MAX_QUEUED_FRAMES) queue.shift();
      }
      frame = Buffer.allocUnsafe(FRAME_BYTES);
      filled = 0;
    }
    if (queue.length && !draining)
      draining = drain().finally(() => {
        draining = null;
      });
  });
  let spawned = false;
  child.on("error", (error) => {
    if (spawned && !signal.aborted) onError(error);
  });
  child.once("close", () => {
    if (spawned && !signal.aborted) {
      onError(new Error(stderr.trim() || "System audio capture stopped."));
    }
  });
  await new Promise((resolve, reject) => {
    child.once("spawn", () => {
      spawned = true;
      resolve();
    });
    child.once("error", reject);
  });
  return async () => {
    await closed;
    await draining;
  };
}

module.exports = { captureMonitor, listMonitors, hasAudio, wav };
