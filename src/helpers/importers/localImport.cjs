const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { Worker } = require("node:worker_threads");

function parseFiles(source, paths) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, "parseWorker.cjs"), {
      workerData: { source, paths },
      resourceLimits: { maxOldGenerationSizeMb: 384 },
    });
    const timer = setTimeout(() => {
      void worker.terminate();
      reject(new Error("Import timed out"));
    }, 45000);
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", () => {
      clearTimeout(timer);
      reject(new Error("Import worker exited without a result"));
    });
  });
}

function plan(db, bundle, { planDragonImport, normalizeSnippetKey }) {
  const dictionary = planDragonImport(bundle.dictionary, db.getDictionary()).add;
  const existing = new Set(db.getSnippets().map(({ trigger }) => normalizeSnippetKey(trigger)));
  const snippets = bundle.snippets.filter(
    ({ trigger }) => !existing.has(normalizeSnippetKey(trigger))
  );
  const stored = new Set(db.getImportedClientNoteIds(bundle.notes));
  const notes = bundle.notes.filter(({ clientNoteId }) => !stored.has(clientNoteId));
  return { dictionary, snippets, notes, folderName: bundle.folderName || "Imported" };
}

function size(bundle) {
  return bundle.dictionary.length + bundle.snippets.length + bundle.notes.length;
}

function counts(bundle, total) {
  return {
    dictionary: bundle.dictionary.length,
    snippets: bundle.snippets.length,
    notes: bundle.notes.length,
    skipped: total - size(bundle),
  };
}

// Keep the existing Granola insert path and original dates. Only rows
// returned by this transaction can be assigned to an imported subfolder.
function insertNotes(db, fresh) {
  const folderIds = new Set();
  if (!fresh.notes.length) return [];
  const spaceId = db.getPrivateSpaceId();
  const folders = db.getFolders(spaceId);
  const children = new Map(
    folders.map((folder) => [folder.parent_folder_id + "|" + folder.name, folder.id])
  );
  const assign = db.db.prepare(
    "UPDATE notes SET folder_id = ? WHERE id = ? AND folder_id = ? AND space_id = ?"
  );
  const groups = Map.groupBy(fresh.notes, (row) => row.folderName || fresh.folderName);
  for (const [folderName, group] of groups) {
    for (const [noteType, rows] of Map.groupBy(group, (row) => row.noteType ?? "personal")) {
      const root = folders.some((item) => item.name === folderName && item.parent_folder_id != null)
        ? folderName + " (Imported)"
        : folderName;
      const result = db.importNotes(rows, { noteType, folderName: root });
      if (result.imported !== rows.length || result.errors.length || result.folderId == null)
        throw new Error("Note write failed");
      folderIds.add(result.folderId);
      rows.forEach((row, i) => {
        if (!row.subfolderName) return;
        const key = result.folderId + "|" + row.subfolderName;
        if (!children.has(key)) {
          for (const name of [
            row.subfolderName,
            Array.from(root + " - " + row.subfolderName)
              .slice(0, 100)
              .join(""),
          ]) {
            const id =
              children.get(result.folderId + "|" + name) ??
              db.createFolder(name, spaceId, result.folderId)?.folder?.id;
            if (id != null) {
              children.set(key, id);
              break;
            }
          }
        }
        const id = children.get(key);
        if (id != null) {
          assign.run(id, result.noteIds[i], result.folderId, spaceId);
          folderIds.add(id);
        }
      });
    }
  }
  return [...folderIds];
}

