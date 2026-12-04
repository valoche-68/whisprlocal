const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const {
  createHuggingFaceAccessibility,
  PIPER_REPO,
  gitBlobSha1,
} = require("../../src/local/huggingFaceAccessibility.cjs");
const { CURATED_VOICES } = require("../../src/local/accessibilityModels.cjs");

const REV = "b".repeat(40);
const OTHER_REV = "c".repeat(40);
const HUB = "https://huggingface.co";
const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const ONNX_SIZE = 2 * 1024 * 1024;
const CONFIG_SIZE = 500;
const SAFE_CARD = "# Model card\n\n* License: CC-BY 4.0\n";

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wl-hfvoices-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeHub() {
  const json = new Map();
  const files = new Map();
  const requested = [];
  const downloads = [];
  let active = 0;
  let peak = 0;
  const fetchJson = async (url) => {
    requested.push(url);
    active++;
    peak = Math.max(peak, active);
    try {
      await new Promise((resolve) => setImmediate(resolve));
      if (!json.has(url)) throw Object.assign(new Error("HTTP 404"), { statusCode: 404 });
      const value = json.get(url);
      return typeof value === "function" ? value() : structuredClone(value);
    } finally {
      active--;
    }
  };
  const downloadFile = async (url, dest) => {
    downloads.push(url);
    if (!files.has(url)) throw Object.assign(new Error("HTTP 404"), { statusCode: 404 });
    fs.writeFileSync(dest, files.get(url));
    return dest;
  };
  return {
    json,
    files,
    requested,
    downloads,
    fetchJson,
    downloadFile,
    peak: () => peak,
  };
}

const curatedPath = (voice) =>
  decodeURIComponent(/\/resolve\/[^/]+\/(.+)$/.exec(new URL(voice.onnx.url).pathname)[1]);

// The official repository at `rev`. Each voice: { key, card?, cardOid?, noCard?, lang }.
function piper(hubFake, voices, rev = REV) {
  const info = { id: PIPER_REPO, sha: rev, siblings: [] };
  hubFake.json.set(`${HUB}/api/models/${PIPER_REPO}?blobs=true`, info);
  hubFake.json.set(`${HUB}/api/models/${PIPER_REPO}/revision/${rev}?blobs=true`, info);
  hubFake.json.set(`${HUB}/api/models/${PIPER_REPO}/revision/main?blobs=true`, info);
  const index = {};
  for (const curated of CURATED_VOICES) {
    const onnxPath = curatedPath(curated);
    // voices.json keys are the file names (pt_PT-tugão-medium), not the curated ids.
    index[
      onnxPath
        .split("/")
        .pop()
        .replace(/\.onnx$/, "")
    ] = {
      language: { code: curated.locale, family: curated.language },
      files: {
        [onnxPath]: { size_bytes: curated.onnx.size },
        [`${onnxPath}.json`]: { size_bytes: curated.config.size },
      },
    };
  }
  for (const voice of voices) {
    const [locale, speaker, quality] = voice.key.split("-");
    const family = locale.split("_")[0];
    const dir = `${family}/${locale}/${speaker}/${quality}`;
    const card = Buffer.from(voice.card ?? SAFE_CARD);
    const voiceFiles = {
      [`${dir}/${voice.key}.onnx`]: { size_bytes: ONNX_SIZE },
      [`${dir}/${voice.key}.onnx.json`]: { size_bytes: CONFIG_SIZE },
    };
    if (!voice.noCard) voiceFiles[`${dir}/MODEL_CARD`] = { size_bytes: card.length };
    index[voice.key] = {
      language: {
        code: locale,
        family,
        name_english: voice.lang?.[0],
        name_native: voice.lang?.[1],
        country_english: voice.lang?.[2],
      },
      files: voiceFiles,
    };
    hubFake.json.set(`${HUB}/api/models/${PIPER_REPO}/tree/${rev}/${dir}`, [
      {
        type: "file",
        path: `${dir}/MODEL_CARD`,
        size: card.length,
        oid: voice.cardOid ?? gitBlobSha1(card),
      },
      {
        type: "file",
        path: `${dir}/${voice.key}.onnx`,
        size: ONNX_SIZE,
        lfs: { oid: "e".repeat(64), size: ONNX_SIZE },
      },
      {
        type: "file",
        path: `${dir}/${voice.key}.onnx.json`,
        size: CONFIG_SIZE,
        oid: "f".repeat(40),
      },
    ]);
    hubFake.files.set(`${HUB}/${PIPER_REPO}/resolve/${rev}/${dir}/MODEL_CARD`, card);
  }
  hubFake.json.set(`${HUB}/${PIPER_REPO}/resolve/${rev}/voices.json`, index);
}

