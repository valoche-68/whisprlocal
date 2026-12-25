const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const Module = require("node:module");
const { EventEmitter } = require("node:events");
const target = require.resolve("../../src/local/linuxUpdateBackend.cjs");
const applyUpdatePath = require.resolve("../../src/local/applyUpdate.cjs");
const { parseArgs } = require("../../src/local/applyUpdate.cjs");

const debList = "/var/lib/dpkg/info/whisprlocal.list";
const debExecutable = "/opt/WhisprLocal/whisprlocal-app";
const managedBase = "/tmp/managed";
const managedExecutable = managedBase + "/versions/0.1.0/whisprlocal-app";
const portableExecutable = "/tmp/extracted/whisprlocal-app";

function spawnedChild() {
  const child = new EventEmitter();
  child.unref = () => {};
  queueMicrotask(() => child.emit("spawn"));
  return child;
}

function fixture({
  executable = portableExecutable,
  debInstalled = false,
  marker,
  debDirectory,
  execFile: customExecFile,
  spawn: customSpawn,
} = {}) {
  const app = new EventEmitter();
  const calls = [];
  const files = new Map(
    [
      [debList, debInstalled ? `/opt/WhisprLocal\n${debExecutable}\n` : undefined],
      [managedBase + "/install.json", marker],
    ].filter(([, value]) => value !== undefined)
  );
  app.quit = () => {
    calls.push(["quit"]);
    app.emit("before-quit");
  };
  app.relaunch = () => calls.push(["relaunch"]);
  app.getPath = () => "/tmp/profile";

  const original = Module._load;
  Module._load = function (name, parent, ...args) {
    if (parent?.filename === target) {
      if (name === "electron") return { app, net: { fetch() {} } };
      if (name === "node:fs") {
        return {
          // Simulate resolving the launcher alias to the executable that is actually running.
          realpathSync: (file) => {
            if (file === process.execPath) return executable;
            if (file === "/opt/WhisprLocal" && debDirectory) return debDirectory;
            return file;
          },
          existsSync: (file) => files.has(file),
          readFileSync: (file) => {
            if (!files.has(file)) throw new Error("Missing file: " + file);
            return files.get(file);
          },
        };
      }
      if (name === "./archiveUpdates.cjs") {
        return {
          downloadVerified: async (_fetch, _info, format) => {
            calls.push(["download", format]);
            return "/tmp/update." + format;
          },
          stageArchive: async (file, base, version) => {
            calls.push(["stage", file, base, version]);
            return base + "/versions/" + version;
          },
        };
      }
      if (name === "node:child_process") {
        return {
          execFile: (cmd, args, callback) => {
            calls.push(["exec", cmd, args]);
            if (customExecFile) return customExecFile(cmd, args, callback);
            callback(null);
          },
          spawn: (...args) => {
            calls.push(["spawn", ...args]);
            if (customSpawn) return customSpawn(...args);
            return spawnedChild();
          },
        };
      }
    }
    return original.call(this, name, parent, ...args);
  };
  delete require.cache[target];
  let backend;
  try {
    const Backend = require(target);
    backend = new Backend();
  } finally {
    Module._load = original;
    delete require.cache[target];
  }
  backend.info = { version: "0.1.1" };
  return { backend, app, calls, files };
}

test("a portable copy cannot download or install a Debian update when the package coexists", async () => {
  const { backend, app, calls } = fixture({ debInstalled: true });
  assert.equal(backend.isManaged, false);
  assert.equal(backend.deb, false);
  await assert.rejects(backend.downloadUpdate(), /resources\/install\.sh/);

  backend.staged = "/tmp/update.deb";
  assert.throws(() => backend.quitAndInstall(), /does not support automatic updates/);
  backend.autoInstallOnAppQuit = true;
  app.emit("before-quit");
  assert.deepEqual(calls, []);
});

