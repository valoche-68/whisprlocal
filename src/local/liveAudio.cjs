const { execFile, spawn } = require("node:child_process");
const { promisify } = require("node:util");
const run = promisify(execFile);

const RATE = 16_000;
const BYTES_PER_SAMPLE = 2;
const FRAME_MS = 50;
const FRAME_BYTES = (RATE * BYTES_PER_SAMPLE * FRAME_MS) / 1000;
const MAX_QUEUED_SEGMENTS = 2;
const MAX_MERGED_BYTES = RATE * BYTES_PER_SAMPLE * 6;

const DEFAULT_SEGMENTER_OPTIONS = Object.freeze({
  frameMs: FRAME_MS,
  preRollMs: 200,
  trailingSilenceMs: 150,
  minSpeechMs: 200,
  minSpeechRms: 30,
  maxNoiseFloor: 120,
  shortUtteranceMs: 1200,
  shortPauseMs: 400,
  normalPauseMs: 300,
  softMaxMs: 3000,
  softPauseMs: 150,
  hardMaxMs: 4800,
  busyShortUtteranceMs: 2000,
  busyShortPauseMs: 550,
  busyNormalPauseMs: 400,
  busySoftMaxMs: 4000,
  busySoftPauseMs: 200,
  busyHardMaxMs: 5800,
  valleySearchMs: 1000,
});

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

function frameRms(pcm, offset = 0, byteLength = pcm.length - offset) {
  const samples = Math.floor(byteLength / BYTES_PER_SAMPLE);
  if (samples <= 0) return 0;
  let power = 0;
  const end = offset + samples * BYTES_PER_SAMPLE;
  for (let i = offset; i < end; i += BYTES_PER_SAMPLE) {
    const sample = pcm.readInt16LE(i);
    power += sample * sample;
  }
  return Math.sqrt(power / samples);
}

function hasAudio(pcm) {
  // Check 100 ms windows so a brief voice segment in an otherwise quiet frame survives.
  const windowBytes = 1600 * BYTES_PER_SAMPLE;
  if (pcm.length < windowBytes) {
    return frameRms(pcm) > 30;
  }
  for (let offset = 0; offset + windowBytes <= pcm.length; offset += windowBytes) {
    if (frameRms(pcm, offset, windowBytes) > 30) return true;
  }
  return false;
}

function enqueueSegment(
  queue,
  pcm,
  { maxQueued = MAX_QUEUED_SEGMENTS, maxMergedBytes = MAX_MERGED_BYTES } = {}
) {
  if (!pcm || pcm.length === 0) return queue;
  if (queue.length > 0 && queue[queue.length - 1].length + pcm.length <= maxMergedBytes) {
    queue[queue.length - 1] = Buffer.concat([queue[queue.length - 1], pcm]);
    return queue;
  }
  queue.push(pcm);
  while (queue.length > maxQueued) queue.shift();
  return queue;
}

