const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createDb } = require("./harness/db");
const AudioStorageManager = require("../../src/helpers/audioStorage");

for (const mode of ["history", "retention"]) {
  test(`${mode} deletes recordings in one pass and retries failed rows`, (t) => {
    const database = createDb(t);
    if (!database) return;
    const audio = new AudioStorageManager();
    const insert = database.db.prepare(
      "INSERT INTO transcriptions (id, text, created_at, has_audio) VALUES (?, 'test', datetime('now', '-7 days'), 1)"
    );
    for (const id of [1, 2, 3]) insert.run(id);
    const file = (name) => path.join(audio.audioDir, name);
    fs.writeFileSync(file("1.webm"), "legacy");
    fs.writeFileSync(file("OpenWhispr-1.webm"), "second copy");
    fs.writeFileSync(file("11.webm"), "unrelated");
    // A directory cannot be unlinked, even on a runner with elevated privileges.
    fs.mkdirSync(file("OpenWhispr-2.webm"));
    let scans = 0;
    const read = fs.readdirSync;
    t.mock.method(fs, "readdirSync", (dir, ...args) => {
      if (dir === audio.audioDir) scans++;
      return read(dir, ...args);
    });
    const remove = (ids) => audio.deleteAudioForTranscriptions(ids);
    const sweep = () =>
      mode === "history"
        ? database.clearTranscriptions(remove)
        : database.deleteTranscriptionsExpiredBefore(2, remove);
    const result = sweep();
    assert.equal(scans, 1);
    assert.deepEqual(result.ids, [1, 3]);
    if (mode === "history") assert.equal(result.success, false);
    assert.equal(database.getTranscriptionById(1), null);
    assert.equal(database.getTranscriptionById(2).has_audio, 1);
    assert.deepEqual(read(audio.audioDir).sort(), ["11.webm", "OpenWhispr-2.webm"]);
    fs.rmdirSync(file("OpenWhispr-2.webm"));
    fs.writeFileSync(file("OpenWhispr-2.webm"), "retry");
    const retry = sweep();
    assert.deepEqual(retry.ids, [2]);
    if (mode === "history") assert.equal(retry.success, true);
    assert.deepEqual(read(audio.audioDir), ["11.webm"]);
    assert.equal(database.getTranscriptionById(2), null);
  });

  test(`${mode} still clears text and counters when the audio directory cannot be read`, (t) => {
    const database = createDb(t);
    if (!database) return;
    const audio = new AudioStorageManager();
    const directory = audio.audioDir;
    database.db.exec(`
      INSERT INTO transcriptions (id, text, created_at, has_audio) VALUES
        (1, 'text only', datetime('now', '-7 days'), 0),
        (2, 'recorded', datetime('now', '-7 days'), 1);
      INSERT INTO analytics_events (event_id, occurred_at, local_date, word_count, mode, created_at)
        VALUES ('expired', datetime('now', '-7 days'), date('now', '-7 days'), 1, 'local',
                datetime('now', '-7 days'));
    `);
    const recording = audio.saveAudio(2, Buffer.from("retry")).path;
    const remove = (ids) => audio.deleteAudioForTranscriptions(ids);
    const sweep = () =>
      mode === "history"
        ? database.clearTranscriptions(remove)
        : database.deleteTranscriptionsExpiredBefore(2, remove);

    // ENOTDIR works even if the runner can bypass directory permissions.
    audio.audioDir = recording;
    const result = sweep();
    assert.deepEqual(result.ids, [1]);
    if (mode === "history") assert.equal(result.success, false);
    else assert.equal(result.analyticsPurged, 1);
    assert.equal(database.getTranscriptionById(1), null);
    assert.equal(database.getTranscriptionById(2).has_audio, 1);
    assert.equal(database.db.prepare("SELECT count(*) AS n FROM analytics_events").get().n, 0);
    assert.equal(fs.existsSync(recording), true);

    audio.audioDir = directory;
    const retry = sweep();
    assert.deepEqual(retry.ids, [2]);
    if (mode === "history") assert.equal(retry.success, true);
    assert.equal(database.getTranscriptionById(2), null);
    assert.equal(fs.existsSync(recording), false);
  });
}

test("clearing recordings counts successful deletions and skips excluded accounts", (t) => {
  const database = createDb(t);
  if (!database) return;
  const audio = new AudioStorageManager();
  for (const id of [1, 2, 3]) audio.saveAudio(id, Buffer.from("audio"));
  fs.mkdirSync(path.join(audio.audioDir, "2.webm"));
  const result = audio.deleteAllAudio({ exceptTranscriptionIds: [3] });
  assert.deepEqual(result, { deleted: 2, failedIds: ["2"] });
  assert.deepEqual(fs.readdirSync(audio.audioDir).sort(), ["2.webm", "OpenWhispr-3.webm"]);
  assert.equal(audio.deleteAudio(2).success, false);
  audio.audioDir = path.join(audio.audioDir, "OpenWhispr-3.webm");
  assert.throws(() => audio.deleteAllAudio(), { code: "ENOTDIR" });
  assert.throws(() => audio.getStorageUsage(), { code: "ENOTDIR" });
  assert.equal(audio.deleteAudio(3).success, false);
});

test("audio retention keeps the recording available until its last copy expires", (t) => {
  const database = createDb(t);
  if (!database) return;
  const audio = new AudioStorageManager();
  database.db
    .prepare("INSERT INTO transcriptions (id, text, has_audio) VALUES (7, 'test', 1)")
    .run();
  const legacy = path.join(audio.audioDir, "7.webm");
  fs.writeFileSync(legacy, "old");
  fs.utimesSync(legacy, 0, 0);
  audio.saveAudio(7, Buffer.from("new"));
  assert.deepEqual(audio.cleanupExpiredAudio(1, database), { deleted: 1, kept: 1 });
  assert.equal(database.getTranscriptionById(7).has_audio, 1);
  fs.utimesSync(audio.getAudioPath(7), 0, 0);
  assert.deepEqual(audio.cleanupExpiredAudio(1, database), { deleted: 1, kept: 0 });
  assert.equal(database.getTranscriptionById(7).has_audio, 0);
});