test("a managed installation uses its own archive even when Debian is also installed", async () => {
  const { backend, calls } = fixture({
    executable: managedExecutable,
    marker: '{"format":"unpacked"}',
    debInstalled: true,
  });
  assert.equal(backend.isManaged, true);
  assert.equal(backend.deb, false);
  await backend.downloadUpdate();
  backend.autoInstallOnAppQuit = true;
  await backend.quitAndInstall();

  assert.deepEqual(calls[0], ["download", "tar.gz"]);
  assert.deepEqual(calls[1], ["stage", "/tmp/update.tar.gz", managedBase, "0.1.1"]);
  assert.deepEqual(
    calls.map(([action]) => action),
    ["download", "stage", "spawn", "quit"]
  );
  assert.equal(calls[2][3].env.ELECTRON_RUN_AS_NODE, "1");
  assert.deepEqual(calls[2][2].slice(-2), [managedBase, managedBase + "/versions/0.1.1"]);
});

test("a Debian installation installs the package for its own executable", async () => {
  const { backend, calls } = fixture({ executable: debExecutable, debInstalled: true });
  assert.equal(backend.isManaged, false);
  assert.equal(backend.deb, true);
  await backend.downloadUpdate();
  await backend.quitAndInstall();
  assert.deepEqual(calls, [
    ["download", "deb"],
    ["exec", "pkexec", ["/usr/bin/dpkg", "-i", "/tmp/update.deb"]],
    ["relaunch"],
    ["quit"],
  ]);
});

test("an aliased Debian installation directory still identifies its own executable", async () => {
  const { backend, calls } = fixture({
    executable: "/srv/opt/WhisprLocal/whisprlocal-app",
    debDirectory: "/srv/opt/WhisprLocal",
    debInstalled: true,
  });
  assert.equal(backend.deb, true);
  await backend.downloadUpdate();
  assert.deepEqual(calls, [["download", "deb"]]);
});

test("a Debian package removed after staging cannot be reinstalled by the updater", async () => {
  const { backend, calls, files } = fixture({
    executable: debExecutable,
    debInstalled: true,
  });
  await backend.downloadUpdate();
  files.delete(debList);
  assert.throws(() => backend.quitAndInstall(), /no longer listed/);
  assert.deepEqual(calls, [["download", "deb"]]);
});

test("an invalid install marker cannot enable archive updates", async () => {
  const { backend, calls } = fixture({
    executable: managedExecutable,
    marker: '{"format":"unknown"}',
    debInstalled: true,
  });
  await assert.rejects(backend.downloadUpdate(), /install\.sh/);
  assert.deepEqual(calls, []);
});

test("downloaded managed update applies once on quit without relaunch only when enabled", async () => {
  const { backend, app, calls } = fixture({
    executable: managedExecutable,
    marker: '{"format":"unpacked"}',
  });
  await backend.downloadUpdate();
  app.emit("before-quit");
  assert.equal(calls.filter(([action]) => action === "spawn").length, 0);
  backend.autoInstallOnAppQuit = true;
  app.emit("before-quit");
  app.emit("before-quit");
  const spawns = calls.filter(([action]) => action === "spawn");
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0][2][1], "--no-relaunch");
  assert.deepEqual(spawns[0][2].slice(-2), [managedBase, managedBase + "/versions/0.1.1"]);
});

