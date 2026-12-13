const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { getRunningAppImagePath } = require("../../src/helpers/linuxAppImage.js");

test("AppImage launch requires the real executable to be inside its AppDir", (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "whisprlocal-appimage-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const mount = path.join(base, ".mount_whispr");
  const sibling = path.join(base, ".mount_whispr-portable");
  fs.mkdirSync(mount);
  fs.mkdirSync(sibling);
  const inside = path.join(mount, "whisprlocal-app");
  const outside = path.join(sibling, "whisprlocal-app");
  fs.writeFileSync(inside, "");
  fs.writeFileSync(outside, "");
  const mountedLink = path.join(base, "launcher");
  fs.symlinkSync(inside, mountedLink);
  const env = { APPIMAGE: path.join(base, "WhisprLocal.AppImage"), APPDIR: mount };

  assert.equal(getRunningAppImagePath({ env, executable: mountedLink }), env.APPIMAGE);
  assert.equal(getRunningAppImagePath({ env, executable: outside }), null);
  assert.equal(
    getRunningAppImagePath({ env: { APPIMAGE: env.APPIMAGE }, executable: inside }),
    null
  );
  assert.equal(getRunningAppImagePath({ env: { ...env, APPDIR: "/" }, executable: inside }), null);
});
