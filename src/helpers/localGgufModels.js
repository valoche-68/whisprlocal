const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { readGgufMetadataFromFile } = require("./ggufMetadata");
const {
  IMPORTED_LOCAL_PROVIDER_ID: IMPORTED_PROVIDER,
  isImportedLocalModelFileName,
} = require("../models/importedLocalModel");

// Text decoder families available in the bundled llama-server. Hub GGUF metadata also
// covers audio, embeddings and vision weights, so the format alone is insufficient.
const TEXT_ARCHITECTURES = new Set([
  "llama",
  "qwen2",
  "qwen2moe",
  "qwen3",
  "qwen3moe",
  "qwen35",
  "qwen35moe",
  "gemma",
  "gemma2",
  "gemma3",
  "gemma4",
  "mistral3",
  "mistral4",
  "hy_v3",
  "hy_v4",
  "plamo2",
  "plamo3",
  "lfm2",
  "lfm2moe",
  "lfm3",
  "cohere2",
  "phi3",
  "phi4",
  "deepseek2",
  "deepseek3",
]);

const MIN_GGUF_BYTES = 1_000_000;

function ggufFileRefusal(fileName) {
  if (/-\d{5}-of-\d{5}\.gguf$/i.test(fileName)) return "split";
  if (/mmproj|projector/i.test(fileName)) return "projector";
  if (/(^|[-_.])(imatrix|draft|lora)([-_.]|$)/i.test(fileName)) return "auxiliary";
  return null;
}

function importedName(name) {
  const label = name
    .replace(/\.gguf$/i, "")
    .replace(/[^a-z0-9_.-]/gi, "_")
    .replace(/^[._-]+/, "")
    .slice(0, 150);
  return (label || "model") + ".gguf";
}

function importedModelId(name) {
  return IMPORTED_PROVIDER + ":" + name;
}

function listImportedModels(modelsDir) {
  let entries;
  try {
    entries = fs.readdirSync(path.join(modelsDir, IMPORTED_PROVIDER), { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  return entries.flatMap((entry) => {
    if (!entry.isFile() || !isImportedLocalModelFileName(entry.name)) return [];
    const fileName = path.join(IMPORTED_PROVIDER, entry.name);
    const stat = fs.statSync(path.join(modelsDir, fileName), { throwIfNoEntry: false });
    if (!stat || stat.size <= MIN_GGUF_BYTES) return [];
    const size =
      stat.size >= 1e9 ? (stat.size / 1e9).toFixed(1) + " GB" : Math.round(stat.size / 1e6) + " MB";
    return [
      {
        id: importedModelId(entry.name),
        name: entry.name.slice(0, -5),
        fileName,
        size,
        sizeBytes: stat.size,
        description: "",
      },
    ];
  });
}

async function stageImportedModel(modelsDir, name, writeStaged) {
  if (!isImportedLocalModelFileName(name) || ggufFileRefusal(name)) {
    throw Object.assign(new Error("Choose a standalone text GGUF model"), {
      code: "INVALID_MODEL",
    });
  }
  const dir = path.join(modelsDir, IMPORTED_PROVIDER);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const dest = path.join(dir, name);
  if (fs.existsSync(dest))
    throw Object.assign(new Error("Model already installed"), { code: "ALREADY_INSTALLED" });
  const temp = path.join(dir, "." + randomUUID() + ".part");
  try {
    await writeStaged(temp);
    const stat = await fsp.stat(temp);
    const metadata = stat.size > MIN_GGUF_BYTES && (await readGgufMetadataFromFile(temp));
    if (
      !TEXT_ARCHITECTURES.has(metadata?.architecture) ||
      !(metadata.tensorCount > 0) ||
      !(metadata.contextLength > 0) ||
      !metadata.tokenizer ||
      metadata.tokenizer === "none" ||
      (metadata.modelType && metadata.modelType !== "model") ||
      metadata.splitCount > 1 ||
      metadata.poolingType > 0
    ) {
      throw Object.assign(new Error("Choose a compatible text GGUF model"), {
        code: "INVALID_MODEL",
        reason: "architecture",
      });
    }
    await fsp.chmod(temp, 0o600);
    await fsp.link(temp, dest);
    return { success: true, model: importedModelId(name), fileName: name };
  } catch (error) {
    if (error.code === "EEXIST") {
      throw Object.assign(new Error("Model already installed"), { code: "ALREADY_INSTALLED" });
    }
    throw error;
  } finally {
    await Promise.all(
      [temp, temp + ".tmp"].map((file) => fsp.rm(file, { force: true }).catch(() => {}))
    );
  }
}

module.exports = {
  IMPORTED_PROVIDER,
  TEXT_ARCHITECTURES,
  ggufFileRefusal,
  importedName,
  listImportedModels,
  stageImportedModel,
};
