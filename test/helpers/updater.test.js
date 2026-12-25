const test = require("node:test");
const { afterEach, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const Module = require("node:module");

process.env.NODE_ENV = "test";

const updaterModulePath = require.resolve("../../src/updater.js");
const linuxBackendModulePath = require.resolve("../../src/local/linuxUpdateBackend.cjs");
const originalLoad = Module._load;
const originalPlatform = process.platform;
const originalAppImage = process.env.APPIMAGE;
const originalAppDir = process.env.APPDIR;

const STARTUP_DELAY_MS = 3000;
const PERIODIC_INTERVAL_MS = 4 * 60 * 60 * 1000;

function makeAutoUpdater({ offline = false } = {}) {
  const listeners = {};
  const autoUpdater = {
    calls: 0,
    downloads: 0,
    listeners,
    setFeedURL() {},
    on(event, handler) {
      listeners[event] = handler;
    },
    removeListener() {},
    checkForUpdates() {
      autoUpdater.calls += 1;
      if (offline) {
        // electron-updater emits the error before rejecting
        const error = new Error("net::ERR_INTERNET_DISCONNECTED");
        listeners.error?.(error);
        return Promise.reject(error);
      }
      return Promise.resolve({ isUpdateAvailable: false });
    },
    downloadUpdate() {
      autoUpdater.downloads += 1;
      return Promise.resolve();
    },
  };
  return autoUpdater;
}

// Keep the AppImage updater and the managed Linux updater isolated from the network.
function createUpdateManager(autoUpdater) {
  delete require.cache[updaterModulePath];
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === "electron-updater") return { autoUpdater };
    if (request === "./local/linuxUpdateBackend.cjs")
      return class {
        constructor() {
          return autoUpdater;
        }
      };
    if (request === "electron") {
      const emitter = { on() {}, removeListener() {} };
      return { autoUpdater: emitter, app: emitter };
    }
    if (request === "child_process") return { execSync: () => "0" };
    return originalLoad.call(this, request, parent, isMain);
  };
  const UpdateManager = require(updaterModulePath);
  return new UpdateManager();
}

function makeRendererWindow(sent) {
  return {
    isDestroyed: () => false,
    webContents: {
      send(channel) {
        sent.push(channel);
      },
    },
  };
}

function setPlatform(platform) {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
}

beforeEach((t) => {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", () => {});
  setPlatform("linux");
  process.env.APPIMAGE = "/opt/WhisprLocal.AppImage";
  process.env.APPDIR = require("node:path").dirname(
    require("node:fs").realpathSync(process.execPath)
  );
});

afterEach(() => {
  Module._load = originalLoad;
  setPlatform(originalPlatform);
  if (originalAppImage === undefined) delete process.env.APPIMAGE;
  else process.env.APPIMAGE = originalAppImage;
  if (originalAppDir === undefined) delete process.env.APPDIR;
  else process.env.APPDIR = originalAppDir;
});

test("startup and periodic checks run whether or not automatic updates are on", async (t) => {
  for (const enabled of [true, false, null]) {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const autoUpdater = makeAutoUpdater();
    const manager = createUpdateManager(autoUpdater);
    if (enabled !== null) manager.setAutoUpdatesEnabled(enabled);

    manager.checkForUpdatesOnStartup();
    t.mock.timers.tick(STARTUP_DELAY_MS);
    assert.equal(autoUpdater.calls, 1, `startup check with preference ${enabled}`);
    await new Promise(setImmediate);
    t.mock.timers.tick(PERIODIC_INTERVAL_MS);
    assert.equal(autoUpdater.calls, 2, `periodic check with preference ${enabled}`);
    await new Promise(setImmediate);

    manager.cleanup();
    t.mock.timers.reset();
  }
});

test("before the renderer syncs the preference, an available update is not downloaded", () => {
  const autoUpdater = makeAutoUpdater();
  const manager = createUpdateManager(autoUpdater);

  autoUpdater.listeners["update-available"]({ version: "9.9.9" });
  assert.equal(autoUpdater.downloads, 0);

  manager.cleanup();
});

