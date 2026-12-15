const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..", "..");
const BUILDER_CONFIG_PATH = path.join(ROOT, "electron-builder.json");
const AFTER_INSTALL_PATH = path.join(ROOT, "resources", "linux", "after-install.sh");
const AFTER_REMOVE_PATH = path.join(ROOT, "resources", "linux", "after-remove.sh");
const APPARMOR_TEMPLATE_PATH = path.join(ROOT, "resources", "linux", "apparmor-profile.tpl");
const INSTALL_SH_PATH = path.join(ROOT, "scripts", "whisprlocal", "install.sh");
const TEXT_MONITOR_PY_PATH = path.join(ROOT, "resources", "linux-text-monitor.py");

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeExecutable(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
}

function makeShimBinDir(tempDir, logFile, overrides = {}) {
  const shimDir = path.join(tempDir, "shims");
  fs.mkdirSync(shimDir, { recursive: true });

  const defaultRecorder = (name) => `#!/bin/bash
printf '%s' "${name}" >> "${logFile}"
for arg in "$@"; do
  printf ' %s' "$arg" >> "${logFile}"
done
printf '\\n' >> "${logFile}"
exit 0
`;

  const commands = [
    "update-alternatives",
    "update-desktop-database",
    "update-mime-database",
    "gtk-update-icon-cache",
    "kbuildsycoca6",
    "apparmor_status",
    "apparmor_parser",
    "udevadm",
    "usermod",
    "su",
    "chown",
    "chmod",
    "dpkg",
    "getent",
  ];

  for (const name of commands) {
    const body = overrides[name] ?? defaultRecorder(name);
    writeExecutable(path.join(shimDir, name), body);
  }
  return shimDir;
}

function createFakeArchive(baseDir, version, { executableWrapper = true } = {}) {
  const archiveDir = path.join(baseDir, `archive-${version}`);
  fs.mkdirSync(path.join(archiveDir, "resources", "app.asar"), { recursive: true });
  fs.mkdirSync(path.join(archiveDir, "resources", "src", "assets"), { recursive: true });
  fs.writeFileSync(
    path.join(archiveDir, "resources", "app.asar", "package.json"),
    JSON.stringify({ name: "whisprlocal", version }) + "\n"
  );
  fs.writeFileSync(path.join(archiveDir, "resources", "src", "assets", "icon.png"), "PNGDATA");
  fs.copyFileSync(INSTALL_SH_PATH, path.join(archiveDir, "resources", "install.sh"));
  fs.chmodSync(path.join(archiveDir, "resources", "install.sh"), 0o755);

  writeExecutable(
    path.join(archiveDir, "whisprlocal-app"),
    `#!/bin/bash
exec "${process.execPath}" "$@"
`
  );

  const wrapperPath = path.join(archiveDir, "whisprlocal");
  fs.writeFileSync(wrapperPath, `#!/bin/bash\nprintf 'whisprlocal-%s\\n' "${version}"\n`, {
    mode: executableWrapper ? 0o755 : 0o644,
  });

  return archiveDir;
}