const pathOf = (key) => {
  const [locale, speaker, quality] = key.split("-");
  return `${locale.split("_")[0]}/${locale}/${speaker}/${quality}/${key}.onnx`;
};

function make(t, hubFake) {
  const userData = tmp(t);
  const api = createHuggingFaceAccessibility({
    userData,
    fetchJson: hubFake.fetchJson,
    downloadFile: hubFake.downloadFile,
    assertAllowed: () => {},
  });
  const voicesDir = path.join(userData, "accessibility", "voices");
  const install = (id) => {
    fs.mkdirSync(path.join(voicesDir, id), { recursive: true });
    fs.writeFileSync(path.join(voicesDir, id, `${id}.onnx`), "x");
    fs.writeFileSync(path.join(voicesDir, id, `${id}.onnx.json`), "{}");
  };
  return { api, voicesDir, install };
}

const GERMAN = ["German", "Deutsch", "Germany"];

test("blank browse lists curated pins and installed voices without checking any", async (t) => {
  const hubFake = fakeHub();
  piper(hubFake, [
    { key: "de_DE-thorsten-medium", lang: GERMAN },
    { key: "de_DE-kerstin-low", lang: GERMAN },
  ]);
  const { api, install } = make(t, hubFake);
  install("de_DE-kerstin-low");
  const res = await api.browseVoices();
  assert.equal(res.success, true);
  assert.equal(res.repo, PIPER_REPO);
  assert.equal(res.url, `${HUB}/${PIPER_REPO}`);
  assert.equal(res.revision, REV);
  assert.ok(!("exhaustive" in res));
  assert.deepEqual(
    res.files.map((f) => f.slot),
    [...CURATED_VOICES.map((v) => v.id), "de_DE-kerstin-low"]
  );
  assert.ok(res.files.every((f) => f.downloadable || f.installed));
  assert.ok(!hubFake.requested.some((u) => u.includes("/tree/")));
  assert.deepEqual(hubFake.downloads, []);
});

test("a query lists only voices whose card license and checksum verify", async (t) => {
  const hubFake = fakeHub();
  piper(hubFake, [
    { key: "de_DE-thorsten-medium", lang: GERMAN },
    { key: "de_DE-nc-medium", lang: GERMAN, card: "* License: CC BY-NC 4.0\n" },
    { key: "de_DE-tampered-medium", lang: GERMAN, cardOid: "0".repeat(40) },
    { key: "de_DE-nocard-medium", lang: GERMAN, noCard: true },
    { key: "fr_FR-other-medium", lang: ["French", "Français", "France"] },
  ]);
  const { api, voicesDir } = make(t, hubFake);
  for (const query of ["deutsch", "de-DE", "German medium", "de_DE"]) {
    const res = await api.browseVoices({ query });
    assert.equal(res.success, true, query);
    assert.deepEqual(
      res.files.map((f) => f.slot),
      ["de_DE-thorsten-medium"],
      query
    );
    assert.equal(res.files[0].language, "de_DE");
    assert.ok(!("exhaustive" in res));
  }
  // Only cards were fetched, at the pinned commit, and each voice was checked once.
  assert.ok(hubFake.downloads.every((u) => u.startsWith(`${HUB}/${PIPER_REPO}/resolve/${REV}/`)));
  assert.ok(hubFake.downloads.every((u) => u.endsWith("/MODEL_CARD")));
  assert.equal(hubFake.downloads.length, 3);
  assert.equal(hubFake.requested.filter((u) => u.includes("/tree/")).length, 3);
  // The curated voice matches by its name and needs no check.
  const french = await api.browseVoices({ query: "fr_FR" });
  assert.equal(french.files[0].slot, CURATED_VOICES[0].id);
  assert.deepEqual(
    french.files.map((f) => f.slot),
    [CURATED_VOICES[0].id, "fr_FR-other-medium"]
  );
  // The card scratch space is gone.
  assert.ok(!fs.existsSync(voicesDir) || fs.readdirSync(voicesDir).length === 0);
});

