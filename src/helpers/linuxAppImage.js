const fs = require("node:fs");
const path = require("node:path");

function getRunningAppImagePath({ env = process.env, executable = process.execPath } = {}) {
  const { APPIMAGE, APPDIR } = env;
  if (!APPIMAGE || !APPDIR || !path.isAbsolute(APPIMAGE) || !path.isAbsolute(APPDIR)) return null;

  // Child processes inherit the AppImage environment. Only use it when the
  // executable is actually running from the image's mounted or extracted tree.
  try {
    const appDir = fs.realpathSync(APPDIR);
    if (appDir === path.parse(appDir).root) return null;
    const relative = path.relative(appDir, fs.realpathSync(executable));
    if (
      relative &&
      relative !== ".." &&
      !relative.startsWith("../") &&
      !path.isAbsolute(relative)
    ) {
      return APPIMAGE;
    }
  } catch {
    // A missing mount or executable does not identify a running AppImage.
  }
  return null;
}

module.exports = { getRunningAppImagePath };
