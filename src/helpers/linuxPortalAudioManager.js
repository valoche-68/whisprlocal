const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const debugLogger = require("./debugLogger");

const START_TIMEOUT_MS = 15000;
const STOP_TIMEOUT_MS = 5000;
const PROBE_TIMEOUT_MS = 5000;

class LinuxPortalAudioManager {
  constructor() {
    this.process = null;
    this.stderrBuffer = "";
    this.onChunk = null;
    this.onError = null;
    this.onWarning = null;
    this.isStopping = false;
    this.stoppingProcesses = new WeakSet();
    this.stopPromise = null;
    this.cachedCapability = null;
    this.capabilityPromise = null;
  }

  isSupported() {
    return process.platform === "linux";
  }

  isAvailable() {
    return !!this.resolveBinary();
  }

  resolveBinary() {
    const candidates = new Set([
      path.join(__dirname, "..", "..", "resources", "bin", "linux-system-audio-helper"),
      path.join(__dirname, "..", "..", "resources", "linux-system-audio-helper"),
    ]);

    if (process.resourcesPath) {
      candidates.add(path.join(process.resourcesPath, "linux-system-audio-helper"));
      candidates.add(path.join(process.resourcesPath, "bin", "linux-system-audio-helper"));
      candidates.add(
        path.join(process.resourcesPath, "resources", "bin", "linux-system-audio-helper")
      );
      candidates.add(
        path.join(
          process.resourcesPath,
          "app.asar.unpacked",
          "resources",
          "bin",
          "linux-system-audio-helper"
        )
      );
    }

    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }

