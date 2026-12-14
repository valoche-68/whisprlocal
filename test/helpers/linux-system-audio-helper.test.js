const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const cSource = path.resolve(__dirname, "..", "..", "resources", "linux-system-audio-helper.c");

function getPkgConfigFlags(pkg) {
  const result = spawnSync("pkg-config", ["--cflags", "--libs", pkg], { encoding: "utf8" });
  if (result.status !== 0) return null;
  return result.stdout.trim().split(/\s+/).filter(Boolean);
}

function hasCompiler() {
  const result = spawnSync("gcc", ["--version"], { stdio: "ignore" });
  return result.status === 0;
}

test("linux-system-audio-helper.c compiles cleanly and fails fast without PipeWire", (t) => {
  if (process.platform !== "linux") return t.skip("Linux-only native helper");
  if (!hasCompiler()) return t.skip("gcc not available");
  const gioFlags = getPkgConfigFlags("gio-2.0");
  if (!gioFlags) return t.skip("gio-2.0 development headers not available");
  const pwFlags = getPkgConfigFlags("libpipewire-0.3");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wl-audio-helper-test-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // 1. Compile without PipeWire and verify probe output.
  const noPwBin = path.join(tmpDir, "helper-nopw");
  const noPwCompile = spawnSync(
    "gcc",
    ["-O2", "-Wall", "-Wextra", "-Werror", cSource, "-o", noPwBin, ...gioFlags],
    { encoding: "utf8" }
  );
  assert.equal(noPwCompile.status, 0, noPwCompile.stderr);

  const noPwProbe = spawnSync(noPwBin, ["probe"], { encoding: "utf8", timeout: 5000 });
  assert.equal(noPwProbe.status, 0);
  const noPwJson = JSON.parse(noPwProbe.stdout.trim());
  assert.equal(noPwJson.ok, false);
  assert.equal(noPwJson.error, "pipewire_not_compiled");

  if (!pwFlags) return;

  // 2. Compile with PipeWire and verify probe + start with an isolated empty runtime dir.
  const pwBin = path.join(tmpDir, "helper-pw");
  const pwCompile = spawnSync(
    "gcc",
    [
      "-O2",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-DHAVE_PIPEWIRE",
      cSource,
      "-o",
      pwBin,
      ...gioFlags,
      ...pwFlags,
    ],
    { encoding: "utf8" }
  );
  assert.equal(pwCompile.status, 0, pwCompile.stderr);

  const emptyRuntime = path.join(tmpDir, "empty-runtime");
  fs.mkdirSync(emptyRuntime, { mode: 0o700 });
  const isolatedEnv = {
    ...process.env,
    XDG_RUNTIME_DIR: emptyRuntime,
    PIPEWIRE_RUNTIME_DIR: emptyRuntime,
  };

  const pwProbe = spawnSync(pwBin, ["probe"], {
    env: isolatedEnv,
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(pwProbe.status, 0);
  const pwProbeJson = JSON.parse(pwProbe.stdout.trim());
  assert.equal(pwProbeJson.ok, false);
  assert.equal(pwProbeJson.error, "pipewire_unavailable");

  const pwStart = spawnSync(pwBin, ["start"], {
    env: isolatedEnv,
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(pwStart.status, 2);
  const errEvent = JSON.parse(pwStart.stderr.trim().split("\n")[0]);
  assert.equal(errEvent.type, "error");
  assert.equal(errEvent.code, "pipewire_error");
});

test("linux-system-audio-helper finish_start before g_main_loop_run exits immediately without hanging", (t) => {
  if (process.platform !== "linux") return t.skip("Linux-only native helper");
  if (!hasCompiler()) return t.skip("gcc not available");
  const gioFlags = getPkgConfigFlags("gio-2.0");
  const pwFlags = getPkgConfigFlags("libpipewire-0.3");
  if (!gioFlags || !pwFlags) return t.skip("gio-2.0 or libpipewire-0.3 headers not available");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wl-audio-helper-harness-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const harnessC = path.join(tmpDir, "harness.c");
  const harnessBin = path.join(tmpDir, "harness");
  fs.writeFileSync(
    harnessC,
    `
#define main helper_original_main
#include ${JSON.stringify(cSource)}
#undef main

static gboolean fail_if_hung(gpointer user_data)
{
    Helper *app = user_data;
    fprintf(stderr, "HUNG: g_main_loop_run did not exit after early finish_start\\n");
    g_atomic_int_set(&app->exit_code, 99);
    g_main_loop_quit(app->loop);
    return G_SOURCE_REMOVE;
}

int main(void)
{
    Helper app = {0};
    app.loop = g_main_loop_new(NULL, FALSE);
    init_pipewire_state(&app);

    /* Simulate an immediate PipeWire thread error occurring before g_main_loop_run(). */
    finish_start(&app, 2);
    /* A second finish_start with 0 must not overwrite the first error exit code. */
    finish_start(&app, 0);

    guint watchdog = g_timeout_add(1500, fail_if_hung, &app);
    g_main_loop_run(app.loop);
    g_source_remove(watchdog);

    int code = g_atomic_int_get(&app.exit_code);
    g_main_loop_unref(app.loop);

    /* Also verify metadata JSON name extraction helper. */
    gchar *parsed = extract_metadata_name_value("{\\"name\\":\\"alsa_output.pci.analog-stereo\\"}");
    if (!parsed || strcmp(parsed, "alsa_output.pci.analog-stereo") != 0) {
        fprintf(stderr, "metadata parse mismatch: %s\\n", parsed ? parsed : "(null)");
        g_free(parsed);
        return 3;
    }
    g_free(parsed);

    return code == 2 ? 0 : 1;
}
`
  );

  const compiled = spawnSync(
    "gcc",
    [
      "-O2",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-DHAVE_PIPEWIRE",
      harnessC,
      "-o",
      harnessBin,
      ...gioFlags,
      ...pwFlags,
    ],
    { encoding: "utf8" }
  );
  assert.equal(compiled.status, 0, compiled.stderr);

  const run = spawnSync(harnessBin, [], { encoding: "utf8", timeout: 5000 });
  assert.equal(run.status, 0, `harness failed (status=${run.status}): ${run.stderr}`);
});

test("resolve_default_audio_sink_name re-syncs after metadata bind and copies sink_name under thread lock", () => {
  const source = fs.readFileSync(cSource, "utf8");
  const globalStart = source.indexOf("on_default_registry_global");
  const globalEnd = source.indexOf("static const struct pw_registry_events", globalStart);
  const globalFn = source.slice(globalStart, globalEnd);
  assert.match(
    globalFn,
    /pw_metadata_add_listener[\s\S]*pw_core_sync\s*\(\s*resolver->core/,
    "must issue a second pw_core_sync after binding default metadata"
  );

  const resolveStart = source.indexOf("resolve_default_audio_sink_name(void)");
  const resolveEnd = source.indexOf("\nout:\n", resolveStart);
  const resolveFn = source.slice(resolveStart, resolveEnd);
  const copyIdx = resolveFn.indexOf("g_strdup(resolver.sink_name)");
  const unlockIdx = resolveFn.indexOf("pw_thread_loop_unlock(resolver.loop)");
  assert.ok(
    copyIdx > 0 && unlockIdx > 0,
    "expected copy and unlock in resolve_default_audio_sink_name"
  );
  assert.ok(
    copyIdx < unlockIdx,
    "resolver.sink_name must be duplicated before pw_thread_loop_unlock(resolver.loop)"
  );
});