test("with automatic updates on, an available update downloads itself exactly once", () => {
  const autoUpdater = makeAutoUpdater();
  const manager = createUpdateManager(autoUpdater);
  manager.setAutoUpdatesEnabled(true);

  autoUpdater.listeners["update-available"]({ version: "9.9.9" });
  assert.equal(autoUpdater.downloads, 1);

  // Skip periodic checks and tolerate an already outstanding result.
  manager._autoCheckForUpdates("Periodic");
  assert.equal(autoUpdater.calls, 0);
  autoUpdater.listeners["update-available"]({ version: "9.9.9" });
  assert.equal(autoUpdater.downloads, 1);

  autoUpdater.listeners["update-downloaded"]({ version: "9.9.9" });
  manager._autoCheckForUpdates("Periodic");
  assert.equal(autoUpdater.calls, 0);
  autoUpdater.listeners["update-available"]({ version: "9.9.9" });
  assert.equal(autoUpdater.downloads, 1, "a downloaded update is never fetched again");

  manager.cleanup();
});

test("with automatic updates off, an available update waits for the user", () => {
  const autoUpdater = makeAutoUpdater();
  const manager = createUpdateManager(autoUpdater);
  manager.setAutoUpdatesEnabled(false);

  autoUpdater.listeners["update-available"]({ version: "9.9.9" });
  assert.equal(autoUpdater.downloads, 0);

  manager.cleanup();
});

test("deferInstallOnQuit clears the AppImage installer flag", () => {
  const autoUpdater = makeAutoUpdater();
  const manager = createUpdateManager(autoUpdater);
  assert.equal(autoUpdater.autoInstallOnAppQuit, true);

  manager.deferInstallOnQuit();
  assert.equal(autoUpdater.autoInstallOnAppQuit, false);

  manager.cleanup();
});

test("enabling automatic updates after the startup check found one starts the download", () => {
  const autoUpdater = makeAutoUpdater();
  const manager = createUpdateManager(autoUpdater);

  autoUpdater.listeners["update-available"]({ version: "9.9.9" });
  assert.equal(autoUpdater.downloads, 0, "preference unknown, so nothing downloads yet");

  manager.setAutoUpdatesEnabled(true);
  assert.equal(autoUpdater.downloads, 1);

  manager.setAutoUpdatesEnabled(true);
  assert.equal(autoUpdater.downloads, 1, "re-syncing the preference does not restart it");

  manager.cleanup();
});

test("a failed background check only reaches renderers as update-error", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const autoUpdater = makeAutoUpdater({ offline: true });
  const manager = createUpdateManager(autoUpdater);
  const sent = [];
  manager.setWindowManager({
    mainWindow: makeRendererWindow(sent),
    controlPanelWindow: makeRendererWindow(sent),
  });

  manager.checkForUpdatesOnStartup();
  t.mock.timers.tick(STARTUP_DELAY_MS);
  assert.deepEqual([...new Set(sent)], ["update-error"]);

  manager.cleanup();
});

test("on macOS and Windows the updater reports itself as unsupported", async () => {
  for (const platform of ["darwin", "win32"]) {
    setPlatform(platform);
    const manager = createUpdateManager(makeAutoUpdater());
    assert.equal((await manager.getUpdateStatus()).isSupported, false, platform);
    manager.cleanup();
  }
});

test("AppImage and managed Linux installs only use the WhisprLocal release feed", async () => {
  for (const appImage of [true, false]) {
    if (!appImage) delete process.env.APPIMAGE;
    const autoUpdater = makeAutoUpdater();
    autoUpdater.setFeedURL = (feed) => {
      assert.deepEqual(feed, {
        provider: "github",
        owner: "valoche-68",
        repo: "whisprlocal",
        private: false,
      });
    };
    const manager = createUpdateManager(autoUpdater);
    assert.equal((await manager.getUpdateStatus()).isSupported, true);
    assert.equal((await manager.checkForUpdates()).updateAvailable, false);
    assert.equal(autoUpdater.calls, 1);
    manager.cleanup();
  }
});

