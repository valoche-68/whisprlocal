const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const yaml = require("js-yaml");
const preparePages = require("../../scripts/whisprlocal/prepare-pages.cjs");

const root = path.resolve(__dirname, "../..");
const repo = "valoche-68/whisprlocal";
const tag = "v12.34.56";
const base = "WhisprLocal-12.34.56-linux-x64";
const packages = ["deb", "AppImage", "tar.gz"].map((ext) => `${base}.${ext}`);
const release = {
  tag_name: tag,
  draft: false,
  prerelease: false,
  assets: [...packages, "SHA256SUMS", "latest-linux.yml"].map((name) => ({
    name,
    size: 1024,
    state: "uploaded",
    browser_download_url: `https://github.com/${repo}/releases/download/${tag}/${name}`,
  })),
};
const paths = ["index.html", "fr/index.html", "classic/index.html", "classic/fr/index.html"];
const pages = Object.fromEntries(
  paths.map((file) => [file, fs.readFileSync(path.join(root, "site", file), "utf8")])
);

test("Pages builds both sites from main and stops before upload on GitHub API errors", (t) => {
  const workflow = yaml.load(
    fs.readFileSync(path.join(root, ".github/workflows/pages.yml"), "utf8")
  );
  const { build, deploy } = workflow.jobs;
  assert.equal(workflow.on.release, undefined);
  assert.equal(workflow.on.workflow_dispatch.inputs.published_tag.type, "string");
  assert.equal(build.if, "github.ref == 'refs/heads/main'");
  assert.equal(build.steps[0].with.ref, "main");
  assert.equal(deploy.needs, "build");

  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "wl-pages-"));
  t.after(() => fs.rmSync(cwd, { force: true, recursive: true }));
  for (const dir of ["site", "docs", "src", "scripts"])
    fs.symlinkSync(path.join(root, dir), path.join(cwd, dir));
  const script = build.steps
    .filter((step) => step.run)
    .map((step) => step.run)
    .join("\n");
  const run = (mock) =>
    spawnSync("bash", ["-e", "-c", `gh() { ${mock}; }\n${script}`], {
      cwd,
      env: {
        PATH: process.env.PATH,
        GITHUB_REPOSITORY: repo,
        RUNNER_TEMP: cwd,
        PUBLISHED_TAG: tag,
      },
      encoding: "utf8",
      input: JSON.stringify(release),
    });
  const failed = run("return 1");
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /::error::Cannot read/);
  assert.equal(fs.existsSync(path.join(cwd, "_site")), false);

  const ok = run("cat");
  assert.equal(ok.status, 0, ok.stderr);
  for (const file of ["index.html", "classic/index.html", "classic/fr/index.html"]) {
    const html = fs.readFileSync(path.join(cwd, "_site", file), "utf8");
    for (const name of packages) assert(html.includes(`/releases/download/${tag}/${name}"`));
  }
  const home = fs.readFileSync(path.join(cwd, "_site/index.html"), "utf8");
  assert(home.includes("Version stable 12.34.56"));
  assert(home.includes("Stable release 12.34.56"));
  assert.equal(home.split(`bash ./${base}/resources/install.sh`).length - 1, 3);
});

test("Pages rejects incomplete, unpublished or outdated release data", () => {
  for (const asset of release.assets) {
    const assets = release.assets.filter((item) => item !== asset);
    assert.throws(
      () => preparePages({ ...release, assets }, repo, tag, pages),
      /incomplete release asset/
    );
  }
  for (const override of [{ size: 0 }, { state: "starter" }, { browser_download_url: "wrong" }]) {
    const assets = [{ ...release.assets[0], ...override }, ...release.assets.slice(1)];
    assert.throws(() => preparePages({ ...release, assets }, repo, tag, pages), /asset/);
  }
  for (const override of [{ draft: true }, { prerelease: true }, { tag_name: "v1.2.3-beta" }]) {
    assert.throws(
      () => preparePages({ ...release, ...override }, repo, "", pages),
      /stable release/
    );
  }
  assert.throws(() => preparePages(release, repo, "v12.34.57", pages), /published tag/);
});

test("Pages fails on drift in either language, the install examples or the classic links", () => {
  for (const [file, pattern, replacement] of [
    ["index.html", /dl_spec_ver: 'Version stable [^']+'/, ""],
    ["index.html", /dl_spec_ver: 'Stable release [^']+'/, ""],
    ["index.html", /code_deb: [^\n]+/, ""],
    ["index.html", /code_targz: "# Run from [^\n]+/, ""],
    ["index.html", ".AppImage\n./WhisprLocal-", ".AppImage.bak\n./WhisprLocal-"],
    ["index.html", /href="[^"]+\.AppImage"/, ""],
    ["fr/index.html", '?lang=fr" + location.hash', '?lang=en" + location.hash'],
    ["classic/index.html", 'data-package="deb"', ""],
    ["classic/fr/index.html", 'data-package="tar.gz"', ""],
  ]) {
    const broken = { ...pages, [file]: pages[file].replace(pattern, replacement) };
    assert.throws(() => preparePages(release, repo, "", broken), /Missing|Invalid/);
  }
});
