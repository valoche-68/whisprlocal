const fs = require("fs");
const path = require("path");
const { app } = require("electron");
const debugLogger = require("./debugLogger");
const { parseDbTimestamp } = require("./dbTimestamp");

// "OpenWhispr-...-{id}.webm", or legacy "{id}.webm".
function transcriptionIdFromFile(file) {
  const basename = path.basename(file, ".webm");
  const lastDash = basename.lastIndexOf("-");
  return lastDash !== -1 ? basename.slice(lastDash + 1) : basename;
}

class AudioStorageManager {
  constructor() {
    this.audioDir = path.join(app.getPath("userData"), "audio");
    this.ensureAudioDir();
  }

  ensureAudioDir() {
    try {
      fs.mkdirSync(this.audioDir, { recursive: true });
    } catch (error) {
      debugLogger.error(
        "Failed to create audio directory",
        { error: error.message },
        "audio-storage"
      );
    }
  }

  _buildFilename(transcriptionId, timestamp) {
    if (timestamp) {
      // Named in the user's own wall clock, so the stored instant has to be
      // resolved before it is read -- a bare SQLite timestamp is UTC, not local.
      const d = parseDbTimestamp(timestamp);
      if (d) {
        const pad = (n) => String(n).padStart(2, "0");
        const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
        const time = `${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
        return `OpenWhispr-${date}-${time}-${transcriptionId}.webm`;
      }
    }
    return `OpenWhispr-${transcriptionId}.webm`;
  }

  saveAudio(transcriptionId, audioBuffer, timestamp) {
    try {
      const filename = this._buildFilename(transcriptionId, timestamp);
      const filePath = path.join(this.audioDir, filename);
      fs.writeFileSync(filePath, audioBuffer);
      debugLogger.debug(
        "Audio saved",
        { transcriptionId, filename, size: audioBuffer.length },
        "audio-storage"
      );
      return { success: true, path: filePath };
    } catch (error) {
      debugLogger.error(
        "Failed to save audio",
        { transcriptionId, error: error.message },
        "audio-storage"
      );
      return { success: false };
    }
  }

  getAudioPath(transcriptionId, { strict = false } = {}) {
    try {
      const files = fs.readdirSync(this.audioDir);
      const match = files.find(
        (f) => f.endsWith(`-${transcriptionId}.webm`) || f === `${transcriptionId}.webm`
      );
      if (match) return path.join(this.audioDir, match);
    } catch (error) {
      if (strict && error.code !== "ENOENT") throw error;
    }
    return null;
  }

  getAudioBuffer(transcriptionId) {
    const filePath = this.getAudioPath(transcriptionId);
    if (!filePath) return null;
    try {
      return fs.readFileSync(filePath);
    } catch (error) {
      debugLogger.error(
        "Failed to read audio",
        { transcriptionId, error: error.message },
        "audio-storage"
      );
      return null;
    }
  }

  deleteAudio(transcriptionId) {
    try {
      const { failedIds } = this.deleteAudioForTranscriptions([transcriptionId]);
      return { success: failedIds.length === 0 };
    } catch (error) {
      debugLogger.error(
        "Failed to delete audio",
        { transcriptionId, error: error.message },
        "audio-storage"
      );
      return { success: false };
    }
  }

  // Deletes the recordings of many transcriptions with one directory read, so
  // clearing a long history doesn't rescan the folder once per row.
  deleteAudioForTranscriptions(transcriptionIds) {
    const ids = new Set(transcriptionIds.map(String));
    if (ids.size === 0) return { deleted: 0, failedIds: [] };
    return this._deleteMatchingAudio((id) => ids.has(id));
  }

  deleteAllAudio({ exceptTranscriptionIds = [] } = {}) {
    const except = new Set(exceptTranscriptionIds.map(String));
    return this._deleteMatchingAudio((id) => !except.has(id));
  }

  _deleteMatchingAudio(matches) {
    const failedIds = new Set();
    let deleted = 0;
    let files;
    try {
      files = fs.readdirSync(this.audioDir);
    } catch (error) {
      if (error.code === "ENOENT") return { deleted, failedIds: [] };
      error.audioDirectoryUnreadable = true;
      throw error;
    }
    for (const file of files) {
      if (!file.endsWith(".webm")) continue;
      const id = transcriptionIdFromFile(file);
      if (!matches(id)) continue;
      try {
        fs.unlinkSync(path.join(this.audioDir, file));
        deleted++;
      } catch (error) {
        if (error.code === "ENOENT") continue;
        failedIds.add(id);
        debugLogger.error(
          "Failed to delete audio file",
          { file, error: error.message },
          "audio-storage"
        );
      }
    }
    return { deleted, failedIds: [...failedIds] };
  }

  cleanupExpiredAudio(retentionDays, databaseManager) {
    try {
      const cutoffMs = Date.now() - retentionDays * 86400000;
      // Device-wide like the setting: an account that has left this device must
      // not keep a recording past the period Settings promises.
      const files = fs.readdirSync(this.audioDir).filter((f) => f.endsWith(".webm"));
      const expiredIds = new Set();
      const remainingIds = new Set();
      let deleted = 0;
      let kept = 0;

      for (const file of files) {
        const filePath = path.join(this.audioDir, file);
        const id = transcriptionIdFromFile(file);
        try {
          const stats = fs.statSync(filePath);
          if (stats.mtimeMs < cutoffMs) {
            fs.unlinkSync(filePath);
            expiredIds.add(id);
            deleted++;
            continue;
          }
        } catch (error) {
          if (error.code === "ENOENT") continue;
          debugLogger.error(
            "Failed to process audio file during cleanup",
            { file, error: error.message },
            "audio-storage"
          );
        }
        remainingIds.add(id);
        kept++;
      }

      // A legacy copy and a timestamped one can expire at different times.
      if (expiredIds.size && databaseManager) {
        databaseManager.clearAudioFlags([...expiredIds].filter((id) => !remainingIds.has(id)));
      }

      debugLogger.info("Audio cleanup complete", { deleted, kept, retentionDays }, "audio-storage");
      return { deleted, kept };
    } catch (error) {
      debugLogger.error("Audio cleanup failed", { error: error.message }, "audio-storage");
      return { deleted: 0, kept: 0 };
    }
  }

  getStorageUsage({ exceptTranscriptionIds = [] } = {}) {
    try {
      const except = new Set(exceptTranscriptionIds.map(String));
      const files = fs
        .readdirSync(this.audioDir)
        .filter((f) => f.endsWith(".webm") && !except.has(transcriptionIdFromFile(f)));
      let totalBytes = 0;
      for (const file of files) {
        try {
          const stats = fs.statSync(path.join(this.audioDir, file));
          totalBytes += stats.size;
        } catch {
          // Skip files that can't be stat'd
        }
      }
      return { fileCount: files.length, totalBytes };
    } catch (error) {
      if (error.code === "ENOENT") return { fileCount: 0, totalBytes: 0 };
      debugLogger.error("Failed to get storage usage", { error: error.message }, "audio-storage");
      throw error;
    }
  }
}

module.exports = AudioStorageManager;
