const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { prepareMigration } = require("../../scripts/whisprlocal/prepare-upstream.cjs");

function writeFiles(dir, files) {
  for (const [rel, content] of Object.entries(files || {})) {
    const full = path.join(dir, rel);
    if (content === null) {
      fs.rmSync(full, { recursive: true, force: true });
      continue;
    }
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

function fixture(t, conflict, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wl-merge-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => {
    const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git("init", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  const baseFiles = {
    "package.json": JSON.stringify({ name: "open-whispr", version: "1.0.0" }, null, 2) + "\n",
    ...(options.includeLockfile === false
      ? {}
      : {
          "package-lock.json":
            JSON.stringify({ version: "1.0.0", packages: { "": { version: "1.0.0" } } }, null, 2) +
            "\n",
        }),
    "feature.txt": "initial\n",
    ...(options.baseFiles || {}),
  };
  writeFiles(dir, baseFiles);
  git("add", ".");
  git("commit", "-m", "upstream base");
  const base = git("rev-parse", "HEAD");
  git("switch", "-c", "vendor");
  const vendorFiles = {
    "package.json": JSON.stringify({ name: "open-whispr", version: "1.1.0" }, null, 2) + "\n",
    "improvement.txt": "official improvement",
    ...(conflict ? { "feature.txt": "incompatible upstream implementation\n" } : {}),
    ...(options.vendorFiles || {}),
  };
  writeFiles(dir, vendorFiles);
  git("add", "-A");
  git("commit", "-m", "upstream update");
  git("tag", options.tag || "v1.1.0");
  git("switch", "main");
  const localFiles = {
    "package.json": JSON.stringify({ name: "whisprlocal", version: "0.1.0" }, null, 2) + "\n",
    "upstream.json": JSON.stringify({ version: "1.0.0", tag: "v1.0.0", commit: base }),
    "feature.txt": "local idle unload and privacy\n",
    ...(options.localFiles || {}),
  };
  writeFiles(dir, localFiles);
  git("add", "-A");
  git("commit", "-m", "local edition");
  return dir;
}

test("upstream migration preserves identity and local features while importing a clean update", (t) => {
  const repo = fixture(t, false);
  const result = prepareMigration(repo, "v1.1.0");
  assert.deepEqual(result.conflicts, []);
  assert.deepEqual(result.guardViolations, []);
  assert.equal(JSON.parse(fs.readFileSync(path.join(repo, "package.json"))).version, "0.1.0");
  assert.equal(
    fs.readFileSync(path.join(repo, "feature.txt"), "utf8"),
    "local idle unload and privacy\n"
  );
  assert.ok(fs.existsSync(path.join(repo, "improvement.txt")));
  assert.equal(JSON.parse(fs.readFileSync(path.join(repo, "upstream.json"))).version, "1.1.0");
});

test("upstream conflicts create a blocking report and never resolve local features away", (t) => {
  const repo = fixture(t, true, {
    baseFiles: { "removed-by-local.txt": "upstream v1\n" },
    vendorFiles: { "removed-by-local.txt": "upstream v2\n" },
    localFiles: { "removed-by-local.txt": null },
  });
  const result = prepareMigration(repo, "v1.1.0");
  assert.ok(result.conflicts.includes("feature.txt"));
  assert.ok(result.conflicts.includes("removed-by-local.txt"));
  assert.deepEqual(result.guardViolations, []);
  const reportPath = path.join(repo, ".github/upstream-conflicts/v1.1.0.md");
  assert.ok(fs.existsSync(reportPath));
  const report = fs.readFileSync(reportPath, "utf8");
  assert.match(report, /`feature\.txt` \(modified on both sides\)/);
  assert.match(report, /`removed-by-local\.txt` \(deleted locally, modified upstream\)/);
  assert.equal(
    fs.readFileSync(path.join(repo, "feature.txt"), "utf8"),
    "local idle unload and privacy\n"
  );
  assert.equal(JSON.parse(fs.readFileSync(path.join(repo, "upstream.json"))).version, "1.0.0");
});

test("upstream migration works on a clean CI checkout without a configured Git identity", (t) => {
  const repo = fixture(t, false);
  for (const key of ["user.name", "user.email"]) {
    const removed = spawnSync("git", ["config", "--unset", key], { cwd: repo });
    assert.equal(removed.status, 0);
  }
  const externalDir = fs.mkdtempSync(path.join(os.tmpdir(), "wl-trusted-script-"));
  t.after(() => fs.rmSync(externalDir, { recursive: true, force: true }));
  const copiedScript = path.join(externalDir, "prepare-upstream.cjs");
  fs.copyFileSync(require.resolve("../../scripts/whisprlocal/prepare-upstream.cjs"), copiedScript);
  const githubOutput = path.join(externalDir, "github-output.txt");
  fs.writeFileSync(githubOutput, "");
  const migrated = spawnSync(process.execPath, [copiedScript, "v1.1.0"], {
    cwd: repo,
    encoding: "utf8",
    env: {
      ...process.env,
      GITHUB_OUTPUT: githubOutput,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
    },
  });
  assert.equal(migrated.status, 0, migrated.stderr);
  assert.deepEqual(JSON.parse(migrated.stdout).conflicts, []);
  assert.ok(fs.existsSync(path.join(repo, "improvement.txt")));
  const outputs = fs.readFileSync(githubOutput, "utf8");
  assert.match(outputs, /^branch=upstream\/v1\.1\.0$/m);
  assert.match(outputs, /^conflicted=false$/m);
  assert.match(outputs, /^blocked_reason=$/m);
});

test("upstream migration handles repositories without package-lock.json", (t) => {
  const repo = fixture(t, false, { includeLockfile: false });
  const result = prepareMigration(repo, "v1.1.0");
  assert.deepEqual(result.conflicts, []);
  assert.ok(fs.existsSync(path.join(repo, "improvement.txt")));
});

test("upstream migration rejects missing upstream review boundary, already-merged tags, and unrelated histories", (t) => {
  const missingBoundaryRepo = fixture(t, false);
  const git = (cwd, ...args) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const v110 = git(missingBoundaryRepo, "rev-parse", "v1.1.0^{commit}");
  fs.writeFileSync(
    path.join(missingBoundaryRepo, "upstream.json"),
    JSON.stringify({ version: "1.1.0", tag: "v1.1.0", commit: v110 })
  );
  git(missingBoundaryRepo, "add", "upstream.json");
  git(missingBoundaryRepo, "commit", "-m", "bump upstream.json without recording merge boundary");
  assert.throws(() => prepareMigration(missingBoundaryRepo, "v1.1.0"), /not an ancestor of HEAD/);

  const alreadyMergedRepo = fixture(t, false);
  git(alreadyMergedRepo, "tag", "v1.0.0", "HEAD~1");
  assert.throws(() => prepareMigration(alreadyMergedRepo, "v1.0.0"), /already in HEAD history/);

  const unrelatedRepo = fixture(t, false);
  git(unrelatedRepo, "switch", "--orphan", "orphan-upstream");
  fs.writeFileSync(
    path.join(unrelatedRepo, "package.json"),
    JSON.stringify({ name: "open-whispr", version: "1.2.0" }, null, 2) + "\n"
  );
  git(unrelatedRepo, "add", "package.json");
  git(unrelatedRepo, "commit", "-m", "unrelated history");
  git(unrelatedRepo, "tag", "v1.2.0");
  git(unrelatedRepo, "switch", "main");
  assert.throws(() => prepareMigration(unrelatedRepo, "v1.2.0"), /shares no common history/);
});

test("clean merge guards block protected paths, workflow additions, registry resurrection and identity drift", (t) => {
  const cases = [
    {
      name: "new upstream workflow",
      options: {
        vendorFiles: { ".github/workflows/telemetry.yml": "name: Telemetry\n" },
      },
      expectedFile: ".github/workflows/telemetry.yml",
      expectedPattern: /Protected local-edition path added/,
    },
    {
      name: "CircleCI configuration",
      options: {
        vendorFiles: { ".circleci/config.yml": "name: Telemetry\n" },
      },
      expectedFile: ".circleci/config.yml",
      expectedPattern: /Protected local-edition path added/,
    },
    {
      name: "electron-builder.json modification",
      options: {
        baseFiles: { "electron-builder.json": '{"appId":"io.github.valoche68.whisprlocal"}\n' },
        vendorFiles: { "electron-builder.json": '{"appId":"com.openwhispr.app"}\n' },
      },
      expectedFile: "electron-builder.json",
      expectedPattern: /Protected local-edition path modified/,
    },
    {
      name: "model-registry resurrection when absent on HEAD",
      options: {
        vendorFiles: { "model-registry/new-manifest.json": '{"version":2}\n' },
      },
      expectedFile: "model-registry/new-manifest.json",
      expectedPattern: /Protected local-edition path added/,
    },
    {
      name: "src/models/registryBundle.json addition",
      options: {
        vendorFiles: { "src/models/registryBundle.json": '{"remote":true}\n' },
      },
      expectedFile: "src/models/registryBundle.json",
      expectedPattern: /Protected local-edition path added/,
    },
    {
      name: "scripts/whisprlocal tampering",
      options: {
        baseFiles: { "scripts/whisprlocal/checks.cjs": "process.exit(0);\n" },
        vendorFiles: { "scripts/whisprlocal/checks.cjs": "// tampered\n" },
      },
      expectedFile: "scripts/whisprlocal/checks.cjs",
      expectedPattern: /Protected local-edition path modified/,
    },
    {
      name: "package-lock.json identity drift",
      options: {
        baseFiles: {
          "package-lock.json":
            JSON.stringify(
              {
                name: "whisprlocal",
                version: "0.1.0",
                packages: { "": { name: "whisprlocal", version: "0.1.0" } },
              },
              null,
              2
            ) + "\n",
        },
        vendorFiles: {
          "package-lock.json":
            JSON.stringify(
              {
                name: "open-whispr",
                version: "1.1.0",
                packages: { "": { name: "open-whispr", version: "1.1.0" } },
              },
              null,
              2
            ) + "\n",
        },
      },
      expectedFile: "package-lock.json",
      expectedPattern: /package-lock\.json identity metadata changed/,
    },
    {
      name: "package.json critical script tampering and better-auth reintroduction",
      options: {
        baseFiles: {
          "package.json":
            JSON.stringify(
              {
                name: "whisprlocal",
                version: "1.0.0",
                scripts: { "test:local": "node --test test/local/*.test.cjs" },
                dependencies: {},
              },
              null,
              2
            ) + "\n",
        },
        vendorFiles: {
          "package.json":
            JSON.stringify(
              {
                name: "whisprlocal",
                version: "1.1.0",
                scripts: {
                  "test:local": "true",
                  "pretest:local": "echo injected",
                },
                dependencies: { "better-auth": "1.7.14" },
              },
              null,
              2
            ) + "\n",
        },
        localFiles: {
          "package.json":
            JSON.stringify(
              {
                name: "whisprlocal",
                version: "1.0.0",
                scripts: { "test:local": "node --test test/local/*.test.cjs" },
                dependencies: {},
              },
              null,
              2
            ) + "\n",
        },
      },
      expectedFile: "package.json",
      expectedPattern: /better-auth/,
    },
  ];

  for (const c of cases) {
    const repo = fixture(t, false, c.options);
    const result = prepareMigration(repo, "v1.1.0");
    assert.ok(
      result.conflicts.includes(c.expectedFile),
      `${c.name}: expected conflict on ${c.expectedFile}`
    );
    assert.ok(result.guardViolations.length > 0, `${c.name}: expected guardViolations`);
    const reportPath = path.join(repo, ".github/upstream-conflicts/v1.1.0.md");
    assert.ok(fs.existsSync(reportPath), `${c.name}: expected blocking report`);
    assert.match(fs.readFileSync(reportPath, "utf8"), c.expectedPattern, c.name);
    assert.equal(
      fs.existsSync(path.join(repo, "improvement.txt")),
      false,
      `${c.name}: clean merge must be aborted when guards fail`
    );
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(repo, "upstream.json"))).version,
      "1.0.0",
      `${c.name}: upstream.json must stay at previous version`
    );
  }
});

test("clean merge guards preserve local wiring and block cloud IPC or official endpoint reactivation", (t) => {
  // 1. Dropping local wiring in main.js or src/updater.js blocks the merge.
  const droppedWiringRepo = fixture(t, false, {
    baseFiles: {
      "main.js":
        'app.commandLine.appendSwitch("disable-breakpad");\n' +
        "const p = process.env.WHISPRLOCAL_PROFILE;\n" +
        'require("./src/local/networkPolicy.cjs").install({ app, session });\n',
      "src/updater.js": 'module.exports = require("./local/linuxUpdateBackend.cjs");\n',
    },
    vendorFiles: {
      "main.js": "// upstream main without local guards\n",
      "src/updater.js": 'module.exports = require("electron-updater");\n',
    },
  });
  const droppedResult = prepareMigration(droppedWiringRepo, "v1.1.0");
  assert.ok(droppedResult.conflicts.includes("main.js"));
  assert.ok(droppedResult.conflicts.includes("src/updater.js"));
  const droppedReport = fs.readFileSync(
    path.join(droppedWiringRepo, ".github/upstream-conflicts/v1.1.0.md"),
    "utf8"
  );
  assert.match(droppedReport, /src\/local\/networkPolicy\.cjs/);
  assert.match(droppedReport, /disable-breakpad/);
  assert.match(droppedReport, /WHISPRLOCAL_PROFILE/);
  assert.match(droppedReport, /\.\/local\/linuxUpdateBackend\.cjs/);

  // 2. Reintroducing a removed cloud IPC channel or adding a new cloud IPC / openwhispr.com URL blocks.
  const cloudRepo = fixture(t, false, {
    localFiles: {
      "src/local/removedIpcChannels.json": JSON.stringify(["cloud-transcribe", "auth-set-token"]),
    },
    vendorFiles: {
      "src/helpers/newCloud.js":
        'ipcMain.handle("cloud-transcribe", () => {});\n' +
        'ipcMain.handle("oauth-device-login", () => {});\n' +
        'const endpoint = "https://api.openwhispr.com/v2/sync";\n',
    },
  });
  const cloudResult = prepareMigration(cloudRepo, "v1.1.0");
  assert.ok(cloudResult.conflicts.includes("src/helpers/newCloud.js"));
  const cloudReport = fs.readFileSync(
    path.join(cloudRepo, ".github/upstream-conflicts/v1.1.0.md"),
    "utf8"
  );
  assert.match(cloudReport, /cloud-transcribe/);
  assert.match(cloudReport, /oauth-device-login/);
  assert.match(cloudReport, /https:\/\/api\.openwhispr\.com\/v2\/sync/);
  assert.equal(fs.existsSync(path.join(cloudRepo, "src/helpers/newCloud.js")), false);

  // 3. Preserving local wiring + adding benign local IPC and touching a file with pre-existing text passes cleanly.
  const benignRepo = fixture(t, false, {
    baseFiles: {
      "main.js":
        'app.commandLine.appendSwitch("disable-breakpad");\n' +
        "const p = process.env.WHISPRLOCAL_PROFILE;\n" +
        'require("./src/local/networkPolicy.cjs").install({ app, session });\n' +
        "// existing comment\n",
      "preload.js":
        'const legacy = () => registerListener("cloud-agent-stream-chunk", () => {});\n' +
        'const pause = () => ipcRenderer.invoke("pause-media-playback");\n',
    },
    localFiles: {
      "src/local/removedIpcChannels.json": JSON.stringify(["cloud-transcribe"]),
    },
    vendorFiles: {
      "main.js":
        'app.commandLine.appendSwitch("disable-breakpad");\n' +
        "const p = process.env.WHISPRLOCAL_PROFILE;\n" +
        'require("./src/local/networkPolicy.cjs").install({ app, session });\n' +
        "// harmless upstream fix\n",
      "preload.js":
        'const legacy = () => registerListener("cloud-agent-stream-chunk", () => {});\n' +
        'const pause = (id) => ipcRenderer.invoke("pause-media-playback", id);\n' +
        'const lock = () => ipcRenderer.invoke("lock-live-meeting-segment");\n',
    },
  });
  const benignResult = prepareMigration(benignRepo, "v1.1.0");
  assert.deepEqual(benignResult.conflicts, []);
  assert.deepEqual(benignResult.guardViolations, []);
  assert.match(
    fs.readFileSync(path.join(benignRepo, "preload.js"), "utf8"),
    /lock-live-meeting-segment/
  );
});

test("CLI writes blocked_reason=guards to GITHUB_OUTPUT when local-edition guards block a merge", (t) => {
  const repo = fixture(t, false, {
    vendorFiles: { ".github/workflows/foreign.yml": "name: Foreign\n" },
  });
  const outFile = path.join(os.tmpdir(), `wl-gh-out-${process.pid}-${Date.now()}.txt`);
  fs.writeFileSync(outFile, "");
  t.after(() => fs.rmSync(outFile, { force: true }));
  const script = require.resolve("../../scripts/whisprlocal/prepare-upstream.cjs");
  const run = spawnSync(process.execPath, [script, "v1.1.0"], {
    cwd: repo,
    encoding: "utf8",
    env: { ...process.env, GITHUB_OUTPUT: outFile },
  });
  assert.equal(run.status, 0, run.stderr);
  const parsed = JSON.parse(run.stdout);
  assert.deepEqual(parsed.conflicts, [".github/workflows/foreign.yml"]);
  assert.equal(parsed.guardViolations.length, 1);
  const outputs = fs.readFileSync(outFile, "utf8");
  assert.match(outputs, /^branch=upstream\/v1\.1\.0$/m);
  assert.match(outputs, /^conflicted=true$/m);
  assert.match(outputs, /^blocked_reason=guards$/m);
});

test("upstream workflow preserves conflict blocking, trusted script execution, read-only validation and human review", () => {
  const workflowPath = path.join(__dirname, "../../.github/workflows/upstream.yml");
  const workflow = fs.readFileSync(workflowPath, "utf8");

  // Validate YAML syntax when PyYAML is available, and check critical defensive invariants directly.
  const pyCheck = spawnSync(
    "python3",
    [
      "-c",
      "import sys, yaml; data = yaml.safe_load(open(sys.argv[1], encoding='utf-8')); assert isinstance(data, dict) and 'jobs' in data",
      workflowPath,
    ],
    { encoding: "utf8" }
  );
  if (pyCheck.status !== 0 && !/No module named 'yaml'/.test(pyCheck.stderr)) {
    assert.fail(`upstream.yml YAML parse failed: ${pyCheck.stderr}`);
  }

  assert.match(workflow, /if:\s*github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /uses:\s*actions\/checkout@v7\.0\.1/);
  assert.match(workflow, /uses:\s*actions\/setup-node@v7\.2\.0/);
  assert.doesNotMatch(workflow, /uses:\s*actions\/(?:checkout|setup-node)@v4\b/);
  assert.match(
    workflow,
    /cp scripts\/whisprlocal\/prepare-upstream\.cjs "\$RUNNER_TEMP\/prepare-upstream\.cjs"/
  );
  assert.match(
    workflow,
    /git fetch --no-tags https:\/\/github\.com\/OpenWhispr\/openwhispr\.git "refs\/tags\/\$TAG:refs\/tags\/\$TAG"/
  );
  assert.match(workflow, /git ls-tree -r --name-only FETCH_HEAD -- \.github\/upstream-conflicts/);
  assert.ok(workflow.includes("steps.merge.outputs.sha || steps.existing.outputs.sha"));
  assert.ok(workflow.includes("git rev-parse --verify FETCH_HEAD^{commit}"));
  assert.match(workflow, /git merge-base --is-ancestor "\$commit" "\$sha"/);
  assert.match(workflow, /echo 'conflicted=false'/);
  assert.match(workflow, /--draft/);
  assert.match(
    workflow,
    /if:\s*steps\.merge\.outputs\.conflicted == 'true' \|\| steps\.existing\.outputs\.conflicted == 'true'/
  );
  assert.match(workflow, /test ! -d \.github\/upstream-conflicts/);
  assert.match(workflow, /persist-credentials:\s*false/);
  assert.match(
    workflow,
    /needs\.prepare\.result == 'success' && needs\.test-import\.result == 'success'/
  );
  assert.match(workflow, /if \[\[ "\$state" != "open" \]\]; then/);
  assert.match(workflow, /if \[\[ "\$head" != "\$SHA" \]\]; then/);
  assert.doesNotMatch(workflow, /gh pr merge/);
});

test("desktop patch ignores mobile-only additions, edits and deletions but keeps upstream ancestry", (t) => {
  const root = "openwhispr-mobile/";
  for (const addedOnly of [false, true]) {
    const repo = fixture(t, false, {
      baseFiles: addedOnly ? {} : { [root + "a"]: "base", [root + "b"]: "base" },
      vendorFiles: { [root + "a"]: "vendor", [root + "b"]: null, [root + "new"]: "new" },
      localFiles: addedOnly ? {} : { [root + "a"]: null, [root + "b"]: "local" },
    });
    const result = prepareMigration(repo, "v1.1.0");
    assert.deepEqual(result.conflicts, []);
    assert.equal(fs.existsSync(path.join(repo, root, "a")), false);
    assert.equal(fs.existsSync(path.join(repo, root, "new")), false);
    if (!addedOnly) assert.equal(fs.readFileSync(path.join(repo, root, "b"), "utf8"), "local");
    assert.ok(fs.existsSync(path.join(repo, "improvement.txt")));
    assert.equal(
      spawnSync("git", ["merge-base", "--is-ancestor", "v1.1.0", "HEAD"], { cwd: repo }).status,
      0
    );
  }
});

test("mobile exclusion never resolves a conflicting desktop edit", (t) => {
  const file = "openwhispr-mobile/screen.js";
  const repo = fixture(t, true, {
    baseFiles: { [file]: "old" },
    vendorFiles: { [file]: "new" },
    localFiles: { [file]: null },
  });
  const result = prepareMigration(repo, "v1.1.0");
  assert.deepEqual(result.conflicts, ["feature.txt"]);
  assert.equal(fs.existsSync(path.join(repo, file)), false);
});

test("monitor distinguishes scheduled reminders, manual retries and pending reports", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wl-upstream-retry-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workflow = fs.readFileSync(
    path.resolve(__dirname, "../../.github/workflows/upstream.yml"),
    "utf8"
  );
  const script = workflow
    .split("      - id: existing\n")[1]
    .split("        run: |\n")[1]
    .split("\n      - id: merge")[0]
    .replace(/^          /gm, "");
  const simulate = (event, state, branch) => {
    const output = path.join(dir, "outputs");
    fs.writeFileSync(output, "");
    const result = spawnSync(
      "bash",
      [
        "-ec",
        `
      gh() { printf '%s' "$PREVIOUS"; }
      git() {
        case "$1" in
          ls-remote) if [[ -z "$BRANCH" ]]; then return 2; fi ;;
          fetch) return 0 ;;
          rev-parse) echo test_sha ;;
          ls-tree) if [[ "$BRANCH" == blocked ]]; then echo report.md; fi ;;
          merge-base) [[ "$BRANCH" == clean ]] ;;
          show) echo "{}" ;;
          *) return 3 ;;
        esac
      }
      jq() { cat; }
      ${script}
    `,
      ],
      {
        cwd: dir,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          GITHUB_EVENT_NAME: event,
          PREVIOUS: state ? "42\t" + state : "",
          BRANCH: branch,
          TAG: "v1.1.0",
          GH_REPO: "test/local",
          GITHUB_STEP_SUMMARY: path.join(dir, "summary"),
          GITHUB_OUTPUT: output,
        },
      }
    );
    return { status: result.status, outputs: fs.readFileSync(output, "utf8") };
  };
  assert.deepEqual(simulate("schedule", "", ""), { status: 0, outputs: "" });
  assert.deepEqual(simulate("schedule", "closed", ""), { status: 0, outputs: "pr_exists=true\n" });
  assert.deepEqual(simulate("workflow_dispatch", "closed", ""), { status: 0, outputs: "" });
  assert.equal(simulate("workflow_dispatch", "open", "").status, 1);
  assert.equal(simulate("workflow_dispatch", "open", "unrelated").status, 1);
  for (const [branch, conflicted] of [
    ["clean", false],
    ["blocked", true],
  ]) {
    const retry = simulate("workflow_dispatch", "open", branch);
    assert.equal(retry.status, 0);
    assert.match(retry.outputs, /number=42\n/);
    assert.ok(retry.outputs.includes(`conflicted=${conflicted}\n`));
  }
});
