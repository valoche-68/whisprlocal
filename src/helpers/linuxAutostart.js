const fs = require("fs");
const path = require("path");
const os = require("os");
const { HIDDEN_LAUNCH_FLAG } = require("./autoStartPolicy");
const { getRunningAppImagePath } = require("./linuxAppImage");

const DESKTOP_ENTRY_GROUP = "[Desktop Entry]";

// electron-builder names the packaged desktop entry and icon after the Linux
// executable, which main.js also passes to app.setDesktopName(). Reusing it here
// keeps our entry and the packaged one referring to the same icon.
const LINUX_APP_NAME = "whisprlocal";
const WRAPPED_BINARY_SUFFIX = "-app";
const MANAGED_INSTALL_MARKER = "install.json";
const MANAGED_VERSIONS_DIR = "versions";
const MANAGED_CURRENT_DIR = "current";
const PACKAGED_TYPE_MARKER = path.join("resources", "package-type");
const DEBIAN_PACKAGE_LIST = "/var/lib/dpkg/info/whisprlocal.list";
const ICON_THEME_SUBPATH = path.join(
  "icons",
  "hicolor",
  "256x256",
  "apps",
  `${LINUX_APP_NAME}.png`
);

function getAutostartDir() {
  const xdgConfigHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(xdgConfigHome, "autostart");
}

function getDesktopFilePath() {
  return path.join(getAutostartDir(), `${LINUX_APP_NAME}.desktop`);
}

// Icon= is resolved against the theme search path, so deb/rpm installs already
// have one and only unpackaged layouts (AppImage, tar.gz) need a copy. The user
// directory comes first because that is the only one we may write to.
function getIconThemePaths() {
  const xdgDataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  const systemDataDirs = (process.env.XDG_DATA_DIRS || "/usr/local/share:/usr/share")
    .split(":")
    .filter(Boolean);
  return [xdgDataHome, ...systemDataDirs].map((dir) => path.join(dir, ICON_THEME_SUBPATH));
}

function isDevelopment() {
  return process.env.NODE_ENV === "development";
}