test("checks per browse and concurrent requests are bounded", async (t) => {
  const hubFake = fakeHub();
  const voices = Array.from({ length: 30 }, (_, i) => ({
    key: `nl_NL-v${String(i).padStart(2, "0")}-medium`,
    lang: ["Dutch", "Nederlands", "Netherlands"],
  }));
  piper(hubFake, voices);
  const { api } = make(t, hubFake);
  const res = await api.browseVoices({ query: "dutch" });
  assert.equal(res.success, true);
  assert.ok(!("exhaustive" in res), "voices left for the next page are not skipped");
  assert.equal(typeof res.nextCursor, "string");
  assert.equal(res.files.length, 12);
  assert.deepEqual(
    res.files.map((f) => f.slot),
    voices.slice(0, 12).map((v) => v.key)
  );
  assert.equal(hubFake.requested.filter((u) => u.includes("/tree/")).length, 12);
  assert.ok(hubFake.peak() <= 3, `peak ${hubFake.peak()}`);
});

test("an explicit path returns that voice with the exact refusal reason", async (t) => {
  const hubFake = fakeHub();
  piper(hubFake, [
    { key: "de_DE-thorsten-medium", lang: GERMAN },
    { key: "de_DE-nc-medium", lang: GERMAN, card: "* License: CC BY-NC 4.0\n" },
    { key: "de_DE-tampered-medium", lang: GERMAN, cardOid: "0".repeat(40) },
    { key: "de_DE-nocard-medium", lang: GERMAN, noCard: true },
  ]);
  const { api } = make(t, hubFake);
  const one = async (key) => (await api.browseVoices({ path: pathOf(key) })).files;
  assert.deepEqual(await one("de_DE-thorsten-medium"), [
    {
      path: pathOf("de_DE-thorsten-medium"),
      downloadable: true,
      installed: false,
      slot: "de_DE-thorsten-medium",
      sizeBytes: ONNX_SIZE + CONFIG_SIZE,
      language: "de_DE",
    },
  ]);
  assert.equal((await one("de_DE-nc-medium"))[0].reason, "license");
  assert.equal((await one("de_DE-nc-medium"))[0].downloadable, false);
  assert.equal((await one("de_DE-tampered-medium"))[0].reason, "checksum");
  assert.equal((await one("de_DE-nocard-medium"))[0].reason, "license");
  assert.deepEqual(await one("de_DE-missing-medium"), [
    {
      path: pathOf("de_DE-missing-medium"),
      downloadable: false,
      installed: false,
      reason: "not_found",
    },
  ]);
  const curated = await api.browseVoices({ path: curatedPath(CURATED_VOICES[0]) });
  assert.equal(curated.files[0].downloadable, true);
  const bad = await api.browseVoices({ path: "../evil.onnx" });
  assert.equal(bad.code, "INVALID_FILE");
});

test("revisions are pinned to the commit the Hub reports", async (t) => {
  const hubFake = fakeHub();
  piper(hubFake, [{ key: "de_DE-thorsten-medium", lang: GERMAN }], OTHER_REV);
  const { api } = make(t, hubFake);
  assert.equal((await api.browseVoices({ revision: "../x" })).code, "INVALID_REVISION");
  const res = await api.browseVoices({ revision: "main", query: "german" });
  assert.equal(res.revision, OTHER_REV);
  assert.deepEqual(
    res.files.map((f) => f.slot),
    ["de_DE-thorsten-medium"]
  );
  // An explicit revision verifies even curated voices, as the download then does.
  const curatedDir = curatedPath(CURATED_VOICES[0]).split("/").slice(0, -1).join("/");
  const treeUrl = `${HUB}/api/models/${PIPER_REPO}/tree/${OTHER_REV}/${curatedDir}`;
  hubFake.json.set(treeUrl, []);
  const curated = await api.browseVoices({
    revision: OTHER_REV,
    path: curatedPath(CURATED_VOICES[0]),
  });
  assert.ok(hubFake.requested.includes(treeUrl));
  assert.equal(curated.files[0].reason, "unverifiable");
  // Commit mismatch is refused.
  const other = fakeHub();
  piper(other, []);
  other.json.set(`${HUB}/api/models/${PIPER_REPO}/revision/${OTHER_REV}?blobs=true`, {
    id: PIPER_REPO,
    sha: REV,
    siblings: [],
  });
  const mismatch = await make(t, other).api.browseVoices({ revision: OTHER_REV });
  assert.equal(mismatch.code, "INVALID_RESPONSE");
});

test("network failures are reported and checked again next time", async (t) => {
  const hubFake = fakeHub();
  piper(hubFake, [{ key: "de_DE-thorsten-medium", lang: GERMAN }]);
  const card = `${HUB}/${PIPER_REPO}/resolve/${REV}/de/de_DE/thorsten/medium/MODEL_CARD`;
  const bytes = hubFake.files.get(card);
  hubFake.files.delete(card);
  const { api } = make(t, hubFake);
  const failed = await api.browseVoices({ query: "thorsten" });
  assert.equal(failed.success, false);
  hubFake.files.set(card, bytes);
  const res = await api.browseVoices({ query: "thorsten" });
  assert.deepEqual(
    res.files.map((f) => f.slot),
    ["de_DE-thorsten-medium"]
  );
  // A query that matches nothing is an empty list, not an error.
  const none = await api.browseVoices({ query: "klingon" });
  assert.deepEqual(none.files, []);
});