function createLinuxBackendManager({
  executable,
  debInstalled = false,
  marker,
  releaseInfo = async () => ({ version: "0.5.2", releaseDate: "2026-12-13", releaseNotes: "" }),
  download,
  execFile,
  spawn,
} = {}) {
  delete process.env.APPIMAGE;
  delete require.cache[updaterModulePath];
  delete require.cache[linuxBackendModulePath];

  const app = new EventEmitter();
  const calls = [];
  const debList = "/var/lib/dpkg/info/whisprlocal.list";
  const managedBase = "/tmp/managed-updater-test";
  const files = new Map(
    [
      [debList, debInstalled ? `/opt/WhisprLocal\n/opt/WhisprLocal/whisprlocal-app\n` : undefined],
      [managedBase + "/install.json", marker],
    ].filter(([, value]) => value !== undefined)
  );
  app.quit = () => {
    calls.push(["quit"]);
    app.emit("before-quit");
  };
  app.relaunch = () => calls.push(["relaunch"]);
  app.getPath = () => "/tmp/profile";
  app.getVersion = () => "0.5.1";

  let backendInstance = null;
  const nativeAutoUpdater = new EventEmitter();

  Module._load = function loadWithLinuxBackend(request, parent, isMain) {
    if (parent?.filename === linuxBackendModulePath) {
      if (request === "electron") return { app, net: { fetch() {} } };
      if (request === "node:fs") {
        return {
          realpathSync: (file) => (file === process.execPath ? executable : file),
          existsSync: (file) => files.has(file),
          readFileSync: (file) => {
            if (!files.has(file)) throw new Error("Missing file: " + file);
            return files.get(file);
          },
        };
      }
      if (request === "./archiveUpdates.cjs") {
        return {
          releaseInfo,
          downloadVerified: async (_fetch, info, format) => {
            calls.push(["download", format]);
            if (download) await download(info);
            return "/tmp/WhisprLocal-" + info.version + "." + format;
          },
          stageArchive: async (file, base, version) => {
            calls.push(["stage", file, base, version]);
            return base + "/versions/" + version;
          },
        };
      }
      if (request === "node:child_process") {
        return {
          execFile: (cmd, args, callback) => {
            calls.push(["exec", cmd, args]);
            if (execFile) return execFile(cmd, args, callback);
            callback(null);
          },
          spawn: (...args) => {
            calls.push(["spawn", ...args]);
            if (spawn) return spawn(...args);
            const child = new EventEmitter();
            child.unref = () => {};
            queueMicrotask(() => child.emit("spawn"));
            return child;
          },
        };
      }
    }
    if (parent?.filename === updaterModulePath) {
      if (request === "./local/linuxUpdateBackend.cjs") {
        const RealBackend = originalLoad.call(this, request, parent, isMain);
        return class InstrumentedLinuxUpdateBackend extends RealBackend {
          constructor() {
            super();
            backendInstance = this;
          }
        };
      }
      if (request === "electron") {
        return { autoUpdater: nativeAutoUpdater, app };
      }
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  const UpdateManager = require(updaterModulePath);
  const manager = new UpdateManager();
  return { manager, backend: backendInstance, calls, app };
}

test("managed update keeps the chosen version during delayed checks and after staging", async () => {
  const transfer = Promise.withResolvers();
  const lateCheck = Promise.withResolvers();
  let checks = 0;
  const initialOffer = { version: "0.5.2", releaseNotes: "Initial release" };
  const { manager, backend, calls } = createLinuxBackendManager({
    executable: "/tmp/managed-updater-test/versions/0.5.1/whisprlocal-app",
    marker: '{"format":"unpacked"}',
    releaseInfo: async () => (++checks === 1 ? initialOffer : lateCheck.promise),
    download: () => transfer.promise,
  });
  const sent = [];
  manager.setWindowManager({ mainWindow: makeRendererWindow(sent) });
  await manager.checkForUpdates();
  const first = manager.checkForUpdates();
  const second = manager.checkForUpdates();
  const pending = manager.downloadUpdate();
  await assert.rejects(backend.downloadUpdate(), /already in progress/);
  lateCheck.resolve({ version: "0.5.3", releaseNotes: "Newer release" });
  assert.equal((await first).version, "0.5.2");
  assert.equal((await second).version, "0.5.2");
  assert.equal((await manager.checkForUpdates()).version, "0.5.2");
  assert.equal(manager.isDownloading, true);
  transfer.resolve();
  await pending;
  assert.equal((await manager.checkForUpdates()).version, "0.5.2");
  assert.equal((await manager.getUpdateInfo()).releaseNotes, initialOffer.releaseNotes);
  assert.equal(checks, 2);
  assert.deepEqual(
    sent.filter((event) => event !== "checking-for-update"),
    ["update-available", "update-downloaded"]
  );
  assert.deepEqual(calls, [
    ["download", "tar.gz"],
    ["stage", "/tmp/WhisprLocal-0.5.2.tar.gz", "/tmp/managed-updater-test", "0.5.2"],
  ]);
  manager.cleanup();
});

test("a failed transfer allows a fresh check and a download of the newer package", async () => {
  let version = "0.5.2";
  const { manager, backend } = createLinuxBackendManager({
    executable: "/opt/WhisprLocal/whisprlocal-app",
    debInstalled: true,
    releaseInfo: async () => ({ version }),
    download: async (info) => {
      if (info.version === "0.5.2") throw new Error("Connection interrupted");
    },
  });
  await manager.checkForUpdates();
  await assert.rejects(manager.downloadUpdate(), /Connection interrupted/);
  version = "0.5.3";
  assert.equal((await manager.checkForUpdates()).version, version);
  await manager.downloadUpdate();
  assert.equal(backend.staged, "/tmp/WhisprLocal-0.5.3.deb");
  assert.equal((await manager.getUpdateInfo()).version, version);
  manager.cleanup();
});

test("managed install quits only after spawn succeeds and retries an asynchronous failure", async () => {
  const children = [];
  const { manager, backend, calls } = createLinuxBackendManager({
    executable: "/tmp/managed-updater-test/versions/0.5.1/whisprlocal-app",
    marker: '{"format":"unpacked"}',
    spawn: () => {
      const child = new EventEmitter();
      child.unref = () => calls.push(["unref"]);
      children.push(child);
      return child;
    },
  });
  await manager.checkForUpdates();
  await manager.downloadUpdate();
  const failed = manager.installUpdate();
  await new Promise(setImmediate);
  assert.equal(
    calls.some(([action]) => action === "quit"),
    false
  );
  assert.equal((await manager.installUpdate()).success, false);
  children[0].emit("error", new Error("spawn EAGAIN"));
  await assert.rejects(failed, /spawn EAGAIN/);
  assert.equal(manager.isInstalling, false);
  assert.equal(backend.isApplying, false);
  assert.equal((await manager.getUpdateStatus()).updateDownloaded, true);
  const retry = manager.installUpdate();
  children[1].emit("spawn");
  assert.equal((await retry).success, true);
  assert.deepEqual(
    calls.map(([action]) => action),
    ["download", "stage", "spawn", "spawn", "unref", "quit"]
  );
  manager.cleanup();
});

test("Debian pkexec/dpkg failures wait for outcome, preserve staged update and allow same-session retry", async () => {
  const pendingExec = [];
  const offlineCheck = Promise.withResolvers();
  let checks = 0;
  const { manager, backend, calls } = createLinuxBackendManager({
    executable: "/opt/WhisprLocal/whisprlocal-app",
    debInstalled: true,
    releaseInfo: async () => {
      if (++checks > 1) return offlineCheck.promise;
      return { version: "0.5.2", releaseDate: "2026-12-13", releaseNotes: "Fix" };
    },
    execFile: (_cmd, _args, callback) => {
      pendingExec.push(callback);
    },
  });
  const sent = [];
  manager.setWindowManager({
    mainWindow: makeRendererWindow(sent),
    controlPanelWindow: null,
  });

  const check = await manager.checkForUpdates();
  assert.equal(check.updateAvailable, true);
  const concurrentCheck = manager.checkForUpdates();
  await manager.downloadUpdate();
  assert.equal((await manager.getUpdateStatus()).updateDownloaded, true);
  assert.equal((await manager.getUpdateInfo())?.version, "0.5.2");
  assert.equal(backend.staged, "/tmp/WhisprLocal-0.5.2.deb");

  // 1. Start install: must stay pending until pkexec/dpkg finishes and block overlap.
  let settled = false;
  const firstAttempt = manager.installUpdate();
  firstAttempt.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    }
  );
  await new Promise(setImmediate);
  assert.equal(settled, false);
  assert.equal(manager.isInstalling, true);
  assert.deepEqual(await manager.installUpdate(), {
    success: false,
    message: "Update installation already in progress",
  });
  assert.equal(pendingExec.length, 1);

  // A concurrent offline check must not prematurely clear isInstalling while pkexec is open.
  offlineCheck.reject(new Error("net::ERR_INTERNET_DISCONNECTED"));
  assert.equal((await concurrentCheck).version, "0.5.2");
  assert.equal(manager.isInstalling, true);
  assert.equal(sent.includes("update-error"), false);
  backend.emit("error", new Error("Unrelated background failure"));
  assert.equal(manager.isInstalling, true);
  assert.equal((await manager.installUpdate()).success, false);
  assert.equal(pendingExec.length, 1);

  // Cancel pkexec (exit 126): rejects, resets isInstalling, preserves downloaded + staged state.
  pendingExec.shift()(Object.assign(new Error("pkexec dismissed"), { code: 126 }));
  await assert.rejects(firstAttempt, { code: 126 });
  assert.equal(manager.isInstalling, false);
  assert.equal(backend.isApplying, false);
  assert.equal((await manager.getUpdateStatus()).updateDownloaded, true);
  assert.equal((await manager.getUpdateInfo())?.version, "0.5.2");
  assert.equal(backend.staged, "/tmp/WhisprLocal-0.5.2.deb");
  assert.ok(sent.includes("update-error"));
  // Already downloaded: calling downloadUpdate again must not re-fetch.
  const redownload = await manager.downloadUpdate();
  assert.equal(redownload.success, true);
  assert.equal(calls.filter(([action]) => action === "download").length, 1);

  // 2. Retry in same session and fail dpkg (exit 1): still allows another retry.
  const secondAttempt = manager.installUpdate();
  await new Promise(setImmediate);
  assert.equal(pendingExec.length, 1);
  pendingExec.shift()(Object.assign(new Error("dpkg lock busy"), { code: 1 }));
  await assert.rejects(secondAttempt, { code: 1 });
  assert.equal(manager.isInstalling, false);
  assert.equal(backend.staged, "/tmp/WhisprLocal-0.5.2.deb");
  assert.equal(
    calls.some(([action]) => action === "relaunch" || action === "quit"),
    false
  );

  // 3. Third attempt succeeds and relaunches using the same staged package.
  const thirdAttempt = manager.installUpdate();
  await new Promise(setImmediate);
  assert.equal(pendingExec.length, 1);
  pendingExec.shift()(null);
  assert.deepEqual(await thirdAttempt, {
    success: true,
    message: "Update installation started",
  });
  assert.deepEqual(calls, [
    ["download", "deb"],
    ["exec", "pkexec", ["/usr/bin/dpkg", "-i", "/tmp/WhisprLocal-0.5.2.deb"]],
    ["exec", "pkexec", ["/usr/bin/dpkg", "-i", "/tmp/WhisprLocal-0.5.2.deb"]],
    ["exec", "pkexec", ["/usr/bin/dpkg", "-i", "/tmp/WhisprLocal-0.5.2.deb"]],
    ["relaunch"],
    ["quit"],
  ]);

  manager.cleanup();
});

