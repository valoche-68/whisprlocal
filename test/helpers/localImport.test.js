const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { EventEmitter } = require("node:events");
const AdmZip = require("adm-zip");
const { createDb } = require("./harness/db");
const { registerLocalImport } = require("../../src/helpers/importers/localImport.cjs");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "whisprlocal-import-"));
  const sender = new EventEmitter();
  t.after(() => {
    sender.emit("destroyed");
    fs.rmSync(root, { recursive: true, force: true });
  });
  const handlers = new Map();
  const result = { filePaths: [] };
  const events = [];
  const db = createDb(t);
  registerLocalImport({
    db,
    ipcMain: { handle: (name, callback) => handlers.set(name, callback) },
    BrowserWindow: { fromWebContents: () => null },
    dialog: { showOpenDialog: async () => result },
    onCommitted: (event) => events.push(event),
  });
  const select = (name, data) => {
    const file = path.join(root, name);
    fs.writeFileSync(file, data);
    result.filePaths.push(file);
    return file;
  };
  return {
    db,
    sender,
    result,
    root,
    events,
    select,
    preview: (source = "generic") => handlers.get("local-import-preview")({ sender }, source),
    commit: (token, owner = sender) =>
      handlers.get("local-import-commit")({ sender: owner }, token),
    cancel: (token) => handlers.get("local-import-cancel")({ sender }, token),
  };
}

test("selected files are previewed without writes, then imported once with dates and typed transcripts", async (t) => {
  const s = fixture(t);
  if (!s.db) return;
  const file = s.select(
    "data.json",
    JSON.stringify({
      notes: [{ title: "Mémo", content: "Café", date: "2025-01-19" }],
      snippets: [{ trigger: "salut", replacement: "Bonjour !" }],
      dictionary: ["École", "école"],
    })
  );
  s.select("meeting.srt", "1\n00:00:01,000 --> 00:00:02,000\nMarie: Bonjour.\n");
  const p = await s.preview();
  assert.equal(p.notes, 2);
  assert.equal(p.snippets, 1);
  assert.equal(p.dictionary, 1);
  assert.equal(s.db.getDictionary().length, 0);
  assert.equal(s.db.getSnippets().length, 0);
  assert.ok(!JSON.stringify(p).includes(s.root));
  assert.equal(s.commit(p.token, new EventEmitter()).error, "expired");
  const backup = fs.readFileSync(file);
  fs.writeFileSync(file, '["changed after preview"]');
  const done = s.commit(p.token);
  assert.equal(done.notes, 2);
  assert.equal(done.folderIds.length, 1);
  assert.deepEqual(s.db.getDictionary(), ["École"]);
  assert.deepEqual(s.db.getSnippets(), [{ trigger: "salut", replacement: "Bonjour !" }]);
  const rows = s.db.db
    .prepare("SELECT title,content,note_type,transcript,created_at FROM notes ORDER BY id")
    .all();
  assert.equal(rows[0].note_type, "personal");
  assert.equal(rows[0].content, "Café");
  assert.equal(rows[0].created_at, "2025-01-19 00:00:00");
  assert.equal(rows[1].note_type, "meeting");
  assert.equal(JSON.parse(rows[1].transcript)[0].speakerName, "Marie");
  assert.equal(s.commit(p.token).error, "expired");
  fs.writeFileSync(file, backup);
  const next = await s.preview();
  assert.equal(next.skipped, 4);
  assert.equal(next.notes + next.dictionary + next.snippets, 0);
  assert.equal(s.events.length, 1);
});

test("cancel, renderer destruction and owner changes invalidate a pending import", async (t) => {
  const s = fixture(t);
  if (!s.db) return;
  s.select("terms.txt", "bonjour");
  const a = await s.preview();
  s.cancel(a.token);
  assert.equal(s.commit(a.token).error, "expired");
  const b = await s.preview();
  s.sender.emit("destroyed");
  assert.equal(s.commit(b.token).error, "expired");
  const c = await s.preview();
  s.db.activeAccountId = "other";
  assert.equal(s.commit(c.token).error, "expired");
  assert.equal(s.db.getDictionary().length, 0);
});

