const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const Sqlite = require("better-sqlite3");
const { ClassicLevel } = require("classic-level");
const { migrate } = require("../../src/local/profileMigration.cjs");
test("profile migration backs up before importing and excludes sessions and cloud credentials", async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "wl-profile-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const source = path.join(temp, "old"),
    target = path.join(temp, "new");
  await fs.mkdir(path.join(source, "Local Storage", "leveldb"), { recursive: true });
  const level = new ClassicLevel(path.join(source, "Local Storage", "leveldb"), {
    keyEncoding: "buffer",
    valueEncoding: "buffer",
  });
  await level.open();
  for (const [k, v] of Object.entries({
    whisperModel: "turbo",
    dictationKey: "Alt+R",
    whisperIdleTimeoutSeconds: "30",
    sessionToken: "private-session",
    openaiApiKey: "private-provider-key",
  }))
    await level.put(Buffer.from("_file://\x00\x01" + k), Buffer.from("\x01" + v));
  await level.close();
  const db = new Sqlite(path.join(source, "transcriptions.db"));
  db.exec(
    "CREATE TABLE notes(id INTEGER PRIMARY KEY, title TEXT, account_id TEXT, cloud_id TEXT, share_token TEXT); INSERT INTO notes VALUES(1,'Note locale','old-user','remote-id','old-share');"
  );
  db.close();
  await fs.writeFile(path.join(source, "Cookies"), "do not import");
  await fs.writeFile(
    path.join(source, ".env"),
    "LOCAL_WHISPER_MODEL=turbo\nDICTATION_KEY=Alt+R\nOPENAI_API_KEY=private-provider-key\n"
  );
  const recordedAt = new Date("2025-01-02T03:04:05Z");
  const audioFile = path.join("audio", "recording.wav");
  await fs.mkdir(path.join(source, "audio"));
  await fs.writeFile(path.join(source, audioFile), "audio fixture");
  await fs.utimes(path.join(source, audioFile), recordedAt, recordedAt);
  const result = await migrate({ source, target, backupRoot: path.join(temp, "backups") });
  assert.ok(await fs.stat(result.backup));
  assert.equal((await fs.stat(path.join(result.backup, audioFile))).mtimeMs, +recordedAt);
  assert.equal((await fs.stat(path.join(target, audioFile))).mtimeMs, +recordedAt);
  assert.equal((await fs.stat(result.backup)).mode & 0o077, 0);
  const prefs = JSON.parse(
    await fs.readFile(path.join(target, "renderer-preferences.json"), "utf8")
  );
  assert.equal(prefs.whisperModel, "turbo");
  assert.equal(prefs.whisperIdleTimeoutSeconds, "30");
  assert.equal(prefs.dictationKey, "Alt+R");
  assert.equal(prefs.sessionToken, undefined);
  assert.equal(prefs.openaiApiKey, undefined);
  await assert.rejects(fs.access(path.join(target, "Cookies")));
  const env = await fs.readFile(path.join(target, ".env"), "utf8");
  assert.match(env, /DICTATION_KEY/);
  assert.doesNotMatch(env, /OPENAI|private-provider/);
  const migrated = new Sqlite(path.join(target, "transcriptions.db"));
  assert.deepEqual(migrated.prepare("SELECT title,account_id,cloud_id FROM notes").get(), {
    title: "Note locale",
    account_id: null,
    cloud_id: null,
  });
  migrated.close();
  const original = new Sqlite(path.join(source, "transcriptions.db"));
  assert.equal(original.prepare("SELECT account_id FROM notes").get().account_id, "old-user");
  original.close();
  await assert.rejects(
    migrate({ source, target, backupRoot: path.join(temp, "backups") }),
    /already exists/
  );
});