test("cancelled pkexec waits for outcome, keeps staged deb, blocks overlap and allows retry", async () => {
  const pending = [];
  const { backend, app, calls } = fixture({
    executable: debExecutable,
    debInstalled: true,
    execFile: (_cmd, _args, callback) => {
      pending.push(callback);
    },
  });
  const errors = [];
  backend.on("error", (err) => errors.push(err));

  await backend.downloadUpdate();
  assert.equal(backend.staged, "/tmp/update.deb");

  let firstSettled = false;
  const firstInstall = backend.quitAndInstall();
  firstInstall.then(
    () => {
      firstSettled = true;
    },
    () => {
      firstSettled = true;
    }
  );
  await new Promise(setImmediate);
  assert.equal(firstSettled, false, "must wait for pkexec/dpkg to finish");
  assert.equal(backend.isApplying, true);
  assert.throws(() => backend.quitAndInstall(), /already in progress/);
  assert.equal(pending.length, 1);

  const cancelled = Object.assign(new Error("pkexec dismissed"), { code: 126 });
  pending.shift()(cancelled);
  await assert.rejects(firstInstall, { code: 126 });

  assert.equal(backend.isApplying, false);
  assert.equal(backend.staged, "/tmp/update.deb", "staged deb must be preserved on failure");
  assert.equal(errors.length, 1);
  assert.equal(errors[0], cancelled);
  assert.equal(
    calls.some(([action]) => action === "relaunch" || action === "quit"),
    false
  );
  // Quitting after a failed Debian install must not trigger the managed applier.
  backend.autoInstallOnAppQuit = true;
  app.emit("before-quit");
  assert.equal(calls.filter(([action]) => action === "spawn").length, 0);

  // Retrying in the same session reuses the kept staged .deb and completes cleanly.
  const retryInstall = backend.quitAndInstall();
  assert.equal(pending.length, 1);
  pending.shift()(null);
  await retryInstall;

  assert.deepEqual(calls, [
    ["download", "deb"],
    ["exec", "pkexec", ["/usr/bin/dpkg", "-i", "/tmp/update.deb"]],
    ["exec", "pkexec", ["/usr/bin/dpkg", "-i", "/tmp/update.deb"]],
    ["relaunch"],
    ["quit"],
  ]);
});

test("failed dpkg rejects cleanly without an error listener, keeps staged deb and allows retry", async () => {
  const outcomes = [Object.assign(new Error("dpkg failed"), { code: 1 }), null];
  const { backend, calls } = fixture({
    executable: debExecutable,
    debInstalled: true,
    execFile: (_cmd, _args, callback) => {
      setImmediate(() => callback(outcomes.shift()));
    },
  });

  await backend.downloadUpdate();
  await assert.rejects(backend.quitAndInstall(), { code: 1 });
  assert.equal(backend.staged, "/tmp/update.deb");
  assert.equal(backend.isApplying, false);
  assert.equal(
    calls.some(([action]) => action === "relaunch" || action === "quit"),
    false
  );

  await backend.quitAndInstall();
  assert.deepEqual(
    calls.map(([action]) => action),
    ["download", "exec", "exec", "relaunch", "quit"]
  );
});

test("managed applier spawn failure resets isApplying and keeps staged directory", async () => {
  let failOnce = true;
  const { backend, calls } = fixture({
    executable: managedExecutable,
    marker: '{"format":"unpacked"}',
    spawn: () => {
      if (failOnce) {
        failOnce = false;
        throw new Error("spawn EAGAIN");
      }
      return spawnedChild();
    },
  });

  await backend.downloadUpdate();
  const staged = backend.staged;
  await assert.rejects(backend.quitAndInstall(), /spawn EAGAIN/);
  assert.equal(backend.isApplying, false);
  assert.equal(backend.staged, staged);

  await backend.quitAndInstall();
  assert.equal(backend.isApplying, true);
  assert.deepEqual(
    calls.map(([action]) => action),
    ["download", "stage", "spawn", "spawn", "quit"]
  );
  const lastSpawn = calls.filter(([action]) => action === "spawn").at(-1);
  assert.equal(lastSpawn[2].includes("--no-relaunch"), false);
});

test("quitAndInstall honors isForceRunAfter=false for managed and Debian updates", async () => {
  const managed = fixture({
    executable: managedExecutable,
    marker: '{"format":"unpacked"}',
  });
  await managed.backend.downloadUpdate();
  await managed.backend.quitAndInstall(false, false);
  const spawnCall = managed.calls.find(([action]) => action === "spawn");
  assert.ok(spawnCall);
  assert.equal(spawnCall[2][1], "--no-relaunch");

  const deb = fixture({ executable: debExecutable, debInstalled: true });
  await deb.backend.downloadUpdate();
  await deb.backend.quitAndInstall(false, false);
  assert.deepEqual(deb.calls, [
    ["download", "deb"],
    ["exec", "pkexec", ["/usr/bin/dpkg", "-i", "/tmp/update.deb"]],
    ["quit"],
  ]);
});