test("a new snippet entered during preview wins and a failed note rolls back dictionary edits", async (t) => {
  const s = fixture(t);
  if (!s.db) return;
  s.select("bundle.txt", "new word\nSIG\timported");
  s.select("note.md", "# Note\n\nBody");
  const first = await s.preview();
  s.db.setSnippets([{ trigger: "sig", replacement: "mine" }]);
  const broken = t.mock.method(s.db, "importNotes", () => ({ imported: 0, errors: [{}] }));
  assert.equal(s.commit(first.token).error, "failed");
  assert.deepEqual(s.db.getDictionary(), []);
  broken.mock.restore();
  const second = await s.preview();
  assert.equal(second.snippets, 0);
  assert.equal(s.commit(second.token).notes, 1);
  assert.deepEqual(s.db.getSnippets(), [{ trigger: "sig", replacement: "mine" }]);
});

test("ZIP imports read only the selected archive, reject directories and enforce decompressed byte limits", async (t) => {
  const s = fixture(t);
  if (!s.db) return;
  const archive = new AdmZip();
  archive.addFile("notes/a.md", Buffer.from("# A\n\nBody"));
  archive.addFile(".obsidian/ignore.md", Buffer.from("do not import"));
  s.select("notes.zip", archive.toBuffer());
  const p = await s.preview("markdown-folder");
  assert.equal(p.notes, 1);
  const done = s.commit(p.token);
  assert.equal(done.notes, 1);
  const child = s.db.getFolders().find((item) => item.name === "notes");
  assert.ok(child.parent_folder_id);
  assert.equal(s.db.db.prepare("SELECT folder_id FROM notes").get().folder_id, child.id);
  const { readZipEntries } = await import("../../src/helpers/importers/shared/zip.js");
  await assert.rejects(readZipEntries(archive.toBuffer(), { maxBytes: 3 }), {
    code: "FILE_TOO_LARGE",
  });
  s.result.filePaths = [s.root];
  assert.equal((await s.preview()).error, "failed");
  assert.equal((await s.preview("../invalid")).error, "failed");
  s.result.canceled = true;
  assert.equal((await s.preview()).canceled, true);
});

test("every advertised file adapter accepts an offline sample via the registry", async (t) => {
  const { IMPORT_FORMATS } = await import("../../src/helpers/importers/catalog.js");
  const { runImporterForPaths } = await import("../../src/helpers/importers/registry.js");
  const doc = new AdmZip();
  doc.addFile(
    "word/document.xml",
    Buffer.from(
      "<w:document><w:p><w:r><w:t/><w:t>Bonjour &amp; salut</w:t></w:r></w:p></w:document>"
    )
  );
  const samples = {
    generic: ["terms.txt", "Exemple", "dictionary"],
    "markdown-folder": ["memo.md", "Mémo", "notes"],
    notion: ["Notion.md", "# Titre\n\nUne note.", "notes"],
    "google-keep": [
      "Keep.json",
      JSON.stringify({ title: "Essai", textContent: "Ceci est une note." }),
      "notes",
    ],
    "google-docs": ["Docs.docx", doc.toBuffer(), "notes"],
    gboard: ["dict.tsv", "# Gboard Dictionary version:1\nslt\tsalut\tfr-FR\n", "snippets"],
    "wispr-flow": ["dict.csv", "word\nÉtude\n", "dictionary"],
    macwhisper: ["mw.json", JSON.stringify({ text: "Bonjour." }), "notes"],
    "apple-notes": ["apple.html", "<p>Message</p>", "notes"],
    fireflies: [
      "meeting.json",
      JSON.stringify({ title: "Point", sentences: [{ text: "Bonjour.", start_time: 1 }] }),
      "notes",
    ],
    otter: ["otter.txt", "Marie  00:01\nBonjour à tous.", "notes"],
  };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "whisprlocal-formats-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const { id, extensions } of IMPORT_FORMATS) {
    const [name, content, field] = samples[id];
    assert.ok(extensions.includes(path.extname(name).slice(1)), id);
    const input = path.join(root, name);
    fs.writeFileSync(input, content);
    const result = await runImporterForPaths(id, [input]);
    assert.equal(result[field].length, 1, id);
    if (id === "google-docs") assert.equal(result.notes[0].content, "Bonjour & salut");
  }
});