test("migration preserves private space and colliding account/team folders without losing contents", () => {
  const { scrubDatabase } = require("../../src/local/profileMigration.cjs");
  const db = new Sqlite(":memory:");
  try {
    db.exec(`
   CREATE TABLE spaces(id INTEGER PRIMARY KEY,kind TEXT NOT NULL CHECK(kind IN ('private','team')),name TEXT NOT NULL,cloud_team_id TEXT);
   INSERT INTO spaces VALUES(11,'private','Personal',NULL),(22,'team','Team','remote-team');
   CREATE TABLE folders(id INTEGER PRIMARY KEY,name TEXT NOT NULL,space_id INTEGER REFERENCES spaces(id),account_id TEXT,deleted_at TEXT);
   CREATE UNIQUE INDEX idx_folders_space_legacy_name ON folders(space_id,name) WHERE deleted_at IS NULL AND account_id IS NULL;
   CREATE UNIQUE INDEX idx_folders_space_account_name ON folders(space_id,account_id,name) WHERE deleted_at IS NULL AND account_id IS NOT NULL;
   INSERT INTO folders VALUES(1,'Notes',11,'account-a',NULL),(2,'Notes',11,'account-b',NULL),(3,'Notes',22,'account-a',NULL),(4,'Notes (imported 2)',11,NULL,NULL);
   CREATE TABLE notes(id INTEGER PRIMARY KEY,title TEXT,folder_id INTEGER REFERENCES folders(id),space_id INTEGER REFERENCES spaces(id),account_id TEXT,cloud_create_attempted INTEGER NOT NULL DEFAULT 0);
   INSERT INTO notes VALUES(1,'First',1,11,'account-a',1),(2,'Second',2,11,'account-b',1),(3,'Team content',3,22,'account-a',0);
   CREATE TABLE agent_conversations(id INTEGER PRIMARY KEY,folder_id INTEGER REFERENCES folders(id),space_id INTEGER REFERENCES spaces(id),account_id TEXT);
   INSERT INTO agent_conversations VALUES(1,3,22,'account-a'),(2,NULL,11,'account-a'),(3,NULL,NULL,NULL);
  `);
    scrubDatabase(db);
    assert.equal(db.prepare("SELECT count(*) AS count FROM notes WHERE cloud_create_attempted != 0").get().count, 0);
    assert.deepEqual(db.prepare("SELECT id,kind FROM spaces").all(), [{ id: 11, kind: "private" }]);
    const folders = db.prepare("SELECT id,name,space_id,account_id FROM folders ORDER BY id").all();
    assert.equal(folders.length, 4);
    assert.equal(new Set(folders.map((row) => row.name)).size, 4);
    assert.ok(folders.every((row) => row.space_id === 11 && row.account_id === null));
    assert.equal(folders[3].name, "Notes (imported 2)");
    assert.deepEqual(
      db.prepare("SELECT id,title,folder_id,space_id,account_id FROM notes ORDER BY id").all(),
      [
        { id: 1, title: "First", folder_id: 1, space_id: 11, account_id: null },
        { id: 2, title: "Second", folder_id: 2, space_id: 11, account_id: null },
        { id: 3, title: "Team content", folder_id: 3, space_id: 11, account_id: null },
      ]
    );
    assert.deepEqual(db.prepare("SELECT id,space_id FROM agent_conversations ORDER BY id").all(), [
      { id: 1, space_id: 11 },
      { id: 2, space_id: 11 },
      { id: 3, space_id: null },
    ]);
    assert.deepEqual(db.pragma("foreign_key_check"), []);
  } finally {
    db.close();
  }
});

