const test = require("node:test");
const assert = require("node:assert/strict");
const { installBrowserGlobals } = require("../lib/rendererTestHarness");

const { createQuitSave } = require("../../src/helpers/quitSave");

test("quitSave.leave enforces single-flight ownership across concurrent exit callers", async () => {
  let releaseDialog;
  const exits = [];
  const quitSave = createQuitSave({
    getPage: () => ({
      isVisible: () => true,
      isMinimized: () => false,
      webContents: {
        isCrashed: () => false,
        isLoadingMainFrame: () => false,
        executeJavaScript: async () => false,
      },
    }),
    canSave: () => true,
    showMessageBox: () => new Promise((resolve) => (releaseDialog = resolve)),
    t: (key) => key,
    onStay: () => {},
  });

  const installLeave = quitSave.leave(() => {
    exits.push("install");
    return "installed";
  });
  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(quitSave.needed(), true, "before-quit still sees quit as held while confirming");

    const duplicateQuit = await quitSave.leave(() => {
      exits.push("quit");
      return "quit";
    });
    assert.equal(duplicateQuit, false, "concurrent second leave does not race exit");
  } finally {
    releaseDialog?.({ response: 1 });
  }
  assert.equal(await installLeave, "installed");
  assert.deepEqual(exits, ["install"]);
});

test("quitSave.finish uses retryDetail copy instead of keep-open copy and tolerates non-Error rejections", async () => {
  const prompts = [];
  let attempt = 0;
  const quitSave = createQuitSave({
    getPage: () => ({
      isVisible: () => true,
      isMinimized: () => false,
      webContents: {
        isCrashed: () => false,
        isLoadingMainFrame: () => false,
        executeJavaScript: async () => {
          attempt += 1;
          if (attempt === 1) throw "string rejection";
          return true;
        },
      },
    }),
    canSave: () => true,
    showMessageBox: async (_win, options) => {
      prompts.push(options);
      return { response: 0 };
    },
    t: (key) => key,
    onStay: () => {},
  });

  await quitSave.finish(false);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].detail, "dialog.unsavedChanges.retryDetail");
  assert.deepEqual(prompts[0].buttons, ["common.retry", "dialog.unsavedChanges.quit"]);
});

test("holdsTranscript matches live epoch-ms against diarized relative seconds and respects multiplicity", async () => {
  const { holdsTranscript, labelledTranscriptHolds } =
    await import("../../src/helpers/meetingTranscriptPersistence.ts");

  const live = JSON.stringify([
    { text: "Hello there", source: "mic", timestamp: 1735000001000 },
    { text: "Yes", source: "system", timestamp: 1735000005000 },
    { text: "Yes", source: "system", timestamp: 1735000009000 },
  ]);
  const diarizedAll = JSON.stringify([
    { text: "Hello there", source: "mic", speaker: "Alice", timestamp: 1.2 },
    { text: "Yes", source: "system", speaker: "Bob", timestamp: 5.1 },
    { text: "Yes", source: "system", speaker: "Bob", timestamp: 9.0 },
  ]);
  const diarizedMissingOne = JSON.stringify([
    { text: "Hello there", source: "mic", speaker: "Alice", timestamp: 1.2 },
    { text: "Yes", source: "system", speaker: "Bob", timestamp: 5.1 },
  ]);

  assert.equal(holdsTranscript(diarizedAll, live), true);
  assert.equal(holdsTranscript(diarizedMissingOne, live), false);

  // Short utterances must not match as substrings inside longer words.
  const shortRecorded = JSON.stringify([
    { text: "no", source: "mic", timestamp: 1735000001000 },
    { text: "ok", source: "system", timestamp: 1735000002000 },
  ]);
  assert.equal(
    labelledTranscriptHolds([{ text: "another book was opened" }], shortRecorded),
    false
  );
  assert.equal(labelledTranscriptHolds([{ text: "no" }, { text: "ok" }], shortRecorded), true);
});

test("unsavedNoteWrites resets cleanly, normalizes clear_fields in lastSaved, and scopes retries", async (t) => {
  const notes = new Map([
    [1, { id: 1, title: "One", content: "orig", enhanced_content: null, deleted_at: null }],
    [2, { id: 2, title: "Two", content: "orig2", enhanced_content: null, deleted_at: null }],
  ]);
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        getNote: async (id) => notes.get(id) ?? null,
      },
    },
  });

  const mod = await import("../../src/lib/unsavedNoteWrites.ts");
  let resetFired = 0;
  const unregisterReset = mod.registerUnsavedWritesReset(() => {
    resetFired += 1;
  });
  const flushedTargets = [];
  mod.setNoteEditorFlush((noteId, reason) => {
    flushedTargets.push({ noteId, reason });
  });
  t.after(() => {
    unregisterReset();
    mod.setNoteEditorFlush(null);
    mod.resetUnsavedNoteWrites();
  });

  // Queue a failed write on note 1 and count actual send/retry invocations.
  let sendAttempts = 0;
  await mod.sendNoteWrite(
    { noteId: 1, updates: { content: "unsaved local" } },
    notes.get(1),
    async () => {
      sendAttempts += 1;
      return { result: { success: false }, kept: false, storedOnNote: false };
    },
    async () => false
  );
  assert.equal(sendAttempts, 1);
  assert.equal(mod.hasFailedNoteWrite(1), true);

  // Settling note 2 must not retry note 1 or report note 1's failure.
  assert.equal(await mod.settleLocalNoteSaves(2), false);
  assert.equal(sendAttempts, 1);
  assert.deepEqual(flushedTargets, [{ noteId: 2, reason: "sync" }]);

  // Settling note 1 retries note 1 once and reports true when the write still fails.
  assert.equal(await mod.settleLocalNoteSaves(1), true);
  assert.equal(sendAttempts, 2);

  // Clearing content then saving non-empty content must not retain stale clear_fields in lastSaved.
  mod.resetUnsavedNoteWrites();
  assert.equal(resetFired, 1);
  mod.recordNoteSaved(1, { title: "One", content: "", clear_fields: ["content"] });
  mod.recordNoteSaved(1, { title: "One", content: "Hello" });
  let copied = 0;
  await mod.sendNoteWrite(
    { noteId: 1, updates: { content: "Hello world" } },
    { title: "One", content: "Hello", enhanced_content: null },
    async () => ({ result: { success: false }, kept: false, storedOnNote: false }),
    async () => {
      copied += 1;
      return true;
    }
  );
  // Another device cleared content to "": changedSince must detect the change (not match stale "").
  notes.set(1, { id: 1, title: "One", content: "", enhanced_content: null, deleted_at: null });
  assert.equal(await mod.saveNoteEdits(), true);
  assert.equal(copied, 1, "stale clear_fields in lastSaved must not hide a remote clear");

  // Account switch reset clears unsaved writes and runs reset callbacks.
  mod.resetUnsavedNoteWrites();
  assert.equal(resetFired, 2);
  assert.equal(mod.hasFailedNoteWrite(1), false);
  assert.equal(await mod.saveNoteEdits(), true);
});