test("electron-builder.json preserves default Debian runtime depends, AppArmor profile and linux-text-monitor resources", () => {
  const config = JSON.parse(fs.readFileSync(BUILDER_CONFIG_PATH, "utf8"));
  const FpmTarget = require("app-builder-lib/out/targets/FpmTarget").default;
  const defaultDebDepends = FpmTarget.prototype.getDefaultDepends("deb");

  assert.ok(Array.isArray(config.deb?.depends), "deb.depends must be an array");
  for (const dep of defaultDebDepends) {
    assert.ok(
      config.deb.depends.includes(dep),
      `deb.depends is missing default Electron runtime dependency: ${dep}`
    );
  }
  for (const extraDep of ["libasound2", "libgbm1", "libpipewire-0.3-0"]) {
    assert.ok(
      config.deb.depends.includes(extraDep),
      `deb.depends is missing Linux dependency: ${extraDep}`
    );
  }
  assert.equal(
    config.deb.depends.includes("ydotool"),
    false,
    "ydotool must be in deb Recommends rather than hard Depends for Debian 13 compatibility"
  );
  const fpm = Array.isArray(config.deb?.fpm) ? config.deb.fpm : [];
  const recommended = [];
  for (let i = 0; i < fpm.length - 1; i += 1) {
    if (fpm[i] === "--deb-recommends") recommended.push(fpm[i + 1]);
  }
  assert.ok(recommended.includes("ydotool"), "deb.fpm must recommend ydotool");
  assert.ok(recommended.includes("ydotoold"), "deb.fpm must recommend ydotoold");

  assert.equal(config.deb.appArmorProfile, "resources/linux/apparmor-profile.tpl");
  const template = fs.readFileSync(APPARMOR_TEMPLATE_PATH, "utf8");
  assert.match(template, /abi <abi\/4\.0>/);
  assert.match(template, /userns,/);
  assert.match(template, /\{?\$\{executable\},\$\{executable\}-app\}?/);

  const binResource = config.extraResources.find((entry) => entry.from === "resources/bin/");
  assert.ok(binResource && binResource.filter.includes("linux-text-monitor"));
  const pyResource = config.extraResources.find(
    (entry) => entry.from === "resources/linux-text-monitor.py"
  );
  assert.deepEqual(pyResource, {
    from: "resources/linux-text-monitor.py",
    to: "linux-text-monitor.py",
  });
});

