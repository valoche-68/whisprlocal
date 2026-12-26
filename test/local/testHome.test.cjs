const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { withTestHome } = require("../../scripts/whisprlocal/test-home.cjs");

test("running checks never migrates or removes the caller's model directories", (t) => {
  const caller = fs.mkdtempSync(path.join(os.tmpdir(), "wl-caller-"));
  t.after(() => fs.rmSync(caller, { recursive: true, force: true }));
  const root = path.join(caller, ".cache", "openwhispr");
  const names = ["whisper-models", "parakeet-models", "models", "diarization-models"];
  for (const name of names) {
    fs.mkdirSync(path.join(root, name), { recursive: true });
    fs.writeFileSync(path.join(root, name, "marker"), name);
  }
  const inherited = {
    HOME: caller,
    USERPROFILE: caller,
    XDG_CACHE_HOME: path.join(caller, "override"),
    OPENWHISPR_CACHE_ROOT: path.join(caller, "another-cache"),
    WHISPRLOCAL_PROFILE: path.join(caller, "profile"),
    WHISPRLOCAL_BRIDGE: path.join(caller, "bridge.json"),
  };
  const sandbox = withTestHome((env) => {
    assert.notEqual(env.HOME, caller);
    assert.equal(env.USERPROFILE, env.HOME);
    assert.equal(env.OPENWHISPR_CACHE_ROOT, undefined);
    for (const key of ["WHISPRLOCAL_PROFILE", "WHISPRLOCAL_BRIDGE", "XDG_CACHE_HOME"]) {
      assert.equal(path.dirname(env[key]), env.HOME);
    }
    const result = spawnSync(
      process.execPath,
      [
        "-e",
        `
      const { getCacheRoot } = require("./src/helpers/modelDirUtils");
      process.stdout.write(getCacheRoot());
    `,
      ],
      { env, cwd: path.join(__dirname, "../.."), encoding: "utf8" }
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, path.join(env.HOME, ".cache", "openwhispr"));
    return env.HOME;
  }, inherited);
  assert.equal(fs.existsSync(sandbox), false);
  for (const name of names) {
    assert.equal(fs.readFileSync(path.join(root, name, "marker"), "utf8"), name);
  }
});

test("a failed check also leaves no temporary home behind", () => {
  let home;
  assert.throws(
    () =>
      withTestHome((env) => {
        home = env.HOME;
        throw new Error("failed check");
      }),
    /failed check/
  );
  assert.equal(fs.existsSync(home), false);
});