test("profile migration preserves v1.12 settings, skills, prewarm env, and survives initialize.js + settingsStore", async (t) => {
  const vm = require("node:vm");
  const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
  const { resolvePrewarmModel } = await import("../../src/helpers/localServerPolicy.js");
  const dotenv = require("dotenv");

  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "wl-profile-v112-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const source = path.join(temp, "old");
  const target = path.join(temp, "new");
  await fs.mkdir(path.join(source, "Local Storage", "leveldb"), { recursive: true });
  const level = new ClassicLevel(path.join(source, "Local Storage", "leveldb"), {
    keyEncoding: "buffer",
    valueEncoding: "buffer",
  });
  await level.open();
  for (const [k, v] of Object.entries({
    _providerSettingsMigrated: "1",
    meetingFollowsTranscription: "false",
    meetingFollowsReasoning: "false",
    uploadTranscriptionMigrated: "true",
    uploadSelfHostedMigrated: "true",
    _agentModeMigrated: "1",
    _promptsMigrated: "1",
    _llmScopeKeysMigrated: "1",
    _dictationAgentSeeded: "1",
    transcriptionMode: "self-hosted",
    useLocalWhisper: "false",
    remoteTranscriptionUrl: "http://stt.lan:8178/v1",
    remoteTranscriptionModel: "whisper-large-v3",
    whisperModel: "base",
    meetingTranscriptionMode: "local",
    meetingUseLocalWhisper: "true",
    meetingWhisperModel: "large-q5",
    meetingLocalTranscriptionProvider: "nvidia",
    meetingParakeetModel: "parakeet-tdt-0.6b-v3",
    uploadTranscriptionMode: "local",
    uploadUseLocalWhisper: "true",
    uploadWhisperModel: "medium",
    uploadLocalTranscriptionProvider: "cohere",
    uploadCohereModel: "cohere-transcribe-03-2026",
    defaultSummaryTemplateId: "tpl-custom-1",
    transcriptionModelByProvider: JSON.stringify({ "dictation:custom": "whisper-large-v3" }),
    reasoningModelByProvider: JSON.stringify({ "cleanup:qwen": "qwen3-4b" }),
    "customPrompt.cleanup": "Clean carefully.",
    "customPrompt.dictationAgent": "Be direct.",
    "customPrompt.translate": "Translate accurately.",
    "customPrompt.chatAgent": "Answer concisely.",
    sessionToken: "secret-session",
  })) {
    await level.put(Buffer.from("_file://\x00\x01" + k), Buffer.from("\x01" + v));
  }
  await level.close();

  // Skills on disk + versions + SQLite skills table with cloud sync columns.
  await fs.mkdir(path.join(source, "skills", "custom-helper"), { recursive: true });
  await fs.writeFile(
    path.join(source, "skills", "custom-helper", "SKILL.md"),
    "---\nname: custom-helper\ndescription: Local helper\n---\nHelp locally.\n"
  );
  await fs.mkdir(path.join(source, "skill-versions", "custom-helper", "1"), { recursive: true });
  await fs.writeFile(
    path.join(source, "skill-versions", "custom-helper", "1", "SKILL.md"),
    "---\nname: custom-helper\ndescription: Local helper v1\n---\nHelp v1.\n"
  );
  await fs.writeFile(
    path.join(source, "skill-versions", "custom-helper", "1.json"),
    JSON.stringify({ id: 1 })
  );
  const db = new Sqlite(path.join(source, "transcriptions.db"));
  db.exec(`
    CREATE TABLE skills(
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      enabled INTEGER NOT NULL DEFAULT 1,
      content_hash TEXT,
      cloud_id TEXT,
      synced_hash TEXT
    );
    INSERT INTO skills VALUES(1,'custom-helper',1,'abc123','cloud-skill-1','abc123');
  `);
  db.close();

  await fs.writeFile(
    path.join(source, ".env"),
    [
      "CLEANUP_PROVIDER=local",
      "LOCAL_CLEANUP_MODEL=qwen3-4b",
      "DICTATION_AGENT_PROVIDER=local",
      "LOCAL_DICTATION_AGENT_MODEL=qwen3-4b",
      "OPENAI_API_KEY=secret-cloud-key",
    ].join("\n") + "\n"
  );

  await migrate({ source, target, backupRoot: path.join(temp, "backups") });

  // Verify skills and skill-versions were copied and cloud columns scrubbed in SQLite.
  assert.match(
    await fs.readFile(path.join(target, "skills", "custom-helper", "SKILL.md"), "utf8"),
    /Help locally\./
  );
  assert.match(
    await fs.readFile(
      path.join(target, "skill-versions", "custom-helper", "1", "SKILL.md"),
      "utf8"
    ),
    /Help v1\./
  );
  const migratedDb = new Sqlite(path.join(target, "transcriptions.db"));
  t.after(() => migratedDb.close());
  assert.deepEqual(
    migratedDb.prepare("SELECT name, enabled, cloud_id, synced_hash FROM skills").get(),
    { name: "custom-helper", enabled: 1, cloud_id: null, synced_hash: null }
  );

  // Verify .env preserves prewarm provider variables and excludes cloud API keys.
  const migratedEnv = dotenv.parse(await fs.readFile(path.join(target, ".env"), "utf8"));
  assert.equal(migratedEnv.CLEANUP_PROVIDER, "local");
  assert.equal(migratedEnv.LOCAL_CLEANUP_MODEL, "qwen3-4b");
  assert.equal(migratedEnv.DICTATION_AGENT_PROVIDER, "local");
  assert.equal(migratedEnv.LOCAL_DICTATION_AGENT_MODEL, "qwen3-4b");
  assert.equal(migratedEnv.OPENAI_API_KEY, undefined);
  assert.equal(
    resolvePrewarmModel({
      cleanupProvider: migratedEnv.CLEANUP_PROVIDER,
      cleanupModel: migratedEnv.LOCAL_CLEANUP_MODEL,
      dictationAgentProvider: migratedEnv.DICTATION_AGENT_PROVIDER,
      dictationAgentModel: migratedEnv.LOCAL_DICTATION_AGENT_MODEL,
    }),
    "qwen3-4b"
  );

  // Run full startup chain: renderer-preferences.json -> initialize.js -> settingsStore.ts.
  const migratedPrefs = JSON.parse(
    await fs.readFile(path.join(target, "renderer-preferences.json"), "utf8")
  );
  assert.equal(migratedPrefs.sessionToken, undefined);

  const { storage } = installBrowserGlobals(t);
  let consumed = false;
  globalThis.window.electronAPI = {
    readMigrationPreferences: () => (consumed ? {} : migratedPrefs),
    consumeMigrationPreferences: () => {
      consumed = true;
    },
  };
  const initSource = await fs.readFile(
    path.join(__dirname, "../../src/local/initialize.js"),
    "utf8"
  );
  vm.runInNewContext(initSource, { URL, localStorage: storage, window: globalThis.window });
  assert.equal(consumed, true);

  const vite = await createRendererServer(t, { cachePrefix: "wl-migration-chain-" });
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const state = useSettingsStore.getState();

  assert.equal(state.transcriptionMode, "self-hosted");
  assert.equal(state.useLocalWhisper, false);
  assert.equal(state.remoteTranscriptionUrl, "http://stt.lan:8178/v1");
  assert.equal(state.whisperModel, "base");
  assert.equal(state.meetingTranscriptionMode, "local");
  assert.equal(state.meetingWhisperModel, "large-q5");
  assert.equal(state.meetingLocalTranscriptionProvider, "nvidia");
  assert.equal(state.meetingParakeetModel, "parakeet-tdt-0.6b-v3");
  assert.equal(state.uploadTranscriptionMode, "local");
  assert.equal(state.uploadUseLocalWhisper, true);
  assert.equal(state.uploadWhisperModel, "medium");
  assert.equal(state.uploadLocalTranscriptionProvider, "cohere");
  assert.equal(state.uploadCohereModel, "cohere-transcribe-03-2026");
  assert.equal(state.defaultSummaryTemplateId, "tpl-custom-1");
  assert.deepEqual(state.transcriptionModelByProvider, { "dictation:custom": "whisper-large-v3" });
  assert.deepEqual(state.reasoningModelByProvider, { "cleanup:qwen": "qwen3-4b" });
  assert.equal(state.customPrompts.cleanup, "Clean carefully.");
  assert.equal(state.customPrompts.dictationAgent, "Be direct.");
  assert.equal(state.customPrompts.translate, "Translate accurately.");
  assert.equal(state.customPrompts.chatAgent, "Answer concisely.");
});
