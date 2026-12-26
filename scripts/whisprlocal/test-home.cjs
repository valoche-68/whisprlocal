const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// modelDirUtils can move models from HOME into an alternate cache. Redirect
// both ends of that migration, even when called from a configured desktop.
function withTestHome(run, inherited = process.env) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "whisprlocal-tests-"));
  try {
    const env = {
      ...inherited,
      HOME: home,
      USERPROFILE: home,
      XDG_CACHE_HOME: path.join(home, ".cache"),
      XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_DATA_HOME: path.join(home, ".local", "share"),
      XDG_STATE_HOME: path.join(home, ".local", "state"),
      WHISPRLOCAL_PROFILE: path.join(home, "profile"),
      WHISPRLOCAL_BRIDGE: path.join(home, "bridge.json"),
    };
    delete env.OPENWHISPR_CACHE_ROOT;
    delete env.WHISPRLOCAL_NETWORK_AUDIT;
    return run(env);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

module.exports = { withTestHome };