test("AppImage install preserves synchronous success and recovers if electron-updater emits an error", async () => {
  const autoUpdater = makeAutoUpdater();
  let failOnce = true;
  let quitAndInstallCalls = 0;
  autoUpdater.quitAndInstall = () => {
    quitAndInstallCalls += 1;
    if (failOnce) {
      failOnce = false;
      // BaseUpdater.quitAndInstall catches doInstall errors and emits "error" without throwing.
      autoUpdater.listeners.error?.(new Error("AppImage target read-only"));
    }
  };

  const manager = createUpdateManager(autoUpdater);
  const sent = [];
  manager.setWindowManager({
    mainWindow: makeRendererWindow(sent),
    controlPanelWindow: null,
  });

  autoUpdater.listeners["update-downloaded"]({ version: "0.5.2" });
  await assert.rejects(manager.installUpdate(), /AppImage target read-only/);
  assert.equal(manager.isInstalling, false);
  assert.equal((await manager.getUpdateStatus()).updateDownloaded, true);
  assert.ok(sent.includes("update-error"));

  assert.deepEqual(await manager.installUpdate(), {
    success: true,
    message: "Update installation started",
  });
  assert.equal(manager.isInstalling, true);
  assert.equal(quitAndInstallCalls, 2);
  assert.deepEqual(await manager.installUpdate(), {
    success: false,
    message: "Update installation already in progress",
  });

  manager.cleanup();
});

