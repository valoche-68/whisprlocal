// Run this trusted script from the current main branch, never from imported code.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const UPSTREAM_MONITOR_IDENTITY = [
  "-c",
  "user.name=WhisprLocal upstream monitor",
  "-c",
  "user.email=upstream-monitor@users.noreply.github.com",
];

const PROTECTED_PREFIXES = [
  ".github/workflows/",
  ".circleci/",
  ".github/upstream-conflicts/",
  "src/local/",
  "scripts/whisprlocal/",
  "test/local/",
  "site/",
  "patches/",
];

const PROTECTED_EXACT = new Set([
  "upstream.json",
  "electron-builder.json",
  "src/models/registryMetadata.json",
  "src/models/registryBundle.json",
]);

const CRITICAL_SCRIPTS = [
  "test:local",
  "apply:patches",
  "typecheck",
  "build:renderer",
  "cli",
  "compile:native",
  "build:linux",
  "prepare:packages",
];

const FORBIDDEN_NEW_HOOK_SCRIPTS = [
  "pretest:local",
  "posttest:local",
  "preapply:patches",
  "postapply:patches",
  "pretypecheck",
  "posttypecheck",
  "prebuild:renderer",
  "postbuild:renderer",
];

const EXCLUDED_PACKAGES = ["better-auth", "@better-auth/sso"];

const UNMERGED_CODES = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

const CONFLICT_LABELS = {
  DU: "deleted locally, modified upstream",
  UD: "modified locally, deleted upstream",
  UU: "modified on both sides",
  AA: "added on both sides",
  AU: "added locally, modified upstream",
  UA: "modified locally, added upstream",
  DD: "deleted on both sides",
};

const CODE_FILE_RE = /\.(c?js|mjs|jsx|ts|tsx|sh)$/;
const RUNTIME_CODE_RE = /^(?:main\.js|preload\.js|src\/.+\.(?:c?js|mjs|jsx|ts|tsx))$/;
const LOCAL_WIRING_RE = /(?:src|\.\.?)\/local\/[A-Za-z0-9_.-]+/g;
const MAIN_CORE_MARKERS = ["disable-breakpad", "WHISPRLOCAL_PROFILE"];
const IPC_CALL_RE =
  /\b(?:ipcMain\.(?:handle|handleOnce|on|once)|ipcRenderer\.(?:invoke|send|sendSync|on|once)|registerListener)\(\s*["'`]([^"'`]+)["'`]/g;
const CLOUD_IPC_CHANNEL_RE =
  /(?:^|[-_])(cloud|auth|oauth|billing|checkout|enterprise|gcal|mcal|acal|calendar|bedrock|vertex|azure|corti|assemblyai|deepgram|elevenlabs|sarvam|gemini|openwhispr|telemetry)(?:$|[-_])/i;
const OFFICIAL_SERVICE_URL_RE =
  /\b(?:https?|wss?):\/\/[^\s"'`<>),;]*(?:openwhispr|openwhisper)\.com\.?(?:\/[^\s"'`<>),;]*)?|\bopenwhispr\/model-registry\b/gi;

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return { exists: false, value: null, error: null };
  try {
    return { exists: true, value: JSON.parse(fs.readFileSync(filePath, "utf8")), error: null };
  } catch (error) {
    return { exists: true, value: null, error };
  }
}

function extractSet(text, regex, groupIndex = 0, transform = (value) => value) {
  const out = new Set();
  if (!text) return out;
  const re = new RegExp(regex.source, regex.flags);
  let match;
  while ((match = re.exec(text)) !== null) {
    out.add(transform(match[groupIndex]));
  }
  return out;
}

function parsePorcelainUnmerged(output) {
  const tokens = output.split("\0");
  const statusByPath = new Map();
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry) continue;
    const code = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (code[0] === "R" || code[0] === "C" || code[1] === "R" || code[1] === "C") {
      i += 1;
    }
    if (UNMERGED_CODES.has(code)) {
      statusByPath.set(filePath, code);
    }
  }
  return statusByPath;
}

function listStagedChanges(git) {
  const tokens = git([
    "diff",
    "--cached",
    "--name-status",
    "--no-renames",
    "-z",
    "HEAD",
  ]).stdout.split("\0");
  const changes = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    if (!tokens[i]) break;
    changes.push({ status: tokens[i][0], file: tokens[i + 1] });
  }
  return changes;
}

