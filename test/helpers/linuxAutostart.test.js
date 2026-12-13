const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const load = () => import("../../src/helpers/linuxAutostart.js");

// Assigning undefined to process.env coerces to the string "undefined", which
// would leak a bogus value into every later test in this file.
const MANAGED_ENV = [
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_DATA_DIRS",
  "APPIMAGE",
  "APPDIR",
  "NODE_ENV",
];

const ICON_THEME_SUBPATH = path.join("icons", "hicolor", "256x256", "apps", "whisprlocal.png");

function setEnv(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function withTmpXdgDirs(fn) {
  return async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-autostart-test-"));
    const saved = Object.fromEntries(MANAGED_ENV.map((name) => [name, process.env[name]]));
    MANAGED_ENV.forEach((name) => setEnv(name, undefined));
    process.env.APPDIR = path.dirname(fs.realpathSync(process.execPath));
    process.env.XDG_CONFIG_HOME = path.join(root, "config");
    process.env.XDG_DATA_HOME = path.join(root, "data");
    process.env.XDG_DATA_DIRS = path.join(root, "system-data");
    try {
      await fn(root);
    } finally {
      MANAGED_ENV.forEach((name) => setEnv(name, saved[name]));
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
}

function writeEntry(filePath, contents) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, contents);
}

function withExecPath(execPath, fn) {
  const saved = process.execPath;
  Object.defineProperty(process, "execPath", { value: execPath, configurable: true });
  try {
    fn();
  } finally {
    Object.defineProperty(process, "execPath", { value: saved, configurable: true });
  }
}

test(
  "prefers APPIMAGE over process.execPath, since execPath is the ephemeral mount",
  withTmpXdgDirs(async () => {
    const { resolveExecutablePath } = await load();

    process.env.APPIMAGE = "/home/user/Applications/WhisprLocal.AppImage";
    assert.equal(resolveExecutablePath(), "/home/user/Applications/WhisprLocal.AppImage");
  })
);

test(
  "falls back to process.execPath when there is no AppImage and no wrapper",
  withTmpXdgDirs(async () => {
    const { resolveExecutablePath } = await load();

    assert.equal(resolveExecutablePath(), process.execPath);
  })
);

// afterPack.js renames the binary to <name>-app and puts a wrapper script in its
// place, so pointing the entry at execPath would skip XWayland forcing, the
// --no-sandbox fallback and the user's flags file.
test(
  "points deb/rpm/tar.gz installs at the launcher wrapper, not the inner binary",
  withTmpXdgDirs(async (root) => {
    const { resolveExecutablePath } = await load();

    const installDir = path.join(root, "opt");
    fs.mkdirSync(installDir, { recursive: true });
    fs.writeFileSync(path.join(installDir, "whisprlocal"), "#!/bin/bash\n");
    withExecPath(path.join(installDir, "whisprlocal-app"), () => {
      assert.equal(resolveExecutablePath(), path.join(installDir, "whisprlocal"));
    });
  })
);

test(
  "keeps the inner binary when no wrapper sits beside it",
  withTmpXdgDirs(async (root) => {
    const { resolveExecutablePath } = await load();

    const orphan = path.join(root, "opt", "whisprlocal-app");
    fs.mkdirSync(path.dirname(orphan), { recursive: true });
    withExecPath(orphan, () => {
      assert.equal(resolveExecutablePath(), orphan);
    });
  })
);

test(
  "desktop file contents quote the exec path and reference the icon by theme name",
  withTmpXdgDirs(async () => {
    const { buildDesktopFileContents } = await load();

    const contents = buildDesktopFileContents("/a/b/WhisprLocal.AppImage", "whisprlocal");
    assert.match(contents, /^Exec="\/a\/b\/WhisprLocal\.AppImage" --hidden$/m);
    assert.match(contents, /^Icon=whisprlocal$/m);
    assert.match(contents, /^X-GNOME-Autostart-enabled=true$/m);
  })
);

