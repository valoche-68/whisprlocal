const { EventEmitter, once } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const { execFile, spawn } = require("node:child_process");
const { app, net } = require("electron");
const updates = require("./archiveUpdates.cjs");
const { isSavingBeforeQuit } = require("../helpers/quitSave");

function managedInstallationBase(executable) {
  const versions = path.dirname(path.dirname(executable));
  if (path.basename(versions) !== "versions") return null;
  const base = path.dirname(versions);
  try {
    const marker = JSON.parse(fs.readFileSync(path.join(base, "install.json"), "utf8"));
    return marker?.format === "unpacked" ? base : null;
  } catch {
    return null;
  }
}

function isDebianExecutable(executable) {
  if (!executable) return false;
  try {
    // dpkg records installed paths, so match the running binary, not a package
    // elsewhere on the machine or the launcher symlink used to start the app.
    const name = path.basename(executable);
    const directory = path.dirname(executable);
    return fs
      .readFileSync("/var/lib/dpkg/info/whisprlocal.list", "utf8")
      .split("\n")
      .some((entry) => {
        if (entry === executable) return true;
        if (!path.isAbsolute(entry) || path.basename(entry) !== name) return false;
        // Resolve parent aliases such as a symlinked /opt without following the binary.
        try {
          return fs.realpathSync(path.dirname(entry)) === directory;
        } catch {
          return false;
        }
      });
  } catch {
    return false;
  }
}

class LinuxUpdateBackend extends EventEmitter {
  constructor() {
    super();
    this.autoInstallOnAppQuit = false;
    this.isApplying = false;
    this.isDownloading = false;
    this.pendingCheck = null;
    app.on("before-quit", () => {
      if (this.deferManagedApply || isSavingBeforeQuit()) return;
      if (this.autoInstallOnAppQuit && this.staged && this.isManaged && !this.isApplying) {
        this.launchApplier({ relaunch: false }).catch((err) => {
          if (this.listenerCount("error") > 0) this.emit("error", err);
        });
      }
    });
    try {
      this.executable = fs.realpathSync(process.execPath);
    } catch {
      this.executable = null;
    }
    this.base = this.executable ? managedInstallationBase(this.executable) : null;
    this.isManaged = this.base !== null;
    this.deb = !this.isManaged && isDebianExecutable(this.executable);
  }
  setFeedURL() {}
  async checkForUpdates() {
    // Keep the offer and its release notes tied to the file the user can install.
    if (!this.isDownloading && !this.staged) {
      this.pendingCheck ??= this.fetchLatestRelease().finally(() => {
        this.pendingCheck = null;
      });
      await this.pendingCheck;
    }
    return this.info
      ? { isUpdateAvailable: true, updateInfo: this.info }
      : { isUpdateAvailable: false };
  }
  async fetchLatestRelease() {
    this.emit("checking-for-update");
    let info;
    try {
      info = await updates.releaseInfo(net.fetch.bind(net), app.getVersion());
    } catch (e) {
      if (this.isDownloading || this.staged) return;
      this.emit("error", e);
      throw e;
    }
    // A transfer of the earlier offer may have started while this check was in flight.
    if (this.isDownloading || this.staged) return;
    this.info = info;
    if (info) this.emit("update-available", info);
    else this.emit("update-not-available");
  }
  async downloadUpdate() {
    if (this.staged) return;
    if (this.isDownloading) throw new Error("Update download already in progress");
    const info = this.info;
    if (!info) throw new Error("Check for updates first");
    if (!this.isManaged && !this.deb)
      throw new Error("Install this archive with resources/install.sh to enable managed updates");
    this.isDownloading = true;
    try {
      const file = await updates.downloadVerified(
        net.fetch.bind(net),
        info,
        this.deb ? "deb" : "tar.gz",
        path.join(app.getPath("userData"), "updates"),
        (p) => this.emit("download-progress", p)
      );
      this.staged = this.deb ? file : await updates.stageArchive(file, this.base, info.version);
      this.emit("update-downloaded", info);
    } catch (e) {
      this.emit("error", e);
      throw e;
    } finally {
      this.isDownloading = false;
    }
  }
  deferManagedUpdateUntilExit() {
    this.deferManagedApply = true;
  }

  async applyManagedUpdateAtExit() {
    if (!this.deferManagedApply || !this.isManaged || !this.staged || this.isApplying) return;
    if (this.pendingRelaunch === undefined && !this.autoInstallOnAppQuit) return;
    await this.launchApplier({ relaunch: this.pendingRelaunch ?? false });
    this.pendingRelaunch = undefined;
  }

  quitAndInstall(_isSilent = false, isForceRunAfter = true) {
    const shouldRelaunch = isForceRunAfter !== false;
    if (!this.staged) throw new Error("No staged update");
    if (this.deb) {
      if (!isDebianExecutable(this.executable))
        throw new Error(
          "The running executable is no longer listed in the WhisprLocal Debian package"
        );
      if (this.isApplying) throw new Error("Update installation already in progress");
      this.isApplying = true;
      return new Promise((resolve, reject) => {
        const fail = (err) => {
          this.isApplying = false;
          try {
            if (this.listenerCount("error") > 0) this.emit("error", err);
          } finally {
            reject(err);
          }
        };
        try {
          execFile("pkexec", ["/usr/bin/dpkg", "-i", this.staged], (err) => {
            if (err) {
              fail(err);
              return;
            }
            try {
              if (shouldRelaunch) app.relaunch();
              app.quit();
              resolve();
            } catch (relaunchErr) {
              fail(relaunchErr);
            }
          });
        } catch (err) {
          fail(err);
        }
      });
    }
    if (!this.isManaged) throw new Error("This installation does not support automatic updates");
    if (this.deferManagedApply) {
      if (this.isApplying || this.pendingRelaunch !== undefined) {
        throw new Error("Update installation already in progress");
      }
      this.pendingRelaunch = shouldRelaunch;
      try {
        app.quit();
      } catch (error) {
        this.pendingRelaunch = undefined;
        throw error;
      }
      return Promise.resolve();
    }
    return this.launchApplier({ relaunch: shouldRelaunch }).then(() => app.quit());
  }
  async launchApplier({ relaunch = true } = {}) {
    if (this.isApplying) throw new Error("Update installation already in progress");
    this.isApplying = true;
    try {
      const args = [path.join(__dirname, "applyUpdate.cjs")];
      if (!relaunch) args.push("--no-relaunch");
      args.push(String(process.pid), this.base, this.staged);
      const child = spawn(process.execPath, args, {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        detached: true,
        stdio: "ignore",
      });
      // spawn() also reports failures asynchronously via the child's error event.
      await once(child, "spawn");
      child.unref();
    } catch (err) {
      this.isApplying = false;
      throw err;
    }
  }
}
module.exports = LinuxUpdateBackend;