    return null;
  }

  async getCapability({ force = false } = {}) {
    if (!this.isSupported()) {
      return this._buildCapability({ available: false, error: "Not running on Linux." });
    }

    if (!force && this.cachedCapability) {
      return this.cachedCapability;
    }

    if (!force && this.capabilityPromise) {
      return this.capabilityPromise;
    }

    const promise = this._probeCapability()
      .catch((error) => {
        debugLogger.warn(
          "[LinuxPortalAudioManager] Capability probe failed",
          { error: error.message },
          "meeting"
        );
        return this._buildCapability({ available: false, error: error.message });
      })
      .then((capability) => {
        this.cachedCapability = capability;
        return capability;
      })
      .finally(() => {
        this.capabilityPromise = null;
      });

    this.capabilityPromise = promise;
    return promise;
  }

  async start({ onChunk, onError, onWarning } = {}) {
    const capability = await this.getCapability();
    if (!capability.available || !capability.supportsSystemAudio) {
      throw new Error(capability.error || "Linux PipeWire system audio helper is unavailable.");
    }

    if (this.process) {
      this.onChunk = onChunk || null;
      this.onError = onError || null;
      this.onWarning = onWarning || null;
      return;
    }

    const binaryPath = this._prepareBinary();
    const args = ["start"];

    const child = spawn(binaryPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
    });

    this.process = child;
    this.onChunk = onChunk || null;
    this.onError = onError || null;
    this.onWarning = onWarning || null;
    this.isStopping = false;
    this.stderrBuffer = "";

    await new Promise((resolve, reject) => {
      let settled = false;
      let terminalErrorReported = false;
      const timeout = setTimeout(() => {
        finish(reject, new Error("Timed out starting Linux PipeWire system audio capture."), true);
      }, START_TIMEOUT_MS);

      const finish = (callback, value, shouldStop = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (shouldStop && this.process === child) {
          void this.stop();
        }
        callback(value);
      };

      const handleStderrMessage = (message) => {
        if (message.type === "start") {
          finish(resolve);
          return;
        }

        if (message.type === "warning") {
          this.onWarning?.(message);
          return;
        }

        if (message.type === "error") {
          terminalErrorReported = true;
          const error = this._buildProcessError(message);
          if (!settled) {
            finish(reject, error, true);
          } else {
            this.onError?.(error);
          }
        }
      };

      child.stdout.on("data", (chunk) => {
        if (this.process !== child) return;
        this.onChunk?.(chunk);
      });

      child.stderr.on("data", (chunk) => {
        if (this.process !== child) return;
        this._consumeStderr(chunk, handleStderrMessage);
      });

      child.on("error", (error) => {
        if (this.process === child) {
          this.process = null;
          this.stderrBuffer = "";
        }
        this.stoppingProcesses.delete(child);
        finish(reject, error);
      });

      child.on("close", (code, signal) => {
        if (this.process === child && this.stderrBuffer.trim()) {
          this._consumeStderr("\n", handleStderrMessage);
        }

        const isCurrentProcess = this.process === child;
        const wasStopping =
          this.stoppingProcesses.has(child) || (isCurrentProcess && this.isStopping);
        this.stoppingProcesses.delete(child);
        if (isCurrentProcess) {
          this.process = null;
          this.stderrBuffer = "";
        }

        if (!settled) {
          finish(
            reject,
            new Error(
              `Linux PipeWire audio helper exited before start (code ${code ?? "null"}, signal ${signal ?? "null"}).`
            )
          );
          return;
        }

        if (isCurrentProcess && !wasStopping && !terminalErrorReported) {
          this.onError?.(
            new Error(
              `Linux PipeWire audio helper exited unexpectedly (code ${code ?? "null"}, signal ${signal ?? "null"}).`
            )
          );
        }
      });
    });
  }

  async stop() {
    if (!this.process) {
      if (this.stopPromise) {
        await this.stopPromise;
      }
      return;
    }

    const child = this.process;
    this.process = null;
    this.stderrBuffer = "";
    this.onChunk = null;
    this.onError = null;
    this.onWarning = null;
    this.isStopping = true;
    this.stoppingProcesses.add(child);

    const pendingStop = new Promise((resolve) => {
      let done = false;
      const settle = () => {
        if (done) return;
        done = true;
        clearTimeout(timeout);
        child.removeListener("close", settle);
        child.removeListener("error", settle);
        resolve();
      };

      const timeout = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          settle();
        }
      }, STOP_TIMEOUT_MS);

      child.once("close", settle);
      child.once("error", settle);

      try {
        child.kill("SIGTERM");
      } catch {
        settle();
      }
    }).finally(() => {
      if (!this.process) {
        this.isStopping = false;
      }
      if (this.stopPromise === pendingStop) {
        this.stopPromise = null;
      }
    });

    this.stopPromise = pendingStop;
    await pendingStop;
  }

  _prepareBinary() {
    const binaryPath = this.resolveBinary();
    if (!binaryPath) {
      throw new Error(
        "Linux PipeWire system audio helper not found. Run `npm run compile:linux-system-audio` before packaging."
      );
    }

    try {
      fs.accessSync(binaryPath, fs.constants.X_OK);
    } catch {
      fs.chmodSync(binaryPath, 0o755);
    }

    return binaryPath;
  }

  async _probeCapability() {
    if (!this.resolveBinary()) {
      return this._buildCapability({
        available: false,
        error: "Linux PipeWire system audio helper binary not found.",
      });
    }

    const result = await this._runJsonCommand(["probe"], PROBE_TIMEOUT_MS);
    return this._buildCapability(result);
  }

  _buildCapability(result = {}) {
    const portalVersion = Number.isFinite(result?.portalVersion) ? result.portalVersion : null;
    const supportsPersistMode = !!result?.supportsPersistMode;
    const supportsRestoreToken = !!result?.supportsRestoreToken;
    const supportsSystemAudio = !!result?.supportsSystemAudio;
    const supportsNativeCapture = !!result?.supportsNativeCapture;
    const available = !!result?.ok && supportsSystemAudio && supportsNativeCapture;

    return {
      available,
      portalVersion,
      supportsPersistMode,
      supportsRestoreToken,
      supportsPersistentPortalGrant: false,
      supportsNativeCapture,
      supportsPersistentGrant: false,
      supportsSystemAudio,
      error: typeof result?.error === "string" ? result.error : null,
      source: typeof result?.source === "string" ? result.source : null,
    };
  }

  _runJsonCommand(args, timeoutMs) {
    const binaryPath = this._prepareBinary();
    const child = spawn(binaryPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";

    return new Promise((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => {
        finish(reject, new Error(`Linux PipeWire helper timed out running ${args[0]}.`), true);
      }, timeoutMs);

      const finish = (callback, value, shouldStop = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (shouldStop) {
          try {
            child.kill("SIGKILL");
          } catch {}
        }
        callback(value);
      };

      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString();
      });

      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString();
      });

      child.on("error", (error) => {
        finish(reject, error);
      });

      child.on("close", (code, signal) => {
        if (settled) return;

        if (code !== 0) {
          const message =
            stderr.trim() || stdout.trim() || (signal ? `signal ${signal}` : `exit code ${code}`);
          finish(reject, new Error(message));
          return;
        }

        try {
          finish(resolve, JSON.parse(stdout.trim() || "{}"));
        } catch (error) {
          finish(
            reject,
            new Error(
              `Linux PipeWire helper returned invalid JSON for ${args[0]}: ${stdout.trim().slice(0, 200)}`
            )
          );
        }
      });
    });
  }

  _consumeStderr(chunk, onMessage) {
    this.stderrBuffer += chunk.toString();
    let newlineIndex = this.stderrBuffer.indexOf("\n");

    while (newlineIndex !== -1) {
      const line = this.stderrBuffer.slice(0, newlineIndex).trim();
      this.stderrBuffer = this.stderrBuffer.slice(newlineIndex + 1);

      if (line) {
        try {
          onMessage(JSON.parse(line));
        } catch {
          debugLogger.warn("[LinuxPortalAudioManager] Non-JSON stderr output", { line }, "meeting");
        }
      }

      newlineIndex = this.stderrBuffer.indexOf("\n");
    }
  }

  _buildProcessError(message) {
    const error = new Error(message.message || "Linux PipeWire system audio capture failed");
    error.code = message.code;
    error.status = message.status;
    error.operation = message.operation;
    return error;
  }
}

module.exports = LinuxPortalAudioManager;