function isProtectedPath(filePath, hasModelRegistryDir) {
  if (PROTECTED_EXACT.has(filePath)) return true;
  if (PROTECTED_PREFIXES.some((prefix) => filePath.startsWith(prefix))) return true;
  if (!hasModelRegistryDir && filePath.startsWith("model-registry/")) return true;
  return false;
}

function collectGuardViolations(repo, git, stagedChanges, baseline) {
  const violations = [];
  const seen = new Set();
  const addViolation = (file, reason) => {
    const key = `${file}\0${reason}`;
    if (seen.has(key)) return;
    seen.add(key);
    violations.push({ file, reason });
  };

  const readHeadText = (filePath) => {
    const r = git(["show", `HEAD:${filePath}`], repo, true);
    return r.status === 0 ? r.stdout : null;
  };

  for (const { status, file } of stagedChanges) {
    if (isProtectedPath(file, baseline.hasModelRegistryDir)) {
      const action = status === "A" ? "added" : status === "D" ? "deleted" : "modified";
      addViolation(file, `Protected local-edition path ${action} by upstream merge`);
    }
  }

  // Verify downstream package.json identity, local verification scripts and excluded auth packages.
  const nextPkg = readJsonSafe(path.join(repo, "package.json"));
  if (!nextPkg.exists || nextPkg.error || !nextPkg.value || typeof nextPkg.value !== "object") {
    addViolation("package.json", "Downstream package.json is missing or invalid JSON after merge");
  } else {
    const next = nextPkg.value;
    const identity = baseline.identity;
    if (next.name !== identity.name || next.version !== identity.version) {
      addViolation("package.json", "Downstream package.json name or version changed");
    }
    if (identity.desktopName !== undefined && next.desktopName !== identity.desktopName) {
      addViolation("package.json", "Downstream package.json desktopName changed");
    }
    if (identity.homepage !== undefined && next.homepage !== identity.homepage) {
      addViolation("package.json", "Downstream package.json homepage changed");
    }
    if (
      identity.repository?.url !== undefined &&
      next.repository?.url !== identity.repository.url
    ) {
      addViolation("package.json", "Downstream package.json repository URL changed");
    }
    for (const scriptName of CRITICAL_SCRIPTS) {
      if (
        identity.scripts?.[scriptName] !== undefined &&
        next.scripts?.[scriptName] !== identity.scripts[scriptName]
      ) {
        addViolation(
          "package.json",
          `Downstream npm script "${scriptName}" changed or was removed`
        );
      }
    }
    for (const hookName of FORBIDDEN_NEW_HOOK_SCRIPTS) {
      if (identity.scripts?.[hookName] === undefined && next.scripts?.[hookName] !== undefined) {
        addViolation("package.json", `Unexpected lifecycle hook script "${hookName}" was added`);
      }
    }
    for (const pkgName of EXCLUDED_PACKAGES) {
      const wasAbsent =
        identity.dependencies?.[pkgName] === undefined &&
        identity.devDependencies?.[pkgName] === undefined;
      const nowPresent =
        next.dependencies?.[pkgName] !== undefined || next.devDependencies?.[pkgName] !== undefined;
      if (wasAbsent && nowPresent) {
        addViolation(
          "package.json",
          `Excluded cloud-auth dependency "${pkgName}" was reintroduced`
        );
      }
    }
  }

  // Verify downstream package-lock.json identity when present on HEAD.
  if (baseline.lockIdentity) {
    const nextLock = readJsonSafe(path.join(repo, "package-lock.json"));
    if (
      !nextLock.exists ||
      nextLock.error ||
      !nextLock.value ||
      typeof nextLock.value !== "object"
    ) {
      addViolation(
        "package-lock.json",
        "Downstream package-lock.json is missing or invalid JSON after merge"
      );
    } else {
      const lock = nextLock.value;
      const baseLock = baseline.lockIdentity;
      if (
        (baseLock.name !== undefined && lock.name !== baseLock.name) ||
        (baseLock.version !== undefined && lock.version !== baseLock.version) ||
        (baseLock.packages?.[""]?.name !== undefined &&
          lock.packages?.[""]?.name !== baseLock.packages[""].name) ||
        (baseLock.packages?.[""]?.version !== undefined &&
          lock.packages?.[""]?.version !== baseLock.packages[""].version)
      ) {
        addViolation("package-lock.json", "Downstream package-lock.json identity metadata changed");
      }
    }
  }

  // Verify local wiring preservation and guard against cloud/IPC reactivation in merged code.
  for (const { status, file } of stagedChanges) {
    if (isProtectedPath(file, baseline.hasModelRegistryDir)) continue;

    const checkCode = CODE_FILE_RE.test(file);
    const checkRuntime =
      status !== "D" && RUNTIME_CODE_RE.test(file) && !file.startsWith("src/local/");
    if (!checkCode && !checkRuntime) continue;

    const headText = status === "A" ? "" : readHeadText(file) || "";
    const mergedText = status === "D" ? "" : fs.readFileSync(path.join(repo, file), "utf8");

    if (checkCode && headText) {
      const baselineWiring = extractSet(headText, LOCAL_WIRING_RE);
      if (baselineWiring.size > 0) {
        const mergedWiring = extractSet(mergedText, LOCAL_WIRING_RE);
        const missing = [...baselineWiring].filter((ref) => !mergedWiring.has(ref)).sort();
        if (missing.length > 0) {
          addViolation(
            file,
            `Local edition wiring removed by upstream merge: ${missing.join(", ")}`
          );
        }
      }
      if (file === "main.js") {
        for (const marker of MAIN_CORE_MARKERS) {
          if (headText.includes(marker) && !mergedText.includes(marker)) {
            addViolation(file, `Local edition guard "${marker}" removed from main.js`);
          }
        }
      }
    }

    if (checkRuntime) {
      const baselineChannels = extractSet(headText, IPC_CALL_RE, 1);
      const mergedChannels = extractSet(mergedText, IPC_CALL_RE, 1);

      const reintroducedRemoved = [...mergedChannels]
        .filter((channel) => baseline.removedIpcChannels.has(channel))
        .sort();
      if (reintroducedRemoved.length > 0) {
        addViolation(
          file,
          `Removed cloud/account IPC channel(s) reintroduced: ${reintroducedRemoved.join(", ")}`
        );
      }

      const addedCloudChannels = [...mergedChannels]
        .filter(
          (channel) =>
            !baselineChannels.has(channel) &&
            !baseline.removedIpcChannels.has(channel) &&
            CLOUD_IPC_CHANNEL_RE.test(channel)
        )
        .sort();
      if (addedCloudChannels.length > 0) {
        addViolation(
          file,
          `New cloud/auth/external-service IPC channel(s) introduced: ${addedCloudChannels.join(", ")}`
        );
      }

      const baselineUrls = extractSet(headText, OFFICIAL_SERVICE_URL_RE, 0, (u) => u.toLowerCase());
      const mergedUrls = extractSet(mergedText, OFFICIAL_SERVICE_URL_RE, 0, (u) => u.toLowerCase());
      const addedUrls = [...mergedUrls].filter((url) => !baselineUrls.has(url)).sort();
      if (addedUrls.length > 0) {
        addViolation(
          file,
          `New official OpenWhispr service/registry URL(s) introduced: ${addedUrls.join(", ")}`
        );
      }
    }
  }

  return violations.sort(
    (a, b) => a.file.localeCompare(b.file) || a.reason.localeCompare(b.reason)
  );
}