test("before-quit spawn error does not crash shutdown and resets isApplying", async () => {
  const { backend, app } = fixture({
    executable: managedExecutable,
    marker: '{"format":"unpacked"}',
    spawn: () => {
      throw new Error("spawn EAGAIN");
    },
  });
  const errors = [];
  backend.on("error", (err) => errors.push(err));
  await backend.downloadUpdate();
  backend.autoInstallOnAppQuit = true;
  assert.doesNotThrow(() => app.emit("before-quit"));
  await new Promise(setImmediate);
  assert.equal(backend.isApplying, false);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /spawn EAGAIN/);
});

test("before-quit handles an asynchronous spawn error and can try again", async () => {
  const failedChild = new EventEmitter();
  let attempts = 0;
  const { backend, app, calls } = fixture({
    executable: managedExecutable,
    marker: '{"format":"unpacked"}',
    spawn: () => (++attempts === 1 ? failedChild : spawnedChild()),
  });
  const errors = [];
  backend.on("error", (error) => errors.push(error));
  await backend.downloadUpdate();
  backend.autoInstallOnAppQuit = true;
  app.emit("before-quit");
  assert.equal(backend.isApplying, true);
  const failure = new Error("spawn ENOENT");
  failedChild.emit("error", failure);
  await new Promise(setImmediate);
  assert.deepEqual(errors, [failure]);
  assert.equal(backend.isApplying, false);
  app.emit("before-quit");
  await new Promise(setImmediate);
  assert.equal(attempts, 2);
  assert.equal(backend.isApplying, true);
  assert.equal(
    calls.some(([action]) => action === "quit"),
    false
  );
});

test("applyUpdate.cjs parseArgs handles relaunch flags and validates inputs", () => {
  assert.deepEqual(parseArgs(["1234", "/opt/base", "/opt/base/versions/0.5.2"]), {
    pid: 1234,
    base: "/opt/base",
    target: "/opt/base/versions/0.5.2",
    relaunch: true,
  });
  assert.deepEqual(parseArgs(["--no-relaunch", "1234", "/opt/base", "/opt/base/versions/0.5.2"]), {
    pid: 1234,
    base: "/opt/base",
    target: "/opt/base/versions/0.5.2",
    relaunch: false,
  });
  assert.deepEqual(parseArgs(["--relaunch", "1234", "/opt/base", "/opt/base/versions/0.5.2"]), {
    pid: 1234,
    base: "/opt/base",
    target: "/opt/base/versions/0.5.2",
    relaunch: true,
  });
  assert.throws(
    () => parseArgs(["1", "/opt/base", "/opt/base/versions/0.5.2"]),
    /Invalid parent PID/
  );
  assert.throws(() => parseArgs(["--no-relaunch", "1234", "/opt/base"]), /Missing update paths/);
});

async function makeManagedInstallFixture(t) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "wl-apply-update-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const base = path.join(temp, "install");
  const oldDir = path.join(base, "versions", "0.5.1");
  const newDir = path.join(base, "versions", "0.5.2");
  const launchMarker = path.join(temp, "launched.txt");
  await fs.mkdir(oldDir, { recursive: true });
  await fs.mkdir(newDir, { recursive: true });
  await fs.writeFile(path.join(oldDir, "whisprlocal"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await fs.writeFile(
    path.join(newDir, "whisprlocal"),
    `#!/bin/sh\nprintf 'ran:%s\\n' "\${ELECTRON_RUN_AS_NODE:-unset}" > "${launchMarker}"\n`,
    { mode: 0o755 }
  );
  await fs.symlink(oldDir, path.join(base, "current"));
  return { base, oldDir, newDir, launchMarker };
}

async function getExitedPid() {
  const dummy = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  const pid = dummy.pid;
  await new Promise((resolve) => dummy.once("exit", resolve));
  return pid;
}

test("applyUpdate.cjs switches version without relaunching when --no-relaunch is passed", async (t) => {
  const { base, oldDir, newDir, launchMarker } = await makeManagedInstallFixture(t);
  const deadPid = await getExitedPid();
  execFileSync(
    process.execPath,
    [applyUpdatePath, "--no-relaunch", String(deadPid), base, newDir],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    }
  );
  assert.equal(await fs.realpath(path.join(base, "current")), newDir);
  assert.equal(await fs.realpath(path.join(base, "previous")), oldDir);
  await new Promise((r) => setTimeout(r, 150));
  await assert.rejects(fs.access(launchMarker), { code: "ENOENT" });
});

