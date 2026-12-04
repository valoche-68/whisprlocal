const test = require("node:test");
const assert = require("node:assert/strict");
const {
  parseWhisperGgmlHeader,
  classifyWhisperGgmlHeader,
} = require("../../src/helpers/whisperGgmlHeader");
const { registryData } = require("../../src/models/registryData.js");

const MODELS = registryData.whisperModels;

function header({ vocab = 51865, state, audioLayers, textLayers, mels = 80, ftype = 1 }) {
  const buf = Buffer.alloc(48);
  buf.writeUInt32LE(0x67676d6c, 0);
  const fields = [vocab, 1500, state, 6, audioLayers, 448, state, 6, textLayers, mels, ftype];
  fields.forEach((value, i) => buf.writeInt32LE(value, 4 + i * 4));
  return buf;
}

const classify = (opts) => classifyWhisperGgmlHeader(parseWhisperGgmlHeader(header(opts)), MODELS);

test("maps real whisper.cpp hyperparameters to registry slots", () => {
  assert.deepEqual(classify({ state: 384, audioLayers: 4, textLayers: 4 }), {
    status: "match",
    size: "tiny",
  });
  assert.equal(classify({ state: 512, audioLayers: 6, textLayers: 6 }).size, "base");
  assert.equal(classify({ state: 768, audioLayers: 12, textLayers: 12 }).size, "small");
  assert.equal(classify({ state: 1024, audioLayers: 24, textLayers: 24 }).size, "medium");
  assert.equal(
    classify({ vocab: 51866, state: 1280, audioLayers: 32, textLayers: 32, mels: 128 }).size,
    "large"
  );
  assert.equal(
    classify({ vocab: 51866, state: 1280, audioLayers: 32, textLayers: 4, mels: 128 }).size,
    "turbo"
  );
});

test("q5_0 maps to the Q5 slots, including the quantization version offset", () => {
  const turboQ5 = { vocab: 51866, state: 1280, audioLayers: 32, textLayers: 4, mels: 128 };
  assert.equal(classify({ ...turboQ5, ftype: 8 }).size, "turbo-q5");
  assert.equal(classify({ ...turboQ5, ftype: 2008 }).size, "turbo-q5");
  assert.equal(
    classify({ vocab: 51866, state: 1280, audioLayers: 32, textLayers: 32, mels: 128, ftype: 8 })
      .size,
    "large-q5"
  );
});

test("refuses real models no slot can hold", () => {
  assert.deepEqual(classify({ vocab: 51864, state: 384, audioLayers: 4, textLayers: 4 }), {
    status: "unsupported",
    reason: "english-only",
  });
  // tiny q5_0 has no registry slot
  assert.equal(
    classify({ state: 384, audioLayers: 4, textLayers: 4, ftype: 8 }).reason,
    "quantization"
  );
  // q8_0
  assert.equal(
    classify({ state: 512, audioLayers: 6, textLayers: 6, ftype: 7 }).reason,
    "quantization"
  );
  // large-v2 (80 mel bins) is not the registry's large-v3
  assert.equal(
    classify({ state: 1280, audioLayers: 32, textLayers: 32, mels: 80 }).reason,
    "variant"
  );
  // distil-large-v3 (2 decoder layers)
  assert.equal(
    classify({ vocab: 51866, state: 1280, audioLayers: 32, textLayers: 2, mels: 128 }).reason,
    "variant"
  );
});

test("headers without Whisper hyperparameters are unknown, not guessed", () => {
  const zeros = Buffer.alloc(48);
  zeros.writeUInt32LE(0x67676d6c, 0);
  assert.deepEqual(classifyWhisperGgmlHeader(parseWhisperGgmlHeader(zeros), MODELS), {
    status: "unknown",
  });
  assert.equal(parseWhisperGgmlHeader(Buffer.from("GGUF")), null);
  const gguf = Buffer.alloc(48);
  gguf.write("GGUF", 0, "ascii");
  assert.equal(parseWhisperGgmlHeader(gguf), null);
});