function formatGitConflictReport(tag, conflicts, statusByPath) {
  const counts = { uu: 0, du: 0, other: 0 };
  for (const file of conflicts) {
    const code = statusByPath.get(file);
    if (code === "UU") counts.uu += 1;
    else if (code === "DU") counts.du += 1;
    else counts.other += 1;
  }
  const breakdown = [];
  if (counts.uu) breakdown.push(`${counts.uu} modified on both sides`);
  if (counts.du) breakdown.push(`${counts.du} deleted locally / modified upstream`);
  if (counts.other) breakdown.push(`${counts.other} other`);
  const summaryLine = breakdown.length
    ? `\nSummary: ${conflicts.length} Git conflict(s) (${breakdown.join(", ")}).\n`
    : "";
  const lines = conflicts.map((file) => {
    const label = CONFLICT_LABELS[statusByPath.get(file)];
    return label ? ` - \`${file}\` (${label})` : ` - \`${file}\``;
  });
  return (
    `# Upstream ${tag}: manual migration required\n\n` +
    `Publication is blocked. No conflicting file was resolved automatically.\n` +
    `${summaryLine}\n` +
    `${lines.join("\n")}\n\n` +
    `Resolve the migration and remove this report before release.\n`
  );
}

function formatGuardViolationReport(tag, violations) {
  const lines = violations.map((v) => ` - \`${v.file}\` — ${v.reason}`);
  return (
    `# Upstream ${tag}: manual migration required\n\n` +
    `Publication is blocked. Automated merge was aborted because local-edition guard checks failed. No code was resolved automatically.\n\n` +
    `${lines.join("\n")}\n\n` +
    `Resolve the migration and remove this report before release.\n`
  );
}

