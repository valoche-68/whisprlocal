// Reads the hyperparameters every whisper.cpp GGML (.bin) model starts with and maps them to
// the registry slot (tiny, base, ..., turbo-q5) the file can fill. This is what lets an import
// or a Hugging Face file land in the right slot whatever its file name. whisper.cpp itself
// reads the same fields (whisper_model_load), so a file this rejects would not run as the
// slot's model anyway. Pure: no Electron, no network.
const fsp = require("node:fs/promises");

const WHISPER_GGML_MAGIC = 0x67676d6c; // "ggml", little-endian uint32 at offset 0
const WHISPER_GGML_HEADER_BYTES = 48; // magic + 11 int32 hyperparameters
// whisper.cpp stores ftype + GGML_QNT_VERSION * GGML_QNT_VERSION_FACTOR
const GGML_QNT_VERSION_FACTOR = 1000;
const FTYPE_F32 = 0;
const FTYPE_F16 = 1;
const FTYPE_Q5_0 = 8;
// Multilingual vocabularies: 51865 (v1/v2 sizes), 51866 (large-v3, turbo). English-only
// (.en) models have 51864 and ignore the language setting, so they fill no slot.
const MIN_MULTILINGUAL_VOCAB = 51865;

// Architecture → registry family. Keyed by audio width, audio layers, text layers, mel bins.
const FAMILIES = [
  { family: "tiny", audioState: 384, audioLayers: 4, textLayers: 4, mels: 80 },
  { family: "base", audioState: 512, audioLayers: 6, textLayers: 6, mels: 80 },
  { family: "small", audioState: 768, audioLayers: 12, textLayers: 12, mels: 80 },
  { family: "medium", audioState: 1024, audioLayers: 24, textLayers: 24, mels: 80 },
  // The registry's Large is large-v3 (128 mel bins); v1/v2 (80) is another model.
  { family: "large", audioState: 1280, audioLayers: 32, textLayers: 32, mels: 128 },
  { family: "turbo", audioState: 1280, audioLayers: 32, textLayers: 4, mels: 128 },
];

function parseWhisperGgmlHeader(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < WHISPER_GGML_HEADER_BYTES) return null;
  if (buffer.readUInt32LE(0) !== WHISPER_GGML_MAGIC) return null;
  const field = (index) => buffer.readInt32LE(4 + index * 4);
  return {
    nVocab: field(0),
    nAudioCtx: field(1),
    nAudioState: field(2),
    nAudioHead: field(3),
    nAudioLayer: field(4),
    nTextCtx: field(5),
    nTextState: field(6),
    nTextHead: field(7),
    nTextLayer: field(8),
    nMels: field(9),
    ftype: field(10),
  };
}

// Returns { status: "match", size }, { status: "unsupported", reason } when the file is a real
// Whisper model that no slot can hold, or { status: "unknown" } when the header carries no
// Whisper hyperparameters (callers may then fall back to the file name).
function classifyWhisperGgmlHeader(header, whisperModels = {}) {
  if (!header) return { status: "unknown" };
  if (header.nAudioCtx !== 1500 || header.nTextCtx !== 448) return { status: "unknown" };
  if (![80, 128].includes(header.nMels) || header.nVocab <= 0) return { status: "unknown" };

  if (header.nVocab < MIN_MULTILINGUAL_VOCAB)
    return { status: "unsupported", reason: "english-only" };

  const match = FAMILIES.find(
    (f) =>
      f.audioState === header.nAudioState &&
      f.audioLayers === header.nAudioLayer &&
      f.textLayers === header.nTextLayer &&
      f.mels === header.nMels
  );
  if (!match) return { status: "unsupported", reason: "variant" };

  const ftype =
    ((header.ftype % GGML_QNT_VERSION_FACTOR) + GGML_QNT_VERSION_FACTOR) % GGML_QNT_VERSION_FACTOR;
  let size;
  if (ftype === FTYPE_F16 || ftype === FTYPE_F32) size = match.family;
  else if (ftype === FTYPE_Q5_0) size = `${match.family}-q5`;
  else return { status: "unsupported", reason: "quantization" };

  if (!Object.hasOwn(whisperModels, size))
    return { status: "unsupported", reason: ftype === FTYPE_Q5_0 ? "quantization" : "variant" };
  return { status: "match", size };
}

async function readWhisperGgmlHeader(filePath) {
  let fh;
  try {
    fh = await fsp.open(filePath, "r");
    const buffer = Buffer.alloc(WHISPER_GGML_HEADER_BYTES);
    const { bytesRead } = await fh.read(buffer, 0, WHISPER_GGML_HEADER_BYTES, 0);
    return parseWhisperGgmlHeader(buffer.subarray(0, bytesRead));
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}

async function detectWhisperSlotFromFile(filePath, whisperModels) {
  return classifyWhisperGgmlHeader(await readWhisperGgmlHeader(filePath), whisperModels);
}

module.exports = {
  WHISPER_GGML_MAGIC,
  WHISPER_GGML_HEADER_BYTES,
  parseWhisperGgmlHeader,
  classifyWhisperGgmlHeader,
  readWhisperGgmlHeader,
  detectWhisperSlotFromFile,
};