// The flag has to be part of what syncAutostartEntry() compares against, or an
// up-to-date entry looks stale and gets rewritten on every single launch.
test(
  "an entry already carrying the hidden flag is not rewritten on startup",
  withTmpXdgDirs(async () => {
    const { setAutostartEnabled, syncAutostartEntry, getDesktopFilePath } = await load();

    process.env.APPIMAGE = "/apps/WhisprLocal.AppImage";
    setAutostartEnabled(true);
    assert.match(fs.readFileSync(getDesktopFilePath(), "utf8"), /^Exec=.* --hidden$/m);

    assert.equal(syncAutostartEntry(), false);
  })
);

// Entries written before the flag existed still launch the app, just with its
// window showing, so startup has to re-point them.
test(
  "an entry written before the hidden flag is re-pointed on startup",
  withTmpXdgDirs(async () => {
    const { syncAutostartEntry, getDesktopFilePath } = await load();

    process.env.APPIMAGE = "/apps/WhisprLocal.AppImage";
    writeEntry(
      getDesktopFilePath(),
      '[Desktop Entry]\nType=Application\nExec="/apps/WhisprLocal.AppImage"\n'
    );

    assert.equal(syncAutostartEntry(), true);
    assert.match(fs.readFileSync(getDesktopFilePath(), "utf8"), /^Exec=.* --hidden$/m);
  })
);

test(
  "desktop file omits the Icon line rather than writing a broken reference",
  withTmpXdgDirs(async () => {
    const { buildDesktopFileContents } = await load();

    const contents = buildDesktopFileContents("/a/b/WhisprLocal.AppImage", null);
    assert.doesNotMatch(contents, /^Icon=/m);
  })
);

// The desktop-entry string rule unescapes the value before the quoting rule
// splits it into arguments, so a literal backslash has to survive both passes.
test(
  "exec paths containing reserved characters are escaped, not written raw",
  withTmpXdgDirs(async () => {
    const { buildDesktopFileContents } = await load();

    const contents = buildDesktopFileContents('/home/o"neill/$HOME/`app`\\v/WhisprLocal', null);
    assert.match(
      contents,
      /^Exec="\/home\/o\\"neill\/\\\$HOME\/\\`app\\`\\\\\\\\v\/WhisprLocal" --hidden$/m
    );
  })
);

test(
  "an icon the package already installed is referenced, not copied into the user theme",
  withTmpXdgDirs(async (root) => {
    const { setAutostartEnabled, getDesktopFilePath } = await load();

    writeEntry(path.join(root, "system-data", ICON_THEME_SUBPATH), "pretend png");

    setAutostartEnabled(true);
    assert.match(fs.readFileSync(getDesktopFilePath(), "utf8"), /^Icon=whisprlocal$/m);
    assert.ok(!fs.existsSync(path.join(root, "data", ICON_THEME_SUBPATH)));
  })
);

test(
  "an unwritable icon directory still leaves launch at login enabled",
  withTmpXdgDirs(async (root) => {
    const { setAutostartEnabled, isAutostartEnabled, getDesktopFilePath } = await load();

    // A file where the icon tree has to go makes every mkdir below it fail with
    // ENOTDIR, standing in for a read-only or quota-exhausted home directory.
    fs.writeFileSync(path.join(root, "data"), "not a directory");

    assert.doesNotThrow(() => setAutostartEnabled(true));
    assert.equal(isAutostartEnabled(), true);
    assert.doesNotMatch(fs.readFileSync(getDesktopFilePath(), "utf8"), /^Icon=/m);
  })
);

test(
  "setAutostartEnabled(true) writes a desktop file, isAutostartEnabled reflects it, false removes it",
  withTmpXdgDirs(async () => {
    const { setAutostartEnabled, isAutostartEnabled, getDesktopFilePath } = await load();

    assert.equal(isAutostartEnabled(), false);

    setAutostartEnabled(true);
    assert.equal(isAutostartEnabled(), true);
    assert.ok(fs.existsSync(getDesktopFilePath()));

    setAutostartEnabled(false);
    assert.equal(isAutostartEnabled(), false);
    assert.ok(!fs.existsSync(getDesktopFilePath()));
  })
);

test(
  "setAutostartEnabled(false) on an already-disabled install is a no-op, not an error",
  withTmpXdgDirs(async () => {
    const { setAutostartEnabled, isAutostartEnabled } = await load();

    assert.doesNotThrow(() => setAutostartEnabled(false));
    assert.equal(isAutostartEnabled(), false);
  })
);

