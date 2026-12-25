const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const tar = require("tar");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const {
  safeEntry,
  stageArchive,
  switchVersion,
  rollback,
  releaseInfo,
  downloadVerified,
} = require("../../src/local/archiveUpdates.cjs");
test("real ASAR archives remain files when an Electron host stages an update", async (t) => {
  const raw = process.versions.electron ? require("original-fs").promises : fs;
  const temp = await raw.mkdtemp(path.join(os.tmpdir(), "wl-asar-update-"));
  t.after(() => raw.rm(temp, { recursive: true, force: true }));
  const source = path.join(temp, "source");
  const content = path.join(temp, "asar-content");
  await fs.mkdir(source);
  await fs.mkdir(content);
  await fs.writeFile(path.join(content, "fixture.txt"), "application content");
  await fs.writeFile(path.join(source, "whisprlocal"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const archive = path.join(source, "app.asar");
  execFileSync(
    process.execPath,
    [
      "-e",
      "process.noAsar = true; require(process.argv[1]).createPackage(process.argv[2], process.argv[3]).catch(e => { console.error(e); process.exitCode = 1; });",
      require.resolve("@electron/asar"),
      content,
      archive,
    ],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } }
  );
  const file = path.join(temp, "update.tar.gz");
  execFileSync("tar", ["-czf", file, "-C", source, "."]);
  const target = await stageArchive(file, path.join(temp, "install"), "0.1.1");
  assert.equal((await raw.stat(path.join(target, "app.asar"))).isFile(), true);
  assert.deepEqual(await raw.readFile(path.join(target, "app.asar")), await raw.readFile(archive));
});
test("unpacked upgrade stages, switches and rolls back without touching the profile", async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "wl-update-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const base = path.join(temp, "install");
  const old = path.join(base, "versions", "0.1.0");
  await fs.mkdir(old, { recursive: true });
  await fs.writeFile(path.join(old, "whisprlocal"), "old");
  await fs.symlink(old, path.join(base, "current"));
  const profile = path.join(temp, "profile");
  await fs.mkdir(profile);
  await fs.writeFile(path.join(profile, "settings.json"), "keep");
  const source = path.join(temp, "source");
  await fs.mkdir(source);
  await fs.writeFile(path.join(source, "whisprlocal"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const file = path.join(temp, "update.tar.gz");
  await tar.c({ file, cwd: source, gzip: true }, ["whisprlocal"]);
  const target = await stageArchive(file, base, "0.1.1");
  assert.equal(await fs.realpath(path.join(base, "current")), old);
  await switchVersion(base, target);
  assert.equal(await fs.realpath(path.join(base, "current")), target);
  await rollback(base);
  assert.equal(await fs.realpath(path.join(base, "current")), old);
  assert.equal(await fs.readFile(path.join(profile, "settings.json"), "utf8"), "keep");
  const retried = await stageArchive(file, base, "0.1.1");
  assert.notEqual(retried, target);
  assert.equal(await fs.readFile(path.join(retried, "whisprlocal"), "utf8"), "#!/bin/sh\nexit 0\n");
  assert.equal(await fs.realpath(path.join(base, "current")), old);
  assert.equal(await fs.realpath(path.join(base, "previous")), target);
  await assert.rejects(switchVersion(base, temp), /outside/);
});
test("archive traversal and escaping links are refused", () => {
  for (const entry of [
    { path: "../../x", type: "File" },
    { path: "/etc/x", type: "File" },
    { path: "safe/link", type: "SymbolicLink", linkpath: "../../x" },
    { path: "safe/socket", type: "Socket" },
  ])
    assert.equal(safeEntry(entry), false);
  assert.equal(safeEntry({ path: "app/lib.so", type: "SymbolicLink", linkpath: "lib.so.1" }), true);
});
test("updates use the independent stable feed and verify SHA256 before staging", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wl-hash-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const data = Buffer.from("test artifact");
  const name = "WhisprLocal-0.1.1-linux-x64.tar.gz";
  const prefix = "https://github.com/valoche-68/whisprlocal/releases/download/v0.1.1/";
  const info = {
    version: "0.1.1",
    assets: [
      { name, size: data.length, browser_download_url: prefix + name },
      { name: "SHA256SUMS", browser_download_url: prefix + "SHA256SUMS" },
    ],
  };
  const good = crypto.createHash("sha256").update(data).digest("hex");
  let sum = good;
  const fetch = async (u) => new Response(u.endsWith("SHA256SUMS") ? `${sum}  ${name}\n` : data);
  const file = await downloadVerified(fetch, info, "tar.gz", dir);
  assert.deepEqual(await fs.readFile(file), data);
  sum = "0".repeat(64);
  await assert.rejects(downloadVerified(fetch, info, "tar.gz", dir), /checksum mismatch/);
  let requested;
  assert.equal(
    await releaseInfo(async (u) => {
      requested = u;
      return new Response("", { status: 404 });
    }, "0.1.0"),
    null
  );
  assert.equal(requested, "https://api.github.com/repos/valoche-68/whisprlocal/releases/latest");
});