test("managed and portable Linux update states do not regress through UpdateManager", async () => {
  // Managed unpacked installation stages tar.gz, spawns applier once and quits.
  const managed = createLinuxBackendManager({
    executable: "/tmp/managed-updater-test/versions/0.5.1/whisprlocal-app",
    marker: '{"format":"unpacked"}',
    debInstalled: true,
  });
  await managed.manager.checkForUpdates();
  await managed.manager.downloadUpdate();
  assert.equal((await managed.manager.getUpdateStatus()).updateDownloaded, true);
  assert.deepEqual(await managed.manager.installUpdate(), {
    success: true,
    message: "Update installation started",
  });
  assert.deepEqual(
    managed.calls.map(([action]) => action),
    ["download", "stage", "spawn", "quit"]
  );
  managed.manager.cleanup();

  // Portable copy refuses download and never marks updateDownloaded.
  const portable = createLinuxBackendManager({
    executable: "/tmp/portable-updater-test/whisprlocal-app",
    debInstalled: true,
  });
  await portable.manager.checkForUpdates();
  await assert.rejects(portable.manager.downloadUpdate(), /install\.sh/);
  assert.equal(portable.manager.isDownloading, false);
  assert.equal((await portable.manager.getUpdateStatus()).updateDownloaded, false);
  assert.deepEqual(portable.calls, []);
  portable.manager.cleanup();
});

test("a cancelled note save leaves the staged Linux update available", async () => {
  const updater = makeAutoUpdater();
  let installs = 0;
  updater.quitAndInstall = () => installs++;
  const manager = createUpdateManager(updater);
  manager.updateDownloaded = true;
  manager.saveBeforeInstall = async () => false;
  assert.equal((await manager.installUpdate()).cancelled, true);
  assert.equal(manager.isInstalling, false);
  assert.equal(installs, 0);
  manager.saveBeforeInstall = async (install) => install();
  assert.equal((await manager.installUpdate()).success, true);
  assert.equal(installs, 1);
  manager.cleanup();
});