test(
  "an entry GNOME Tweaks disabled in place reads as disabled, not as enabled",
  withTmpXdgDirs(async () => {
    const { isAutostartEnabled, getDesktopFilePath } = await load();

    writeEntry(
      getDesktopFilePath(),
      "[Desktop Entry]\nType=Application\nName=WhisprLocal\nX-GNOME-Autostart-enabled=false\n"
    );
    assert.equal(isAutostartEnabled(), false);
  })
);

test(
  "an entry hidden by an autostart editor reads as disabled",
  withTmpXdgDirs(async () => {
    const { isAutostartEnabled, getDesktopFilePath } = await load();

    writeEntry(
      getDesktopFilePath(),
      "[Desktop Entry]\nType=Application\nName=WhisprLocal\nHidden=TRUE\n"
    );
    assert.equal(isAutostartEnabled(), false);
  })
);

test(
  "keys outside the [Desktop Entry] group do not affect the enabled state",
  withTmpXdgDirs(async () => {
    const { isAutostartEnabled, getDesktopFilePath } = await load();

    writeEntry(
      getDesktopFilePath(),
      "[Desktop Entry]\nType=Application\n\n[Desktop Action Other]\nHidden=true\n"
    );
    assert.equal(isAutostartEnabled(), true);
  })
);

test(
  "setAutostartEnabled(true) re-enables an entry that was disabled in place",
  withTmpXdgDirs(async () => {
    const { setAutostartEnabled, isAutostartEnabled, getDesktopFilePath } = await load();

    writeEntry(getDesktopFilePath(), "[Desktop Entry]\nType=Application\nHidden=true\n");
    assert.equal(isAutostartEnabled(), false);

    setAutostartEnabled(true);
    assert.equal(isAutostartEnabled(), true);
  })
);

test(
  "syncAutostartEntry re-points a stale Exec after the AppImage moves",
  withTmpXdgDirs(async () => {
    const { setAutostartEnabled, syncAutostartEntry, getDesktopFilePath } = await load();

    process.env.APPIMAGE = "/old/path/WhisprLocal.AppImage";
    setAutostartEnabled(true);

    process.env.APPIMAGE = "/new/path/WhisprLocal-1.9.0.AppImage";
    assert.equal(syncAutostartEntry(), true);

    const contents = fs.readFileSync(getDesktopFilePath(), "utf8");
    assert.match(contents, /^Exec="\/new\/path\/WhisprLocal-1\.9\.0\.AppImage" --hidden$/m);
  })
);

test(
  "syncAutostartEntry leaves an up-to-date entry untouched",
  withTmpXdgDirs(async () => {
    const { setAutostartEnabled, syncAutostartEntry, getDesktopFilePath } = await load();

    process.env.APPIMAGE = "/path/WhisprLocal.AppImage";
    setAutostartEnabled(true);
    const before = fs.statSync(getDesktopFilePath()).mtimeMs;

    assert.equal(syncAutostartEntry(), false);
    assert.equal(fs.statSync(getDesktopFilePath()).mtimeMs, before);
  })
);

test(
  "syncAutostartEntry never resurrects an entry the user disabled in place",
  withTmpXdgDirs(async () => {
    const { syncAutostartEntry, isAutostartEnabled, getDesktopFilePath } = await load();

    process.env.APPIMAGE = "/new/path/WhisprLocal.AppImage";
    writeEntry(
      getDesktopFilePath(),
      '[Desktop Entry]\nType=Application\nExec="/old/path/WhisprLocal.AppImage"\nX-GNOME-Autostart-enabled=false\n'
    );

    assert.equal(syncAutostartEntry(), false);
    assert.equal(isAutostartEnabled(), false);
    assert.match(fs.readFileSync(getDesktopFilePath(), "utf8"), /X-GNOME-Autostart-enabled=false/);
  })
);

test(
  "syncAutostartEntry is a no-op with no entry at all",
  withTmpXdgDirs(async () => {
    const { syncAutostartEntry, getDesktopFilePath } = await load();

    assert.equal(syncAutostartEntry(), false);
    assert.ok(!fs.existsSync(getDesktopFilePath()));
  })
);