// Recheck only previously previewed additions. Deleting a duplicate while
// the dialog is open must not resurrect it on confirmation.
function commit(db, pending) {
  return db.db.transaction(() => {
    const fresh = plan(db, pending.additions, pending.utils);
    if (fresh.dictionary.length) {
      const result = db.applyDictionaryChanges({ add: fresh.dictionary });
      if (result.added !== fresh.dictionary.length) throw new Error("Dictionary write failed");
    }
    if (fresh.snippets.length) {
      const previous = db.getSnippets();
      db.setSnippets([...previous, ...fresh.snippets]);
      const saved = new Map(db.getSnippets().map((row) => [row.trigger, row.replacement]));
      for (const { trigger, replacement } of [...previous, ...fresh.snippets]) {
        if (saved.get(trigger) !== replacement) throw new Error("Snippet write failed");
      }
    }
    return { ...counts(fresh, pending.total), folderIds: insertNotes(db, fresh) };
  })();
}

function registerLocalImport({ ipcMain, dialog, BrowserWindow, db, onCommitted }) {
  const sessions = new WeakMap();
  function clear(sender, session) {
    if (!session || sessions.get(sender) !== session) return;
    sessions.delete(sender);
    clearTimeout(session.timer);
    sender.off("destroyed", session.dispose);
  }
  ipcMain.handle("local-import-preview", async ({ sender }, source) => {
    if (sessions.has(sender)) return { error: "failed" };
    const session = { owner: db.activeAccountId, token: randomUUID() };
    session.dispose = () => clear(sender, session);
    sessions.set(sender, session);
    sender.once("destroyed", session.dispose);
    try {
      const [{ IMPORT_FORMATS }, { planDragonImport }, { normalizeSnippetKey }] = await Promise.all(
        [import("./catalog.js"), import("../dragonImport.js"), import("./shared/sanitize.js")]
      );
      const format = IMPORT_FORMATS.find(({ id }) => id === source);
      if (!format) return { error: "failed" };
      const options = {
        properties: ["openFile", "multiSelections"],
        filters: [
          {
            name: format.name || "CSV / JSON / TXT / YAML / Markdown / SRT / VTT / PLIST / ZIP",
            extensions: format.extensions,
          },
        ],
      };
      const parent = BrowserWindow.fromWebContents(sender);
      const selection = parent
        ? await dialog.showOpenDialog(parent, options)
        : await dialog.showOpenDialog(options);
      if (selection.canceled || !selection.filePaths.length) return { canceled: true };
      if (selection.filePaths.length > 5000) return { error: "limit" };
      if (sessions.get(sender) !== session) return { error: "expired" };
      const { bundle, error } = await parseFiles(source, selection.filePaths);
      if (!bundle) return { error };
      if (sessions.get(sender) !== session || db.activeAccountId !== session.owner)
        return { error: "expired" };
      session.utils = { planDragonImport, normalizeSnippetKey };
      session.total = size(bundle);
      const additions = plan(db, bundle, session.utils);
      session.additions = additions;
      session.timer = setTimeout(session.dispose, 5 * 60 * 1000);
      session.timer.unref();
      return {
        token: session.token,
        ...counts(additions, session.total),
        warnings: bundle.warnings.length,
        samples: [
          ...additions.notes.slice(0, 3).map((row) => row.title),
          ...additions.dictionary.slice(0, 3),
          ...additions.snippets.slice(0, 3).map((row) => row.trigger + " → " + row.replacement),
        ].map((text) => text.slice(0, 180)),
      };
    } catch {
      return { error: "failed" };
    } finally {
      if (!session.timer) clear(sender, session);
    }
  });

  ipcMain.handle("local-import-cancel", ({ sender }, token) => {
    const session = sessions.get(sender);
    if (session?.token === token) clear(sender, session);
  });

  ipcMain.handle("local-import-commit", ({ sender }, token) => {
    const session = sessions.get(sender);
    if (!session?.additions || session.token !== token) return { error: "expired" };
    clear(sender, session);
    if (db.activeAccountId !== session.owner) return { error: "expired" };
    try {
      const result = commit(db, session);
      setImmediate(() => {
        if (session.owner === db.activeAccountId) onCommitted(result);
      });
      return result;
    } catch {
      return { error: "failed" };
    }
  });
}

module.exports = { registerLocalImport };