function prepareMigration(repo, tag) {
  if (typeof tag !== "string" || !/^v\d+\.\d+\.\d+$/.test(tag)) {
    throw new Error("Only stable upstream tags are accepted");
  }
  const git = (args, cwd = repo, allowFailure = false) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if ((r.error || r.status) && !allowFailure) {
      throw new Error(r.error?.message || r.stderr || r.stdout || "git failed");
    }
    return r;
  };
  const hasMergeHead = () =>
    git(["rev-parse", "-q", "--verify", "MERGE_HEAD"], repo, true).status === 0;
  const abortMergeIfActive = () => {
    if (hasMergeHead()) git(["merge", "--abort"]);
  };

  const previous = JSON.parse(fs.readFileSync(path.join(repo, "upstream.json"), "utf8"));
  if (typeof previous.version !== "string" || !/^\d+\.\d+\.\d+$/.test(previous.version)) {
    throw new Error(`Invalid upstream.json version: ${previous.version}`);
  }
  if (previous.commit !== undefined) {
    if (typeof previous.commit !== "string" || !/^[0-9a-f]{40}$/i.test(previous.commit)) {
      throw new Error(`Invalid upstream.json commit: ${previous.commit}`);
    }
    if (git(["merge-base", "--is-ancestor", previous.commit, "HEAD"], repo, true).status !== 0) {
      throw new Error(
        `Recorded upstream commit ${previous.commit} (${previous.tag || previous.version}) is not an ancestor of HEAD; record the upstream review boundary before migrating ${tag}`
      );
    }
  }

  const identity = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
  const lockRead = readJsonSafe(path.join(repo, "package-lock.json"));
  const removedChannelsRead = readJsonSafe(
    path.join(repo, "src", "local", "removedIpcChannels.json")
  );
  const baseline = {
    identity,
    lockIdentity: lockRead.exists && !lockRead.error ? lockRead.value : null,
    removedIpcChannels: new Set(
      Array.isArray(removedChannelsRead.value) ? removedChannelsRead.value : []
    ),
    hasModelRegistryDir: fs.existsSync(path.join(repo, "model-registry")),
  };

  const commit = git(["rev-parse", `${tag}^{commit}`]).stdout.trim();
  if (git(["merge-base", "--is-ancestor", commit, "HEAD"], repo, true).status === 0) {
    throw new Error(`Upstream ${tag} (${commit}) is already in HEAD history`);
  }
  const mergeBase = git(["merge-base", "HEAD", commit], repo, true).stdout.trim();
  if (!mergeBase) {
    throw new Error(`Upstream ${tag} shares no common history with HEAD`);
  }

  let normalizeVersion = previous.version;
  const mergeBasePkgRaw = git(["show", `${mergeBase}:package.json`], repo, true);
  if (mergeBasePkgRaw.status === 0) {
    try {
      const mergeBasePkg = JSON.parse(mergeBasePkgRaw.stdout);
      if (
        typeof mergeBasePkg.version === "string" &&
        /^\d+\.\d+\.\d+$/.test(mergeBasePkg.version)
      ) {
        normalizeVersion = mergeBasePkg.version;
      }
    } catch {
      /* Fall back to upstream.json version */
    }
  }

  const branch = `upstream/${tag}`;
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "whisprlocal-upstream-"));
  try {
    git(["worktree", "add", "--detach", temp, commit]);
    // Upstream's version is tracked separately. Normalize just this vendor metadata
    // to the merge-base upstream version, avoiding a predictable package-version conflict.
    const normalizedFiles = [];
    for (const file of ["package.json", "package-lock.json"]) {
      const p = path.join(temp, file);
      if (!fs.existsSync(p)) continue;
      const value = JSON.parse(fs.readFileSync(p, "utf8"));
      let changed = false;
      if (value.version !== normalizeVersion) {
        value.version = normalizeVersion;
        changed = true;
      }
      if (value.packages?.[""] && value.packages[""].version !== normalizeVersion) {
        value.packages[""].version = normalizeVersion;
        changed = true;
      }
      if (changed) {
        fs.writeFileSync(p, JSON.stringify(value, null, 2) + "\n");
        normalizedFiles.push(file);
      }
    }
    if (normalizedFiles.length) git(["add", "--", ...normalizedFiles], temp);
    // The mobile app is outside this distribution. Make its vendor delta
    // empty relative to the common ancestor, including additions and deletes.
    // The real tag remains an ancestor. No desktop path is auto-resolved.
    const mobile = "openwhispr-mobile";
    const mobileChanged = git(["diff", "--quiet", mergeBase, commit, "--", mobile], repo, true);
    if (mobileChanged.status === 1) {
      git(["restore", "--source", mergeBase, "--staged", "--worktree", "--", mobile], temp);
    } else if (mobileChanged.status !== 0) {
      throw new Error(mobileChanged.stderr || "Cannot inspect upstream mobile changes");
    }
    const staged = git(["diff", "--cached", "--quiet"], temp, true);
    if (staged.status === 1) {
      git(
        [
          ...UPSTREAM_MONITOR_IDENTITY,
          "commit",
          "-m",
          `Prepare upstream ${tag} for the local desktop edition`,
        ],
        temp
      );
    } else if (staged.status !== 0) {
      throw new Error(staged.stderr || "Cannot inspect prepared desktop changes");
    }
    const vendor = git(["rev-parse", "HEAD"], temp).stdout.trim();
    git(["switch", "-c", branch]);
    const merge = git(
      [...UPSTREAM_MONITOR_IDENTITY, "merge", "--no-ff", "--no-commit", vendor],
      repo,
      true
    );
    let conflicts = [];
    let guardViolations = [];
    const report = path.join(repo, ".github", "upstream-conflicts", `${tag}.md`);
    if (merge.status) {
      conflicts = git(["diff", "--name-only", "--diff-filter=U", "-z"])
        .stdout.split("\0")
        .filter(Boolean)
        .sort();
      const statusByPath = parsePorcelainUnmerged(
        git(["status", "--porcelain=v1", "-z", "--untracked-files=no"]).stdout
      );
      abortMergeIfActive();
      if (!conflicts.length)
        throw new Error(merge.stderr || merge.stdout || "Upstream merge failed");
      fs.mkdirSync(path.dirname(report), { recursive: true });
      fs.writeFileSync(report, formatGitConflictReport(tag, conflicts, statusByPath));
    } else {
      if (!hasMergeHead()) {
        throw new Error(`Upstream ${tag} did not create a merge state; manual migration required`);
      }
      const stagedChanges = listStagedChanges(git);
      guardViolations = collectGuardViolations(repo, git, stagedChanges, baseline);
      if (guardViolations.length > 0) {
        abortMergeIfActive();
        conflicts = Array.from(new Set(guardViolations.map((v) => v.file))).sort();
        fs.mkdirSync(path.dirname(report), { recursive: true });
        fs.writeFileSync(report, formatGuardViolationReport(tag, guardViolations));
      } else {
        fs.writeFileSync(
          path.join(repo, "upstream.json"),
          JSON.stringify({ ...previous, version: tag.slice(1), tag, commit }, null, 2) + "\n"
        );
      }
    }
    git(["add", "-A"]);
    git([
      ...UPSTREAM_MONITOR_IDENTITY,
      "commit",
      "-m",
      guardViolations.length
        ? `Block upstream ${tag}: local-edition guards require manual review`
        : conflicts.length
          ? `Block upstream ${tag}: migration conflicts`
          : `Merge OpenWhispr ${tag} for human review`,
    ]);
    return { branch, tag, commit, conflicts, guardViolations };
  } finally {
    git(["worktree", "remove", "--force", temp], repo, true);
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

if (require.main === module) {
  try {
    const result = prepareMigration(process.cwd(), process.argv[2]);
    console.log(JSON.stringify(result));
    if (process.env.GITHUB_OUTPUT) {
      const blockedReason = result.guardViolations.length
        ? "guards"
        : result.conflicts.length
          ? "conflicts"
          : "";
      fs.appendFileSync(
        process.env.GITHUB_OUTPUT,
        `branch=${result.branch}\nconflicted=${Boolean(result.conflicts.length)}\nblocked_reason=${blockedReason}\n`
      );
    }
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
module.exports = { prepareMigration };