test(
  "syncAutostartEntry skips development, where execPath is the local Electron binary",
  withTmpXdgDirs(async () => {
    const { setAutostartEnabled, syncAutostartEntry, getDesktopFilePath } = await load();

    process.env.APPIMAGE = "/installed/WhisprLocal.AppImage";
    setAutostartEnabled(true);

    process.env.NODE_ENV = "development";
    delete process.env.APPIMAGE;
    assert.equal(syncAutostartEntry(), false);

    const contents = fs.readFileSync(getDesktopFilePath(), "utf8");
    assert.match(contents, /^Exec="\/installed\/WhisprLocal\.AppImage" --hidden$/m);
  })
);

function createManagedVersion(baseDir, version) {
  const versionDir = path.join(baseDir, "versions", version);
  fs.mkdirSync(versionDir, { recursive: true });
  const wrapper = path.join(versionDir, "whisprlocal");
  const binary = path.join(versionDir, "whisprlocal-app");
  fs.writeFileSync(wrapper, "#!/bin/bash\n", { mode: 0o755 });
  fs.writeFileSync(binary, "binary", { mode: 0o755 });
  return { versionDir, wrapper, binary };
}

function pointManagedCurrent(baseDir, targetDir) {
  const currentLink = path.join(baseDir, "current");
  fs.rmSync(currentLink, { force: true, recursive: true });
  fs.symlinkSync(targetDir, currentLink);
}

function createManagedInstall(baseDir, versions = ["0.5.1"]) {
  fs.mkdirSync(baseDir, { recursive: true });
  fs.writeFileSync(path.join(baseDir, "install.json"), '{"format":"unpacked"}\n');
  const created = Object.fromEntries(
    versions.map((version) => [version, createManagedVersion(baseDir, version)])
  );
  pointManagedCurrent(baseDir, created[versions[0]].versionDir);
  return {
    baseDir,
    currentWrapper: path.join(baseDir, "current", "whisprlocal"),
    versions: created,
  };
}

test(
  "managed unpacked installs resolve to stable current/whisprlocal across upgrade and rollback",
  withTmpXdgDirs(async (root) => {
    const { resolveExecutablePath, setAutostartEnabled, syncAutostartEntry, getDesktopFilePath } =
      await load();

    const managed = createManagedInstall(path.join(root, "opt", "WhisprLocal"), ["0.5.1", "0.5.2"]);

    withExecPath(managed.versions["0.5.1"].binary, () => {
      assert.equal(resolveExecutablePath(), managed.currentWrapper);
      setAutostartEnabled(true);
    });

    const expectedExec = `Exec="${managed.currentWrapper}" --hidden`;
    assert.ok(fs.readFileSync(getDesktopFilePath(), "utf8").includes(expectedExec));

    // Upgrade: current switches to 0.5.2 and the new binary starts; Exec stays stable.
    pointManagedCurrent(managed.baseDir, managed.versions["0.5.2"].versionDir);
    withExecPath(managed.versions["0.5.2"].binary, () => {
      assert.equal(resolveExecutablePath(), managed.currentWrapper);
      assert.equal(syncAutostartEntry(), false);
    });
    assert.ok(fs.readFileSync(getDesktopFilePath(), "utf8").includes(expectedExec));

    // Rollback: current switches back to 0.5.1; Exec still points at current/whisprlocal.
    pointManagedCurrent(managed.baseDir, managed.versions["0.5.1"].versionDir);
    withExecPath(managed.versions["0.5.1"].binary, () => {
      assert.equal(resolveExecutablePath(), managed.currentWrapper);
      assert.equal(syncAutostartEntry(), false);
    });

    // An older version-pinned autostart entry is migrated once to current/whisprlocal.
    writeEntry(
      getDesktopFilePath(),
      `[Desktop Entry]\nType=Application\nExec="${managed.versions["0.5.1"].wrapper}" --hidden\n`
    );
    withExecPath(managed.versions["0.5.2"].binary, () => {
      assert.equal(syncAutostartEntry(), true);
    });
    assert.ok(fs.readFileSync(getDesktopFilePath(), "utf8").includes(expectedExec));
  })
);