test("applyUpdate.cjs switches version and relaunches without ELECTRON_RUN_AS_NODE by default", async (t) => {
  const { base, oldDir, newDir, launchMarker } = await makeManagedInstallFixture(t);
  const deadPid = await getExitedPid();
  execFileSync(process.execPath, [applyUpdatePath, String(deadPid), base, newDir], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  assert.equal(await fs.realpath(path.join(base, "current")), newDir);
  assert.equal(await fs.realpath(path.join(base, "previous")), oldDir);
  let marker = null;
  for (let i = 0; i < 40; i++) {
    try {
      marker = await fs.readFile(launchMarker, "utf8");
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  assert.equal(marker, "ran:unset\n");
});

for (const explicit of [true, false]) {
  test(`managed ${explicit ? "install" : "auto-update"} waits for the last save before starting the PID timeout`, async (t) => {
    const { backend, app, calls } = fixture({
      executable: managedExecutable,
      marker: '{"format":"unpacked"}',
    });
    backend.deferManagedUpdateUntilExit();
    backend.autoInstallOnAppQuit = !explicit;
    await backend.downloadUpdate();
    const spawns = () => calls.filter(([action]) => action === "spawn");
    const { createQuitSave } = require("../../src/helpers/quitSave");
    const retry = Promise.withResolvers();
    const exited = Promise.withResolvers();
    let saves = 0;
    const quitSave = createQuitSave({
      getPage: () => ({
        isVisible: () => false,
        webContents: {
          isCrashed: () => false,
          isLoadingMainFrame: () => false,
          executeJavaScript: async () => ++saves % 2 === 0,
        },
      }),
      canSave: () => true,
      t: (key) => key,
      showMessageBox: async () => (saves === 1 ? { response: 0 } : retry.promise),
      onStay: () => {},
    });
    const main = await fs.readFile(path.join(__dirname, "../../main.js"), "utf8");
    app.quit = () => app.emit("before-quit", { preventDefault() {} });
    app.exit = exited.resolve;
    require("node:vm").runInNewContext(
      main.slice(
        main.indexOf("  let isShuttingDown = false;"),
        main.indexOf("\n}\n\nfunction beginTeardown")
      ),
      {
        app,
        quitSave,
        updateManager: backend,
        ipcHandlers: null,
        beginTeardown() {},
        sidecarRegistry: { shutdownAll: async () => {} },
      }
    );
    const request = () => (explicit ? quitSave.leave(() => backend.quitAndInstall()) : app.quit());
    // Reject the first quit. Neither manual nor automatic installation can start.
    await request();
    await new Promise(setImmediate);
    assert.equal(saves, 1);
    assert.equal(spawns().length, 0);
    await request();
    await new Promise(setImmediate);
    assert.equal(saves, 3);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.timers.tick(90_000);
    assert.equal(spawns().length, 0);
    assert.equal(backend.isApplying, false);
    retry.resolve({ response: 0 });
    assert.equal(await exited.promise, 0);
    assert.equal(saves, 4);
    await backend.applyManagedUpdateAtExit();
    assert.equal(spawns().length, 1);
    assert.equal(spawns()[0][2].includes("--no-relaunch"), !explicit);
  });
}
