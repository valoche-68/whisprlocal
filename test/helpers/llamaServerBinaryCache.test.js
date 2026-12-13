const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const LLAMA_VULKAN_BIN_SUBDIR = "llama-vulkan";

function loadLlamaServer(t, { userData, resourcesPath }) {
  const modulePath = require.resolve("../../src/helpers/llamaServer");
  delete require.cache[modulePath];
  const origLoad = Module._load;
  const origResourcesPath = process.resourcesPath;
  process.resourcesPath = resourcesPath;
  Module._load = function (request, parent, isMain) {
    if (request === "electron") {
      return { app: { getPath: () => userData, isReady: () => true } };
    }
    if (parent?.filename === modulePath && request === "./debugLogger") {
      return { debug() {}, info() {}, warn() {}, error() {} };
    }
    return origLoad.call(this, request, parent, isMain);
  };
  let LlamaServerManager;
  try {
    LlamaServerManager = require(modulePath);
  } finally {
    Module._load = origLoad;
  }
  t.after(() => {
    process.resourcesPath = origResourcesPath;
    delete require.cache[modulePath];
  });
  return LlamaServerManager;
}

test(
  "secondary LlamaServerManager instances (e.g. accessibility-llama) reflect Vulkan pack install, deletion, and GPU reset",
  { skip: process.platform === "darwin" },
  (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wl-llama-cache-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const userData = path.join(root, "userData");
    const resourcesPath = path.join(root, "resources");
    const ext = process.platform === "win32" ? ".exe" : "";
    const cpuBin = path.join(
      resourcesPath,
      "bin",
      `llama-server-${process.platform}-${process.arch}-cpu${ext}`
    );
    const vulkanBin = path.join(
      userData,
      "bin",
      LLAMA_VULKAN_BIN_SUBDIR,
      `llama-server-vulkan${ext}`
    );
    fs.mkdirSync(path.dirname(cpuBin), { recursive: true });
    fs.writeFileSync(cpuBin, "#!/bin/sh\n");

    const LlamaServerManager = loadLlamaServer(t, { userData, resourcesPath });
    const primary = new LlamaServerManager({ sidecarName: "llama" });
    const accessibilityLlama = new LlamaServerManager({
      sidecarName: "accessibility-llama",
      idleTimeoutMs: 5000,
    });

    // Both start with only the CPU binary cached.
    assert.deepEqual(primary.getServerBinaryPaths(), { cpu: cpuBin });
    assert.deepEqual(accessibilityLlama.getServerBinaryPaths(), { cpu: cpuBin });

    // Vulkan pack is downloaded into userData/bin/llama-vulkan without touching accessibilityLlama.
    fs.mkdirSync(path.dirname(vulkanBin), { recursive: true });
    fs.writeFileSync(vulkanBin, "#!/bin/sh\n");
    primary.cachedServerBinaryPaths = null;

    assert.deepEqual(accessibilityLlama.getServerBinaryPaths(), {
      vulkan: vulkanBin,
      cpu: cpuBin,
    });

    // GPU reset on primary invalidates secondary instance's cache generation as well.
    primary.resetGpuDetection();
    assert.deepEqual(accessibilityLlama.getServerBinaryPaths(), {
      vulkan: vulkanBin,
      cpu: cpuBin,
    });

    // Vulkan pack is deleted: secondary instance drops the removed Vulkan path immediately.
    fs.rmSync(vulkanBin, { force: true });
    assert.deepEqual(accessibilityLlama.getServerBinaryPaths(), { cpu: cpuBin });

    // Manually stubbed cachedServerBinaryPaths (used in unit tests) remains untouched.
    const stubbed = new LlamaServerManager();
    stubbed.cachedServerBinaryPaths = { default: "/stub/llama-server" };
    assert.deepEqual(stubbed.getServerBinaryPaths(), { default: "/stub/llama-server" });
  }
);