test(
  "managed unpacked installs ignore inherited APPIMAGE with or without APPDIR",
  withTmpXdgDirs(async (root) => {
    const { resolveExecutablePath } = await load();
    const managed = createManagedInstall(path.join(root, "managed"), ["0.5.1"]);

    process.env.APPIMAGE = "/home/user/Apps/Cursor.AppImage";
    process.env.APPDIR = "/tmp/.mount_Cursor1234";
    withExecPath(managed.versions["0.5.1"].binary, () => {
      assert.equal(resolveExecutablePath(), managed.currentWrapper);
    });

    delete process.env.APPDIR;
    withExecPath(managed.versions["0.5.1"].binary, () => {
      assert.equal(resolveExecutablePath(), managed.currentWrapper);
    });
  })
);

test(
  "packaged Debian installs are excluded from managed autostart and ignore inherited APPIMAGE",
  withTmpXdgDirs(async (root) => {
    const { resolveExecutablePath } = await load();

    // Even if a packaged binary sits inside a managed-looking tree, package-type excludes it.
    const fakeManaged = createManagedInstall(path.join(root, "deb-in-tree"), ["0.5.1"]);
    const resourcesDir = path.join(fakeManaged.versions["0.5.1"].versionDir, "resources");
    fs.mkdirSync(resourcesDir, { recursive: true });
    fs.writeFileSync(path.join(resourcesDir, "package-type"), "deb\n");

    process.env.APPIMAGE = "/home/user/Apps/Parent.AppImage";
    process.env.APPDIR = "/tmp/.mount_Parent1234";
    withExecPath(fakeManaged.versions["0.5.1"].binary, () => {
      assert.equal(resolveExecutablePath(), fakeManaged.versions["0.5.1"].wrapper);
    });

    delete process.env.APPDIR;
    withExecPath(fakeManaged.versions["0.5.1"].binary, () => {
      assert.equal(resolveExecutablePath(), fakeManaged.versions["0.5.1"].wrapper);
    });
  })
);

test(
  "dpkg-listed Debian installs ignore inherited APPIMAGE even without package-type",
  withTmpXdgDirs(async (root) => {
    const { resolveExecutablePath } = await load();

    const debDir = path.join(root, "opt", "WhisprLocal");
    fs.mkdirSync(debDir, { recursive: true });
    const wrapper = path.join(debDir, "whisprlocal");
    const binary = path.join(debDir, "whisprlocal-app");
    fs.writeFileSync(wrapper, "#!/bin/bash\n", { mode: 0o755 });
    fs.writeFileSync(binary, "binary", { mode: 0o755 });

    const originalReadFileSync = fs.readFileSync;
    fs.readFileSync = (filePath, ...rest) => {
      if (filePath === "/var/lib/dpkg/info/whisprlocal.list") {
        return `${debDir}\n${binary}\n`;
      }
      return originalReadFileSync.call(fs, filePath, ...rest);
    };
    try {
      process.env.APPIMAGE = "/home/user/Apps/Parent.AppImage";
      withExecPath(binary, () => {
        assert.equal(resolveExecutablePath(), wrapper);
      });
    } finally {
      fs.readFileSync = originalReadFileSync;
    }
  })
);