function realpathOrResolve(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function resolveCanonicalExecPath(execPath) {
  try {
    return fs.realpathSync(execPath);
  } catch {
    try {
      return path.join(fs.realpathSync(path.dirname(execPath)), path.basename(execPath));
    } catch {
      return path.resolve(execPath);
    }
  }
}

function isDebianExecutable(executable) {
  if (!executable) return false;
  try {
    const name = path.basename(executable);
    const directory = path.dirname(executable);
    return fs
      .readFileSync(DEBIAN_PACKAGE_LIST, "utf8")
      .split("\n")
      .some((entry) => {
        if (entry === executable) return true;
        if (!path.isAbsolute(entry) || path.basename(entry) !== name) return false;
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

function isPackagedExecutable(canonicalExecPath) {
  if (!canonicalExecPath) return false;
  const execDir = path.dirname(canonicalExecPath);
  if (fs.existsSync(path.join(execDir, PACKAGED_TYPE_MARKER))) return true;
  if (
    process.resourcesPath &&
    realpathOrResolve(path.dirname(process.resourcesPath)) === execDir &&
    fs.existsSync(path.join(process.resourcesPath, "package-type"))
  ) {
    return true;
  }
  return isDebianExecutable(canonicalExecPath);
}

function resolveManagedExecutablePath(canonicalExecPath) {
  if (!canonicalExecPath) return null;
  const binaryName = path.basename(canonicalExecPath);
  if (binaryName !== LINUX_APP_NAME && binaryName !== `${LINUX_APP_NAME}${WRAPPED_BINARY_SUFFIX}`) {
    return null;
  }

  const versionDir = path.dirname(canonicalExecPath);
  const versionsDir = path.dirname(versionDir);
  if (path.basename(versionsDir) !== MANAGED_VERSIONS_DIR) return null;

  const base = path.dirname(versionsDir);
  try {
    const marker = JSON.parse(fs.readFileSync(path.join(base, MANAGED_INSTALL_MARKER), "utf8"));
    if (marker?.format !== "unpacked") return null;
  } catch {
    return null;
  }

  const currentLink = path.join(base, MANAGED_CURRENT_DIR);
  const currentWrapper = path.join(currentLink, LINUX_APP_NAME);
  try {
    const currentRealDir = fs.realpathSync(currentLink);
    if (path.dirname(currentRealDir) !== realpathOrResolve(versionsDir)) return null;
    if (!fs.statSync(currentWrapper).isFile()) return null;
    fs.accessSync(currentWrapper, fs.constants.X_OK);
  } catch {
    return null;
  }

  return currentWrapper;
}

// What the entry should launch, which is never plain process.execPath:
//   - On AppImage, execPath is the ephemeral FUSE mount, gone by the next boot.
//     Ignore an inherited APPIMAGE when APPDIR points elsewhere or when the
//     running binary belongs to a packaged or managed installation.
//   - On managed unpacked installs (scripts/whisprlocal/install.sh), point at
//     the stable <base>/current/whisprlocal symlink so upgrades and rollbacks
//     do not leave the autostart entry pinned to an old version directory.
//   - Elsewhere, scripts/afterPack.js renames the binary to <name>-app and leaves
//     a wrapper script under the original name, so execPath is the inner binary.
//     Launching it directly skips XWayland forcing, the --no-sandbox fallback and
//     the user's flags file (see scripts/lib/linux-launcher.js).
function resolveExecutablePath() {
  const canonicalExecPath = resolveCanonicalExecPath(process.execPath);
  const packaged = isPackagedExecutable(canonicalExecPath);
  const managedPath = packaged ? null : resolveManagedExecutablePath(canonicalExecPath);

  if (managedPath) return managedPath;
  const appImage = packaged ? null : getRunningAppImagePath();
  if (appImage) return appImage;

  if (process.execPath.endsWith(WRAPPED_BINARY_SUFFIX)) {
    const wrapperPath = process.execPath.slice(0, -WRAPPED_BINARY_SUFFIX.length);
    if (fs.existsSync(wrapperPath)) return wrapperPath;
  }
  return process.execPath;
}

function findBundledIconSource() {
  const candidates =
    isDevelopment() || !process.resourcesPath
      ? [path.join(__dirname, "..", "assets", "icon.png")]
      : [
          path.join(process.resourcesPath, "src", "assets", "icon.png"),
          path.join(process.resourcesPath, "assets", "icon.png"),
          path.join(process.resourcesPath, "app.asar.unpacked", "src", "assets", "icon.png"),
        ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

// The icon is decoration; an unwritable data directory must not stop the entry
// itself from being written, which is the only thing the toggle promises.
function ensureIconInstalled() {
  try {
    const [userIconPath, ...systemIconPaths] = getIconThemePaths();
    if (fs.existsSync(userIconPath)) return true;
    if (systemIconPaths.some((iconPath) => fs.existsSync(iconPath))) return true;

    const iconSource = findBundledIconSource();
    if (!iconSource) return false;

    fs.mkdirSync(path.dirname(userIconPath), { recursive: true });
    fs.copyFileSync(iconSource, userIconPath);
    return true;
  } catch {
    return false;
  }
}

// Exec goes through two unescaping passes: the desktop-entry string rule runs
// first, then the argument-quoting rule. Reserved characters need a single
// backslash for the quoting rule, but a literal backslash needs four, since the
// string rule collapses each pair into one before quoting is applied.
function quoteExecPath(execPath) {
  const escaped = execPath.replace(/\\/g, "\\\\\\\\").replace(/(["`$])/g, "\\$1");
  return `"${escaped}"`;
}

// A session launch goes straight to the tray, so the entry carries the same flag
// the Windows login item passes. syncAutostartEntry() compares against this, not
// against the bare path, or every launch would look stale and rewrite the file.
function buildExecValue(execPath) {
  return `${quoteExecPath(execPath.replace(/%/g, "%%"))} ${HIDDEN_LAUNCH_FLAG}`;
}

function buildDesktopFileContents(execPath, iconName) {
  return [
    DESKTOP_ENTRY_GROUP,
    "Type=Application",
    "Name=WhisprLocal",
    "Comment=Voice dictation and AI agent",
    `Exec=${buildExecValue(execPath)}`,
    iconName ? `Icon=${iconName}` : null,
    "Terminal=false",
    "Categories=Utility;",
    "X-GNOME-Autostart-enabled=true",
    "",
  ]
    .filter((line) => line !== null)
    .join("\n");
}

function parseDesktopEntry(contents) {
  const values = {};
  let inEntryGroup = false;

  for (const rawLine of contents.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      inEntryGroup = line === DESKTOP_ENTRY_GROUP;
      continue;
    }
    if (!inEntryGroup) continue;

    const separator = line.indexOf("=");
    if (separator === -1) continue;
    values[line.slice(0, separator).trim()] = line.slice(separator + 1).trim();
  }

  return values;
}

// A missing file and an unreadable one both mean "not autostarting", which is
// what the caller acts on; a failed write surfaces the real error instead.
function readDesktopEntry() {
  try {
    return parseDesktopEntry(fs.readFileSync(getDesktopFilePath(), "utf8"));
  } catch {
    return null;
  }
}

function readBoolean(value) {
  if (typeof value !== "string") return null;
  const normalized = value.toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  return null;
}

// GNOME Tweaks and KDE's autostart editor disable an entry by rewriting these
// keys in place rather than deleting the file, so existence alone is not enough.
function isEntryEnabled(entry) {
  if (!entry) return false;
  if (readBoolean(entry.Hidden) === true) return false;
  return readBoolean(entry["X-GNOME-Autostart-enabled"]) !== false;
}

function isAutostartEnabled() {
  return isEntryEnabled(readDesktopEntry());
}

function writeAutostartEntry() {
  fs.mkdirSync(getAutostartDir(), { recursive: true });
  const iconName = ensureIconInstalled() ? LINUX_APP_NAME : null;
  fs.writeFileSync(
    getDesktopFilePath(),
    buildDesktopFileContents(resolveExecutablePath(), iconName),
    { mode: 0o644 }
  );
}

function setAutostartEnabled(enabled) {
  if (!enabled) {
    fs.rmSync(getDesktopFilePath(), { force: true });
    return;
  }
  writeAutostartEntry();
}

// The recorded Exec path goes stale whenever the executable moves: an AppImage
// the user renames, or one an auto-update replaces with a new filename. The entry
// survives, so the toggle still reads as enabled while the session launches
// nothing. Skipped in development, where execPath is the local Electron binary.
function syncAutostartEntry() {
  if (isDevelopment()) return false;

  const entry = readDesktopEntry();
  if (!isEntryEnabled(entry)) return false;
  if (entry.Exec === buildExecValue(resolveExecutablePath())) return false;

  writeAutostartEntry();
  return true;
}

module.exports = {
  getDesktopFilePath,
  resolveExecutablePath,
  quoteExecPath,
  buildDesktopFileContents,
  isAutostartEnabled,
  setAutostartEnabled,
  syncAutostartEntry,
};
