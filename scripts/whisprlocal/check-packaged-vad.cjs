// Run a real CPU inference with the packaged Electron binary in Node mode.
// Do not load the app or allow its acoustic fallback to mask a broken bundle.
const assert = require("node:assert/strict");
const path = require("node:path");
const resources = path.join(path.dirname(process.execPath), "resources");
const ort = require(path.join(resources, "app.asar/node_modules/onnxruntime-node"));

async function check() {
  const session = await ort.InferenceSession.create(
    path.join(resources, "bin/diarization-models/silero_vad.onnx"),
    { executionProviders: ["cpu"], intraOpNumThreads: 1 }
  );
  try {
    const hum = Float32Array.from(
      { length: 512 },
      (_, i) => 0.003 * Math.sin((2 * Math.PI * 60 * i) / 16000)
    );
    const state = () => new ort.Tensor("float32", new Float32Array(128), [2, 1, 64]);
    const { prob } = await session.run({
      x: new ort.Tensor("float32", hum, [1, hum.length]),
      h: state(),
      c: state(),
    });
    assert.ok(prob.data[0] >= 0 && prob.data[0] < 0.5);
    console.log("Packaged Silero VAD loaded and rejected a synthetic hum.");
  } finally {
    await session.release();
  }
}

check().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
