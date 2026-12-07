const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { EventEmitter } = require("node:events");
const target = require.resolve("../../src/local/linuxUpdateBackend.cjs");

const debList = "/var/lib/dpkg/info/whisprlocal.list";
const debExecutable = "/opt/WhisprLocal/whisprlocal-app";
const managedBase = "/tmp/managed";
const managedExecutable = managedBase + "/versions/0.1.0/whisprlocal-app";
const portableExecutable = "/tmp/extracted/whisprlocal-app";

function fixture({
  executable = portableExecutable,
  debInstalled = false,
  marker,
  debDirectory,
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
            callback(null);
          },
          spawn: (...args) => {
            calls.push(["spawn", ...args]);
            return { unref() {} };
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
  await assert.rejects(backend.downloadUpdate(), /install\.sh/);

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
  backend.quitAndInstall();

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
  backend.quitAndInstall();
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

test("downloaded managed update applies once on quit only when enabled", async () => {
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
  assert.equal(calls.filter(([action]) => action === "spawn").length, 1);
});
