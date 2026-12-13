const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const { execFile, spawn } = require("node:child_process");
const { app, net } = require("electron");
const updates = require("./archiveUpdates.cjs");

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
    app.on("before-quit", () => {
      if (this.autoInstallOnAppQuit && this.staged && this.isManaged && !this.isApplying) {
        try {
          this.launchApplier({ relaunch: false });
        } catch (err) {
          if (this.listenerCount("error") > 0) this.emit("error", err);
        }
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
    this.emit("checking-for-update");
    try {
      this.info = await updates.releaseInfo(net.fetch.bind(net), app.getVersion());
      if (this.info) {
        this.emit("update-available", this.info);
        return { isUpdateAvailable: true, updateInfo: this.info };
      }
      this.emit("update-not-available");
      return { isUpdateAvailable: false };
    } catch (e) {
      this.emit("error", e);
      throw e;
    }
  }
  async downloadUpdate() {
    if (!this.info) throw new Error("Check for updates first");
    if (!this.isManaged && !this.deb)
      throw new Error(
        "Install this archive with scripts/whisprlocal/install.sh to enable managed updates"
      );
    try {
      const file = await updates.downloadVerified(
        net.fetch.bind(net),
        this.info,
        this.deb ? "deb" : "tar.gz",
        path.join(app.getPath("userData"), "updates"),
        (p) => this.emit("download-progress", p)
      );
      this.staged = this.deb
        ? file
        : await updates.stageArchive(file, this.base, this.info.version);
      this.emit("update-downloaded", this.info);
    } catch (e) {
      this.emit("error", e);
      throw e;
    }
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
    this.launchApplier({ relaunch: shouldRelaunch });
    app.quit();
  }
  launchApplier({ relaunch = true } = {}) {
    if (this.isApplying) return;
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
      child.unref();
    } catch (err) {
      this.isApplying = false;
      throw err;
    }
  }
}
module.exports = LinuxUpdateBackend;