function createAudioSegmenter(overrides = {}) {
  const cfg = { ...DEFAULT_SEGMENTER_OPTIONS, ...overrides };
  const frameMs = cfg.frameMs;
  const frameBytes = Math.round((RATE * BYTES_PER_SAMPLE * frameMs) / 1000);
  const toFrames = (ms) => Math.max(1, Math.round(ms / frameMs));

  const preRollFrames = toFrames(cfg.preRollMs);
  const trailingSilenceFrames = toFrames(cfg.trailingSilenceMs);
  const minSpeechFrames = toFrames(cfg.minSpeechMs);
  const shortPauseFrames = toFrames(cfg.shortPauseMs);
  const normalPauseFrames = toFrames(cfg.normalPauseMs);
  const softMaxFrames = toFrames(cfg.softMaxMs);
  const softPauseFrames = toFrames(cfg.softPauseMs);
  const hardMaxFrames = toFrames(cfg.hardMaxMs);
  const busyShortPauseFrames = toFrames(cfg.busyShortPauseMs);
  const busyNormalPauseFrames = toFrames(cfg.busyNormalPauseMs);
  const busySoftMaxFrames = toFrames(cfg.busySoftMaxMs);
  const busySoftPauseFrames = toFrames(cfg.busySoftPauseMs);
  const busyHardMaxFrames = toFrames(cfg.busyHardMaxMs);
  const valleySearchFrames = toFrames(cfg.valleySearchMs);

  let remainder = Buffer.alloc(0);
  let preRoll = [];
  let active = [];
  let inSpeech = false;
  let speechFrames = 0;
  let silenceFrames = 0;
  let noiseFloor = 25;
  let speechRms = 0;

  function clearActive(tailSource) {
    preRoll = tailSource.slice(-preRollFrames).map(({ pcm, rms }) => ({ pcm, rms }));
    active = [];
    inSpeech = false;
    speechFrames = 0;
    silenceFrames = 0;
    speechRms = 0;
  }

  function requiredPauseFrames(busy) {
    const activeSoftMax = busy ? busySoftMaxFrames : softMaxFrames;
    if (active.length >= activeSoftMax) {
      return busy ? busySoftPauseFrames : softPauseFrames;
    }
    const speechMs = speechFrames * frameMs;
    const shortLimitMs = busy ? cfg.busyShortUtteranceMs : cfg.shortUtteranceMs;
    if (speechMs < shortLimitMs) {
      return busy ? busyShortPauseFrames : shortPauseFrames;
    }
    return busy ? busyNormalPauseFrames : normalPauseFrames;
  }

  function emitPauseSegment() {
    if (speechFrames < minSpeechFrames) {
      clearActive(active);
      return null;
    }
    const trim = Math.max(0, silenceFrames - trailingSilenceFrames);
    const emitted = active.slice(0, active.length - trim);
    const tail = active;
    clearActive(tail);
    return emitted.length ? Buffer.concat(emitted.map((frame) => frame.pcm)) : null;
  }

  function splitAtValley() {
    const minSearchStart = Math.min(active.length - 1, preRollFrames + minSpeechFrames);
    const searchStart = Math.max(minSearchStart, active.length - valleySearchFrames);
    let splitIdx = active.length - 1;
    let lowestRms = active[splitIdx].rms;
    for (let i = active.length - 2; i >= searchStart; i--) {
      if (active[i].rms < lowestRms) {
        lowestRms = active[i].rms;
        splitIdx = i;
      }
    }

    const emitted = active.slice(0, splitIdx + 1);
    const carry = active.slice(splitIdx + 1);
    const emittedSpeech = emitted.reduce((count, frame) => count + (frame.voiced ? 1 : 0), 0);

    let carrySpeech = 0;
    let carryRms = 0;
    for (const frame of carry) {
      if (frame.voiced) {
        carrySpeech += 1;
        carryRms = carryRms ? carryRms * 0.85 + frame.rms * 0.15 : frame.rms;
      }
    }
    if (carrySpeech > 0) {
      let trailing = 0;
      for (let i = carry.length - 1; i >= 0 && !carry[i].voiced; i--) trailing += 1;
      active = carry;
      inSpeech = true;
      speechFrames = carrySpeech;
      silenceFrames = trailing;
      speechRms = carryRms;
      preRoll = [];
    } else {
      clearActive(carry.length ? carry : emitted);
    }

    if (emittedSpeech < minSpeechFrames) return null;
    return Buffer.concat(emitted.map((frame) => frame.pcm));
  }

  function processFrame(pcm, busy) {
    const rms = frameRms(pcm);
    const speechThreshold = Math.max(cfg.minSpeechRms, noiseFloor * 2.2);

    if (!inSpeech) {
      if (rms <= speechThreshold) {
        if (rms < noiseFloor) {
          noiseFloor = noiseFloor * 0.7 + rms * 0.3;
        } else {
          noiseFloor = Math.min(cfg.maxNoiseFloor, noiseFloor * 0.98 + rms * 0.02);
        }
        preRoll.push({ pcm, rms });
        if (preRoll.length > preRollFrames) preRoll.shift();
        return null;
      }
      inSpeech = true;
      active = preRoll.map((entry) => ({ ...entry, voiced: false }));
      preRoll = [];
      active.push({ pcm, rms, voiced: true });
      speechFrames = 1;
      silenceFrames = 0;
      speechRms = rms;
      return null;
    }

    const activeSoftMax = busy ? busySoftMaxFrames : softMaxFrames;
    const activeHardMax = busy ? busyHardMaxFrames : hardMaxFrames;
    const silenceThreshold = Math.max(cfg.minSpeechRms, noiseFloor * 1.8);
    const dipThreshold =
      active.length >= activeSoftMax
        ? Math.max(silenceThreshold, speechRms * 0.14)
        : silenceThreshold;
    const voiced = rms > dipThreshold;

    active.push({ pcm, rms, voiced });
    if (voiced) {
      speechFrames += 1;
      silenceFrames = 0;
      speechRms = speechRms ? speechRms * 0.85 + rms * 0.15 : rms;
    } else {
      silenceFrames += 1;
      if (rms < noiseFloor) noiseFloor = noiseFloor * 0.7 + rms * 0.3;
    }

    if (silenceFrames >= requiredPauseFrames(busy)) {
      return emitPauseSegment();
    }
    if (active.length >= activeHardMax) {
      return splitAtValley();
    }
    return null;
  }

  function push(chunk, { busy = false } = {}) {
    if (!chunk || chunk.length === 0) return [];
    const data = remainder.length > 0 ? Buffer.concat([remainder, chunk]) : chunk;
    const emitted = [];
    let offset = 0;
    while (offset + frameBytes <= data.length) {
      // Copy into a compact frame buffer so we do not retain large stream slabs.
      const frame = Buffer.allocUnsafe(frameBytes);
      data.copy(frame, 0, offset, offset + frameBytes);
      offset += frameBytes;
      const segment = processFrame(frame, busy);
      if (segment) emitted.push(segment);
    }
    remainder = offset < data.length ? Buffer.from(data.subarray(offset)) : Buffer.alloc(0);
    return emitted;
  }

  function flushIfReady({ busy = false } = {}) {
    if (!inSpeech) return null;
    if (silenceFrames >= requiredPauseFrames(busy)) {
      return emitPauseSegment();
    }
    const activeHardMax = busy ? busyHardMaxFrames : hardMaxFrames;
    if (active.length >= activeHardMax) {
      return splitAtValley();
    }
    return null;
  }

  function flush() {
    if (!inSpeech || speechFrames < minSpeechFrames) {
      reset();
      return null;
    }
    const out = Buffer.concat(active.map((frame) => frame.pcm));
    reset();
    return out;
  }

  function reset() {
    remainder = Buffer.alloc(0);
    preRoll = [];
    active = [];
    inSpeech = false;
    speechFrames = 0;
    silenceFrames = 0;
    speechRms = 0;
  }

  return { push, flushIfReady, flush, reset };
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
      "--latency-msec=50",
    ],
    { stdio: ["ignore", "pipe", "pipe"], signal }
  );
  const segmenter = createAudioSegmenter();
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
      while (!signal.aborted) {
        let next = queue.shift();
        if (!next) {
          next = segmenter.flushIfReady({ busy: false });
          if (!next) break;
        }
        if (!paused()) await onAudio(wav(next));
      }
    } catch (error) {
      if (!signal.aborted) onError(error);
    }
  }

  child.stdout.on("data", (chunk) => {
    if (signal.aborted) return;
    if (paused()) {
      segmenter.reset();
      queue = [];
      return;
    }
    const busy = draining !== null || queue.length > 0;
    const segments = segmenter.push(chunk, { busy });
    for (const segment of segments) {
      if (hasAudio(segment)) enqueueSegment(queue, segment);
    }
    if (queue.length && !draining) {
      draining = drain().finally(() => {
        draining = null;
      });
    }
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

module.exports = {
  captureMonitor,
  listMonitors,
  hasAudio,
  wav,
  frameRms,
  createAudioSegmenter,
  enqueueSegment,
  DEFAULT_SEGMENTER_OPTIONS,
};