test("downloads finish short writes before reporting progress and discard stalled transfers", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wl-write-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const chunks = [Buffer.from("part one"), Buffer.from("part two")];
  const data = Buffer.concat(chunks);
  const name = "WhisprLocal-0.1.1-linux-x64.deb";
  const prefix = "https://github.com/valoche-68/whisprlocal/releases/download/v0.1.1/";
  const info = {
    version: "0.1.1",
    assets: [
      { name, size: data.length, browser_download_url: prefix + name },
      { name: "SHA256SUMS", browser_download_url: prefix + "SHA256SUMS" },
    ],
  };
  const hash = crypto.createHash("sha256").update(data).digest("hex");
  const fetch = async (url) =>
    url.endsWith("SHA256SUMS") ? new Response(hash + "  " + name) : { ok: true, body: chunks };
  const open = fs.open;
  let stall = false;
  let written = 0;
  t.mock.method(fs, "open", async (...args) => {
    const handle = await open(...args);
    const write = handle.write.bind(handle);
    handle.write = async (buffer, offset = 0, length = buffer.length) => {
      if (stall && written > 0) return { bytesWritten: 0 };
      const result = await write(buffer, offset, Math.min(2, length));
      written += result.bytesWritten;
      return result;
    };
    return handle;
  });
  const progress = [];
  const file = await downloadVerified(fetch, info, "deb", dir, ({ transferred }) => {
    assert.equal(transferred, written);
    progress.push(transferred);
  });
  assert.deepEqual(progress, [chunks[0].length, data.length]);
  assert.deepEqual(await fs.readFile(file), data);

  stall = true;
  written = 0;
  await assert.rejects(downloadVerified(fetch, info, "deb", dir), /Could not write update/);
  assert.deepEqual(await fs.readdir(dir), [name]);
  assert.deepEqual(await fs.readFile(file), data);
});

test("rate-limited GitHub API uses stable Linux checksums and pins the offered version", async (t) => {
  const data = Buffer.from("stable");
  const sum = crypto.createHash("sha256").update(data).digest("hex");
  const list = ["deb", "AppImage", "tar.gz"]
    .map((ext) => `${sum}  WhisprLocal-0.5.5-linux-x64.${ext}\n`)
    .join("");
  const base = "https://github.com/valoche-68/whisprlocal/releases";
  const urls = [];
  let manifest = list;
  const fetch = async (url) => {
    urls.push(url);
    if (url.startsWith("https://api.github.com/"))
      return new Response("", { status: 403, headers: { "x-ratelimit-remaining": "0" } });
    if (url.endsWith("SHA256SUMS")) return new Response(manifest);
    return new Response(data, { headers: { "content-length": String(data.length) } });
  };
  assert.equal(await releaseInfo(fetch, "0.5.5"), null);
  const info = await releaseInfo(fetch, "0.5.4");
  assert.equal(info.version, "0.5.5");
  assert.equal(urls.at(-1), base + "/latest/download/SHA256SUMS");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wl-rate-limit-"));
  t.after(() => fs.rm(dir, { force: true, recursive: true }));
  const progress = [];
  const file = await downloadVerified(fetch, info, "deb", dir, (p) => progress.push(p));
  assert.deepEqual(await fs.readFile(file), data);
  assert.equal(progress.at(-1).percent, 100);
  assert.deepEqual(urls.slice(-2), [
    base + "/download/v0.5.5/SHA256SUMS",
    base + "/download/v0.5.5/WhisprLocal-0.5.5-linux-x64.deb",
  ]);
  manifest = list.replaceAll(sum, "f".repeat(64));
  await assert.rejects(downloadVerified(fetch, info, "tar.gz", dir), /changed after version check/);
  assert.equal(urls.at(-1), base + "/download/v0.5.5/SHA256SUMS");
});

test("do not turn other failures or invalid stable manifests into update offers", async () => {
  for (const status of [403, 500]) {
    let calls = 0;
    await assert.rejects(
      releaseInfo(async () => {
        calls++;
        return new Response("", { status });
      }, "0.5.4"),
      /Update check failed/
    );
    assert.equal(calls, 1);
  }
  const line = `${"a".repeat(64)}  WhisprLocal-0.5.5-linux-x64.deb\n`;
  for (const manifest of [
    line,
    line + line,
    line + line.replace("0.5.5", "0.5.6"),
    line.replace("WhisprLocal", "../WhisprLocal"),
    "a".repeat(1024 * 1024 + 1),
  ]) {
    await assert.rejects(
      releaseInfo(
        async (url) =>
          url.startsWith("https://api.")
            ? new Response("", { status: 429 })
            : new Response(manifest),
        "0.5.4"
      ),
      /checksum list/i
    );
  }
});