test(
  "portable installs are excluded from managed autostart and ignore inherited APPIMAGE from another APPDIR",
  withTmpXdgDirs(async (root) => {
    const { resolveExecutablePath } = await load();

    // Plain extracted archive with inherited APPIMAGE + mismatched APPDIR.
    const portableDir = path.join(root, "portable");
    fs.mkdirSync(portableDir, { recursive: true });
    const portableWrapper = path.join(portableDir, "whisprlocal");
    const portableBinary = path.join(portableDir, "whisprlocal-app");
    fs.writeFileSync(portableWrapper, "#!/bin/bash\n", { mode: 0o755 });
    fs.writeFileSync(portableBinary, "binary", { mode: 0o755 });

    process.env.APPIMAGE = "/home/user/Apps/Parent.AppImage";
    process.env.APPDIR = "/tmp/.mount_Parent1234";
    withExecPath(portableBinary, () => {
      assert.equal(resolveExecutablePath(), portableWrapper);
    });

    // Inherited APPIMAGE without APPDIR is also ignored for an on-disk portable install.
    delete process.env.APPDIR;
    withExecPath(portableBinary, () => {
      assert.equal(resolveExecutablePath(), portableWrapper);
    });

    delete process.env.APPIMAGE;

    // Portable copy under versions/ without a valid marker or valid current symlink.
    const fakeBase = path.join(root, "not-managed");
    const v = createManagedVersion(fakeBase, "0.5.1");
    withExecPath(v.binary, () => {
      assert.equal(resolveExecutablePath(), v.wrapper);
    });

    fs.writeFileSync(path.join(fakeBase, "install.json"), '{"format":"unknown"}\n');
    pointManagedCurrent(fakeBase, v.versionDir);
    withExecPath(v.binary, () => {
      assert.equal(resolveExecutablePath(), v.wrapper);
    });

    // Valid marker, but current points outside versions/.
    const outsideDir = path.join(root, "outside");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, "whisprlocal"), "#!/bin/bash\n");
    fs.writeFileSync(path.join(fakeBase, "install.json"), '{"format":"unpacked"}\n');
    pointManagedCurrent(fakeBase, outsideDir);
    withExecPath(v.binary, () => {
      assert.equal(resolveExecutablePath(), v.wrapper);
    });
  })
);

test(
  "real AppImage uses APPIMAGE even when a wrapper exists inside APPDIR and a managed install coexists",
  withTmpXdgDirs(async (root) => {
    const { resolveExecutablePath } = await load();

    createManagedInstall(path.join(root, "managed"), ["0.5.1"]);

    const mountDir = path.join(root, ".mount_WhisprLocal123");
    fs.mkdirSync(mountDir, { recursive: true });
    fs.writeFileSync(path.join(mountDir, "whisprlocal"), "#!/bin/bash\n", { mode: 0o755 });
    const mountedBinary = path.join(mountDir, "whisprlocal-app");
    fs.writeFileSync(mountedBinary, "binary", { mode: 0o755 });

    process.env.APPIMAGE = "/home/user/Applications/WhisprLocal-0.5.1-linux-x64.AppImage";
    process.env.APPDIR = mountDir;
    withExecPath(mountedBinary, () => {
      assert.equal(resolveExecutablePath(), process.env.APPIMAGE);
    });
  })
);

test(
  "managed autostart preserves desktop-entry argument quoting for paths with spaces and reserved characters",
  withTmpXdgDirs(async (root) => {
    const {
      resolveExecutablePath,
      quoteExecPath,
      setAutostartEnabled,
      syncAutostartEntry,
      getDesktopFilePath,
    } = await load();

    const specialBase = path.join(
      root,
      "My Apps 100%",
      'o"neill',
      "$HOME",
      "`app`\\v",
      "WhisprLocal"
    );
    const managed = createManagedInstall(specialBase, ["0.5.1", "0.5.2"]);

    withExecPath(managed.versions["0.5.1"].binary, () => {
      assert.equal(resolveExecutablePath(), managed.currentWrapper);
      setAutostartEnabled(true);
    });

    const contents = fs.readFileSync(getDesktopFilePath(), "utf8");
    const expectedExecLine = `Exec=${quoteExecPath(managed.currentWrapper.replace(/%/g, "%%"))} --hidden`;
    assert.ok(contents.split("\n").includes(expectedExecLine));
    assert.match(
      contents,
      /^Exec=".*My Apps 100%%\/o\\"neill\/\\\$HOME\/\\`app\\`\\\\\\\\v\/WhisprLocal\/current\/whisprlocal" --hidden$/m
    );

    // After upgrade, syncAutostartEntry compares against the same quoted Exec and leaves it intact.
    pointManagedCurrent(managed.baseDir, managed.versions["0.5.2"].versionDir);
    withExecPath(managed.versions["0.5.2"].binary, () => {
      assert.equal(syncAutostartEntry(), false);
    });
    assert.ok(fs.readFileSync(getDesktopFilePath(), "utf8").split("\n").includes(expectedExecLine));
  })
);