test("AppArmor profile template compiles cleanly on AppArmor 4 hosts", (t) => {
  if (!fs.existsSync("/etc/apparmor.d/abi/4.0")) {
    t.skip("AppArmor 4 policy ABI is not installed on this host");
    return;
  }
  const parser = ["/sbin/apparmor_parser", "/usr/sbin/apparmor_parser", "apparmor_parser"].find(
    (candidate) => {
      const probe = spawnSync(candidate, ["--version"], { stdio: "ignore" });
      return probe.status === 0;
    }
  );
  if (!parser) {
    t.skip("apparmor_parser not installed on this host");
    return;
  }

  const rendered = fs
    .readFileSync(APPARMOR_TEMPLATE_PATH, "utf8")
    .replace(/\$\{executable\}/g, "whisprlocal")
    .replace(/\$\{sanitizedProductName\}/g, "WhisprLocal");
  const result = spawnSync(parser, ["--skip-kernel-load", "--debug"], {
    input: rendered,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
});

test("Debian maintainer scripts pass bash -n and contain no FpmTarget template macro hazards", () => {
  for (const scriptPath of [AFTER_INSTALL_PATH, AFTER_REMOVE_PATH, INSTALL_SH_PATH]) {
    execFileSync("bash", ["-n", scriptPath]);
  }
  // FpmTarget.writeConfigFile expands ${lettersOnly} and <%=lettersOnly%> and throws on unknown macros.
  for (const scriptPath of [AFTER_INSTALL_PATH, AFTER_REMOVE_PATH]) {
    const content = fs.readFileSync(scriptPath, "utf8");
    assert.equal(/\$\{[a-zA-Z]+\}/.test(content), false, `Found macro pattern in ${scriptPath}`);
    assert.equal(/<%=[a-zA-Z]+%>/.test(content), false, `Found ERB macro pattern in ${scriptPath}`);
  }
});

test("after-remove.sh preserves shared model cache and user profile on remove and purge, removes package command, and skips upgrade", (t) => {
  const temp = makeTempDir(t, "wl-deb-remove-");
  const fakeHome = path.join(temp, "home");
  const sharedModel = path.join(fakeHome, ".cache", "openwhispr", "models", "user-model.gguf");
  const sharedWhisper = path.join(
    fakeHome,
    ".cache",
    "openwhispr",
    "whisper-models",
    "ggml-base.bin"
  );
  const userProfile = path.join(fakeHome, ".config", "whisprlocal", "settings.json");
  fs.mkdirSync(path.dirname(sharedModel), { recursive: true });
  fs.mkdirSync(path.dirname(sharedWhisper), { recursive: true });
  fs.mkdirSync(path.dirname(userProfile), { recursive: true });
  fs.writeFileSync(sharedModel, "gguf-weights");
  fs.writeFileSync(sharedWhisper, "whisper-weights");
  fs.writeFileSync(userProfile, '{"keep":true}');

  const logFile = path.join(temp, "calls.log");
  const shimDir = makeShimBinDir(temp, logFile, {
    getent: `#!/bin/bash\nprintf 'testuser:x:1000:1000::%s:/bin/bash\\n' "${fakeHome}"\n`,
  });
  const env = {
    ...process.env,
    PATH: `${shimDir}:${process.env.PATH || "/usr/bin:/bin"}`,
    SUDO_USER: "testuser",
    HOME: fakeHome,
  };

  for (const action of ["remove", "purge"]) {
    fs.writeFileSync(logFile, "");
    const res = spawnSync("bash", [AFTER_REMOVE_PATH, action], { env, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(fs.existsSync(sharedModel), true, `shared GGUF model must survive ${action}`);
    assert.equal(fs.existsSync(sharedWhisper), true, `shared Whisper model must survive ${action}`);
    assert.equal(fs.existsSync(userProfile), true, `user profile must survive ${action}`);

    const log = fs.readFileSync(logFile, "utf8");
    assert.match(log, /update-alternatives --remove whisprlocal \/opt\/WhisprLocal\/whisprlocal/);
    assert.match(log, /update-mime-database \/usr\/share\/mime/);
    assert.match(log, /update-desktop-database \/usr\/share\/applications/);
  }

  // On upgrade, postrm must be a no-op and leave /usr/bin/whisprlocal untouched.
  fs.writeFileSync(logFile, "");
  const upgradeRes = spawnSync("bash", [AFTER_REMOVE_PATH, "upgrade", "0.5.3"], {
    env,
    encoding: "utf8",
  });
  assert.equal(upgradeRes.status, 0, upgradeRes.stderr);
  assert.equal(fs.readFileSync(logFile, "utf8"), "");
  assert.equal(fs.existsSync(sharedModel), true);
});

test("after-install.sh registers /usr/bin/whisprlocal, refreshes desktop caches, validates AppArmor, and skips abort-upgrade", (t) => {
  const temp = makeTempDir(t, "wl-deb-install-");
  const fakeOpt = path.join(temp, "opt", "WhisprLocal");
  const fakeSandbox = path.join(fakeOpt, "chrome-sandbox");
  const fakeAppArmor = path.join(fakeOpt, "resources", "apparmor-profile");
  fs.mkdirSync(path.dirname(fakeAppArmor), { recursive: true });
  fs.writeFileSync(fakeSandbox, "sandbox");
  fs.writeFileSync(fakeAppArmor, "abi <abi/4.0>,\n");

  const logFile = path.join(temp, "calls.log");
  const shimDir = makeShimBinDir(temp, logFile, {
    dpkg: `#!/bin/bash\nprintf '%s\\n%s/whisprlocal\\n' "${fakeSandbox}" "${fakeOpt}"\n`,
  });
  const env = {
    ...process.env,
    PATH: `${shimDir}:${process.env.PATH || "/usr/bin:/bin"}`,
    SUDO_USER: "",
  };

  const res = spawnSync("bash", [AFTER_INSTALL_PATH, "configure"], { env, encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  const log = fs.readFileSync(logFile, "utf8");
  assert.match(
    log,
    new RegExp(
      `update-alternatives --install /usr/bin/whisprlocal whisprlocal ${fakeOpt.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/whisprlocal 100`
    )
  );
  assert.match(log, /update-mime-database \/usr\/share\/mime/);
  assert.match(log, /update-desktop-database \/usr\/share\/applications/);
  if (fs.existsSync("/etc/apparmor.d")) {
    assert.match(log, /apparmor_status --enabled/);
    assert.match(
      log,
      new RegExp(
        `apparmor_parser --skip-kernel-load --debug ${fakeAppArmor.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`
      )
    );
  }

  // Non-configure invocations must be no-ops.
  fs.writeFileSync(logFile, "");
  const abortRes = spawnSync("bash", [AFTER_INSTALL_PATH, "abort-upgrade"], {
    env,
    encoding: "utf8",
  });
  assert.equal(abortRes.status, 0, abortRes.stderr);
  assert.equal(fs.readFileSync(logFile, "utf8"), "");
});

test("install.sh canonicalizes relative WHISPRLOCAL_INSTALL_DIR and produces working absolute links", (t) => {
  const temp = makeTempDir(t, "wl-install-rel-");
  const fakeHome = path.join(temp, "home");
  const workDir = path.join(temp, "cwd");
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  const archive = createFakeArchive(temp, "0.5.2");
  const logFile = path.join(temp, "shim.log");
  const shimDir = makeShimBinDir(temp, logFile);

  const res = spawnSync("bash", [path.join(archive, "resources", "install.sh")], {
    cwd: workDir,
    env: {
      ...process.env,
      HOME: fakeHome,
      XDG_DATA_HOME: path.join(fakeHome, ".local", "share"),
      WHISPRLOCAL_INSTALL_DIR: "./rel-opt",
      PATH: `${shimDir}:${process.env.PATH || "/usr/bin:/bin"}`,
    },
    encoding: "utf8",
  });
  assert.equal(res.status, 0, res.stderr);

  const expectedRoot = fs.realpathSync(path.join(workDir, "rel-opt"));
  const currentLinkTarget = fs.readlinkSync(path.join(expectedRoot, "current"));
  assert.equal(path.isAbsolute(currentLinkTarget), true, "current symlink must be absolute");
  assert.equal(currentLinkTarget, path.join(expectedRoot, "versions", "0.5.2"));

  const binLink = path.join(fakeHome, ".local", "bin", "whisprlocal");
  assert.equal(path.isAbsolute(fs.readlinkSync(binLink)), true);
  assert.equal(
    execFileSync(binLink, [], { cwd: os.tmpdir(), encoding: "utf8" }).trim(),
    "whisprlocal-0.5.2"
  );

  const desktop = fs.readFileSync(
    path.join(fakeHome, ".local", "share", "applications", "whisprlocal.desktop"),
    "utf8"
  );
  assert.ok(desktop.includes(`Exec="${expectedRoot}/current/whisprlocal"`));
});

test("install.sh handles upgrades, stale .current-new, same-version reinstall and preserves rollback on failure", (t) => {
  const temp = makeTempDir(t, "wl-install-rollback-");
  const fakeHome = path.join(temp, "home");
  const installDir = path.join(temp, "opt");
  fs.mkdirSync(fakeHome, { recursive: true });
  const logFile = path.join(temp, "shim.log");
  const shimDir = makeShimBinDir(temp, logFile);
  const baseEnv = {
    ...process.env,
    HOME: fakeHome,
    XDG_DATA_HOME: path.join(fakeHome, ".local", "share"),
    WHISPRLOCAL_INSTALL_DIR: installDir,
    PATH: `${shimDir}:${process.env.PATH || "/usr/bin:/bin"}`,
  };

  const v1 = createFakeArchive(temp, "0.5.1");
  const v2 = createFakeArchive(temp, "0.5.2");
  const broken = createFakeArchive(temp, "0.5.3", { executableWrapper: false });

  assert.equal(
    spawnSync("bash", [path.join(v1, "resources", "install.sh")], { env: baseEnv }).status,
    0
  );
  const v1Installed = fs.realpathSync(path.join(installDir, "current"));
  assert.equal(v1Installed, path.join(fs.realpathSync(installDir), "versions", "0.5.1"));
  assert.equal(fs.existsSync(path.join(installDir, "previous")), false);

  // Leave a stale .current-new artifact behind; upgrade must still succeed.
  fs.writeFileSync(path.join(installDir, ".current-new"), "stale");
  const upRes = spawnSync("bash", [path.join(v2, "resources", "install.sh")], {
    env: baseEnv,
    encoding: "utf8",
  });
  assert.equal(upRes.status, 0, upRes.stderr);
  const v2Installed = fs.realpathSync(path.join(installDir, "current"));
  assert.equal(v2Installed, path.join(fs.realpathSync(installDir), "versions", "0.5.2"));
  assert.equal(fs.realpathSync(path.join(installDir, "previous")), v1Installed);

  // A failed install must not touch current, previous, or leave a blocking versions/0.5.3 dir.
  const failRes = spawnSync("bash", [path.join(broken, "resources", "install.sh")], {
    env: baseEnv,
    encoding: "utf8",
  });
  assert.notEqual(failRes.status, 0);
  assert.equal(fs.realpathSync(path.join(installDir, "current")), v2Installed);
  assert.equal(fs.realpathSync(path.join(installDir, "previous")), v1Installed);
  assert.equal(fs.existsSync(path.join(installDir, "versions", "0.5.3")), false);

  // Reinstalling the same version allocates a sibling directory and preserves v2 as previous.
  const reinstallRes = spawnSync("bash", [path.join(v2, "resources", "install.sh")], {
    env: baseEnv,
    encoding: "utf8",
  });
  assert.equal(reinstallRes.status, 0, reinstallRes.stderr);
  const v2Reinstalled = fs.realpathSync(path.join(installDir, "current"));
  assert.notEqual(v2Reinstalled, v2Installed);
  assert.match(path.basename(v2Reinstalled), /^0\.5\.2-/);
  assert.equal(fs.realpathSync(path.join(installDir, "previous")), v2Installed);
  assert.equal(fs.existsSync(path.join(v2Installed, "whisprlocal")), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(installDir, "install.json"), "utf8")), {
    format: "unpacked",
  });
});

test("install.sh escapes special characters in Exec= and refuses installing inside the source archive", (t) => {
  const temp = makeTempDir(t, "wl-install-quote-");
  const fakeHome = path.join(temp, "home");
  fs.mkdirSync(fakeHome, { recursive: true });
  const archive = createFakeArchive(temp, "0.5.2");
  const logFile = path.join(temp, "shim.log");
  const shimDir = makeShimBinDir(temp, logFile);

  // Refuse installing inside the extracted archive itself.
  const insideRes = spawnSync("bash", [path.join(archive, "resources", "install.sh")], {
    env: {
      ...process.env,
      HOME: fakeHome,
      WHISPRLOCAL_INSTALL_DIR: path.join(archive, "nested-install"),
      PATH: `${shimDir}:${process.env.PATH || "/usr/bin:/bin"}`,
    },
    encoding: "utf8",
  });
  assert.notEqual(insideRes.status, 0);

  // Install into a path containing spaces, backslash, double quote, dollar, backtick and percent.
  const trickyDir = path.join(temp, 'dir with \\ " $ ` % chars');
  const res = spawnSync("bash", [path.join(archive, "resources", "install.sh")], {
    env: {
      ...process.env,
      HOME: fakeHome,
      XDG_DATA_HOME: path.join(fakeHome, ".local", "share"),
      WHISPRLOCAL_INSTALL_DIR: trickyDir,
      PATH: `${shimDir}:${process.env.PATH || "/usr/bin:/bin"}`,
    },
    encoding: "utf8",
  });
  assert.equal(res.status, 0, res.stderr);

  const desktopPath = path.join(fakeHome, ".local", "share", "applications", "whisprlocal.desktop");
  const desktop = fs.readFileSync(desktopPath, "utf8");
  const execLine = desktop.split("\n").find((line) => line.startsWith("Exec="));
  assert.ok(execLine, "Exec= line must exist");
  const expectedExecPath = path.join(fs.realpathSync(trickyDir), "current", "whisprlocal");
  const expectedEscaped =
    '"' +
    expectedExecPath
      .replace(/\\/g, "\\\\\\\\")
      .replace(/"/g, '\\\\"')
      .replace(/\$/g, "\\\\$")
      .replace(/`/g, "\\\\`")
      .replace(/%/g, "%%") +
    '"';
  assert.equal(execLine, `Exec=${expectedEscaped}`);

  // When PyGObject GLib is installed, verify real Desktop Entry unescaping round-trips cleanly.
  const pyCheck = spawnSync(
    "python3",
    [
      "-B",
      "-c",
      `
import sys
from gi.repository import GLib
kf = GLib.KeyFile()
kf.load_from_file(sys.argv[1], GLib.KeyFileFlags.NONE)
val = kf.get_string("Desktop Entry", "Exec")
ok, argv = GLib.shell_parse_argv(val)
assert ok and len(argv) == 1
assert argv[0].replace("%%", "%") == sys.argv[2], (argv[0], sys.argv[2])
`,
      desktopPath,
      expectedExecPath,
    ],
    { encoding: "utf8" }
  );
  if (pyCheck.status !== 0 && !/ModuleNotFoundError: No module named 'gi'/.test(pyCheck.stderr)) {
    assert.fail(`GLib KeyFile round-trip failed: ${pyCheck.stderr}`);
  }
});

test("resources/linux-text-monitor.py filters AT-SPI text-changed events to the focused accessible", () => {
  const result = spawnSync(
    "python3",
    [
      "-B",
      "-c",
      `
import importlib.util, sys
spec = importlib.util.spec_from_file_location("linux_text_monitor", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

class FakeApp:
    def __init__(self, bus_name):
        self.bus_name = bus_name

class FakeAccessible:
    def __init__(self, bus_name=None, path=None, pid=0):
        self.app = FakeApp(bus_name) if bus_name is not None else None
        self.path = path
        self._pid = pid
    def get_process_id(self):
        return self._pid

focused = FakeAccessible(":1.42", "/org/a11y/atspi/accessible/10", 100)
same_wrapper = FakeAccessible(":1.42", "/org/a11y/atspi/accessible/10", 100)
other_widget = FakeAccessible(":1.42", "/org/a11y/atspi/accessible/11", 100)
other_app = FakeAccessible(":1.99", "/org/a11y/atspi/accessible/10", 200)
pid_only_a = FakeAccessible(None, "/org/a11y/atspi/accessible/5", 555)
pid_only_b = FakeAccessible(None, "/org/a11y/atspi/accessible/5", 555)
pid_other = FakeAccessible(None, "/org/a11y/atspi/accessible/5", 556)
anonymous_a = FakeAccessible(None, "/org/a11y/atspi/accessible/5", 0)
anonymous_b = FakeAccessible(None, "/org/a11y/atspi/accessible/5", 0)

assert mod._is_same_accessible(focused, focused) is True
assert mod._is_same_accessible(same_wrapper, focused) is True
assert mod._is_same_accessible(other_widget, focused) is False
assert mod._is_same_accessible(other_app, focused) is False
assert mod._is_same_accessible(pid_only_a, pid_only_b) is True
assert mod._is_same_accessible(pid_only_a, pid_other) is False
assert mod._is_same_accessible(anonymous_a, anonymous_b) is False
assert mod._is_same_accessible(None, focused) is False
`,
      TEXT_MONITOR_PY_PATH,
    ],
    { encoding: "utf8" }
  );
  assert.equal(result.status, 0, result.stderr);
});
