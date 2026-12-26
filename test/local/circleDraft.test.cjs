const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const script = path.resolve(__dirname, "../../scripts/whisprlocal/circle-draft.sh");
const version = "12.34.56";
const sha = "a".repeat(40);
const other = "b".repeat(40);
const circle = {
  CIRCLECI: "true",
  CIRCLE_BRANCH: "main",
  CIRCLE_SHA1: sha,
  GH_TOKEN: "dummy-token",
};
const packages = ["deb", "AppImage", "tar.gz"].map(
  (ext) => `WhisprLocal-${version}-linux-x64.${ext}`
);
const assets = [...packages, "latest-linux.yml", "SHA256SUMS"];
const digest = (name) => createHash("sha512").update(name).digest("base64");
const sums = packages.map((name) => createHash("sha256").update(name).digest("hex") + "  " + name);
const manifest =
  [
    "version: " + version,
    "files:",
    ...packages
      .slice(0, 2)
      .flatMap((name) => [
        "  - url: " + name,
        "    sha512: " + digest(name),
        "    size: " + name.length,
      ]),
    "    blockMapSize: 10",
    "path: " + packages[0],
    "sha512: " + digest(packages[0]),
    "releaseDate: '2026-01-01T00:00:00.000Z'",
  ].join("\n") + "\n";

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "wl-draft-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const dir = path.join(cwd, "linux release");
  fs.mkdirSync(dir);
  const file = (name) => path.join(dir, name);
  fs.writeFileSync(path.join(cwd, "package.json"), JSON.stringify({ version }));
  for (const name of packages) fs.writeFileSync(file(name), name);
  fs.writeFileSync(file("SHA256SUMS"), sums.join("\n") + "\n");
  fs.writeFileSync(file("latest-linux.yml"), manifest);

  // Only these three executables are reachable. No git checkout or real gh credentials.
  fs.symlinkSync(process.execPath, path.join(cwd, "node"));
  const mock = (name, body) =>
    fs.writeFileSync(path.join(cwd, name), "#!/bin/bash\n" + body, { mode: 0o755 });
  mock(
    "git",
    `
    case "$*" in
      "rev-parse HEAD") echo "$HEAD_SHA" ;;
      "diff --quiet HEAD -- package.json") test -z "$DIRTY" ;;
      *) exit 99 ;;
    esac
  `
  );
  mock(
    "gh",
    `
    [[ $GH_HOST == github.com && $GH_REPO == valoche-68/whisprlocal ]] || exit 98
    printf '%s\\n' "$*" >> "$CALLS"
    case "$1 $2" in
      "api repos/$GH_REPO/git/matching-refs/tags/v${version}") echo "$TAG" ;;
      "api repos/$GH_REPO/releases?per_page=100")
        [[ $3 == --paginate ]] && [[ -z $API_ERROR ]] || exit 1
        echo "$EXISTING" ;;
      "api repos/$GH_REPO/git/ref/heads/main") echo "$MAIN_SHA" ;;
      "release create"|"release upload") exit 0 ;;
      *) exit 97 ;;
    esac
  `
  );
  function run(env = {}, commit = sha) {
    const calls = path.join(cwd, "calls");
    fs.writeFileSync(calls, "");
    const result = spawnSync("/bin/bash", [script, dir, commit], {
      cwd,
      env: { PATH: cwd, CALLS: calls, HEAD_SHA: sha, MAIN_SHA: sha, ...env },
      encoding: "utf8",
    });
    const log = fs.readFileSync(calls, "utf8");
    assert(![log, result.stdout, result.stderr].join("").includes(circle.GH_TOKEN));
    return {
      ...result,
      log,
      writes: log.split("\n").filter((line) => line.startsWith("release ")),
    };
  }
  return { file, cwd, run };
}

test("local gh creates a draft at the full SHA with exactly the five verified assets", (t) => {
  const { run } = fixture(t);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.writes.length, 1);
  assert(
    result.writes[0].startsWith(
      `release create v${version} ${assets.join(" ")} --draft --target ${sha} --title WhisprLocal ${version} --notes `
    )
  );
});

test("CircleCI may only resume a unique draft at the same commit", (t) => {
  const { run } = fixture(t);
  const result = run({ ...circle, EXISTING: "true\t" + sha });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.writes, [`release upload v${version} ${assets.join(" ")} --clobber`]);
  for (const override of [
    { CIRCLE_BRANCH: "feature" },
    { CIRCLE_TAG: "v" + version },
    { CIRCLE_SHA1: other },
    { GH_TOKEN: "" },
    { HEAD_SHA: other },
    { DIRTY: "true" },
  ]) {
    const rejected = run({ ...circle, ...override });
    assert.equal(rejected.status, 1);
    assert.equal(rejected.log, "");
  }
});

test("stale main, existing tags, conflicting releases and API errors prevent writes", (t) => {
  const { run } = fixture(t);
  for (const env of [
    { MAIN_SHA: other },
    { TAG: "refs/tags/v" + version },
    { EXISTING: "false\t" + sha },
    { EXISTING: "true\t" + other },
    { EXISTING: "true\t" + sha + "\ntrue\t" + sha },
    { API_ERROR: "true" },
  ]) {
    const result = run(env);
    assert.equal(result.status, 1);
    assert.deepEqual(result.writes, []);
  }
});

test("wrong package names, extra files, symlinks and empty assets fail before gh", (t) => {
  for (const change of [
    (file) => fs.writeFileSync(file(".hidden"), "extra"),
    (file) => fs.renameSync(file(packages[0]), file("other.deb")),
    (file) => fs.truncateSync(file(packages[2])),
    (file) => {
      fs.unlinkSync(file(packages[1]));
      fs.symlinkSync(file(packages[0]), file(packages[1]));
    },
  ]) {
    const { file, run } = fixture(t);
    change(file);
    const result = run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /five release files|invalid asset/);
    assert.equal(result.log, "");
  }
});

test("invalid SHA, version, incomplete hashes and stale update metadata fail before gh", (t) => {
  const { file, run, cwd } = fixture(t);
  assert.match(run({}, sha.slice(0, 8)).stderr, /full commit SHA/);
  for (const content of [
    sums.slice(1).join("\n"),
    [...sums, sums[0]].join("\n"),
    sums.join("\n").replace(packages[0], "../other.deb"),
  ]) {
    fs.writeFileSync(file("SHA256SUMS"), content);
    const result = run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /SHA256SUMS/);
    assert.equal(result.log, "");
  }
  fs.writeFileSync(file("SHA256SUMS"), sums.join("\n"));
  for (const content of [
    manifest.replace(version, "9.9.9"),
    manifest.replace(digest(packages[1]), "wrong"),
    manifest.replace("size: ", "size: 1"),
    manifest.replace(packages[1], "../other.AppImage"),
  ]) {
    fs.writeFileSync(file("latest-linux.yml"), content);
    const result = run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /latest-linux.yml/);
    assert.equal(result.log, "");
  }
  fs.writeFileSync(file("latest-linux.yml"), manifest);
  fs.appendFileSync(file(packages[2]), "corrupt");
  assert.match(run().stderr, /SHA256SUMS/);
  fs.writeFileSync(path.join(cwd, "package.json"), JSON.stringify({ version: "1.2.3-beta" }));
  assert.match(run().stderr, /stable package.json version/);
});