// ---- pagination ----

async function allPages(api, options) {
  const pages = [];
  let cursor;
  do {
    const res = await api.browseVoices({ ...options, cursor });
    assert.equal(res.success, true, res.error);
    pages.push(res);
    cursor = res.nextCursor;
  } while (cursor && pages.length < 20);
  return pages;
}

test("a query pages through every matching voice once, verified voices only", async (t) => {
  const hubFake = fakeHub();
  const voices = Array.from({ length: 30 }, (_, i) => ({
    key: `nl_NL-v${String(i).padStart(2, "0")}-medium`,
    lang: ["Dutch", "Nederlands", "Netherlands"],
    ...(i % 7 === 3 ? { card: "* License: CC BY-NC 4.0\n" } : {}),
  }));
  piper(hubFake, voices);
  const { api } = make(t, hubFake);
  const pages = await allPages(api, { query: "dutch" });
  assert.equal(pages.length, 3);
  assert.equal(pages.at(-1).nextCursor, undefined);
  const slots = pages.flatMap((p) => p.files.map((f) => f.slot));
  assert.deepEqual(
    slots,
    voices.filter((_, i) => i % 7 !== 3).map((v) => v.key),
    "Hub order kept, refused licenses left out, nothing repeated or lost"
  );
  assert.ok(pages.every((p) => p.revision === REV));
  // Each voice was checked exactly once across the pages.
  assert.equal(hubFake.requested.filter((u) => u.includes("/tree/")).length, 30);
});

test("a blank browse opens on curated voices, then pages the rest of voices.json", async (t) => {
  const hubFake = fakeHub();
  const voices = [
    { key: "de_DE-thorsten-medium", lang: GERMAN },
    { key: "de_DE-nc-medium", lang: GERMAN, card: "* License: CC BY-NC 4.0\n" },
    { key: "fr_FR-other-medium", lang: ["French", "Français", "France"] },
  ];
  piper(hubFake, voices);
  const { api } = make(t, hubFake);
  const pages = await allPages(api, {});
  assert.equal(pages.length, 2);
  assert.deepEqual(
    pages[0].files.map((f) => f.slot),
    CURATED_VOICES.map((v) => v.id)
  );
  assert.deepEqual(
    pages[1].files.map((f) => f.slot),
    ["de_DE-thorsten-medium", "fr_FR-other-medium"]
  );
});

test("voice cursors are bound to their query and keep the commit of the first page", async (t) => {
  const hubFake = fakeHub();
  const voices = Array.from({ length: 14 }, (_, i) => ({
    key: `nl_NL-v${String(i).padStart(2, "0")}-medium`,
    lang: ["Dutch", "Nederlands", "Netherlands"],
  }));
  piper(hubFake, voices, OTHER_REV);
  piper(hubFake, voices);
  // The default branch now points at another commit: page 2 still reads REV.
  const first = await make(t, hubFake).api.browseVoices({ query: "dutch" });
  const { api } = make(t, hubFake);
  hubFake.json.set(`${HUB}/api/models/${PIPER_REPO}?blobs=true`, {
    id: PIPER_REPO,
    sha: OTHER_REV,
    siblings: [],
  });
  hubFake.requested.length = 0;
  const second = await api.browseVoices({ query: "Dutch", cursor: first.nextCursor });
  assert.equal(second.success, true, second.error);
  assert.equal(second.revision, REV);
  assert.deepEqual(
    second.files.map((f) => f.slot),
    voices.slice(12).map((v) => v.key)
  );
  assert.ok(hubFake.requested.every((u) => !u.includes(OTHER_REV)));

  for (const bad of [
    { query: "german", cursor: first.nextCursor },
    { query: "dutch", cursor: `${first.nextCursor}x` },
    { query: "dutch", cursor: first.nextCursor.replace(/^./, "A") },
    { query: "dutch", cursor: "not-a-cursor" },
    { query: "dutch", revision: "main", cursor: first.nextCursor },
    { path: pathOf("nl_NL-v00-medium"), cursor: first.nextCursor },
  ])
    assert.equal((await api.browseVoices(bad)).code, "INVALID_CURSOR", JSON.stringify(bad));
});
