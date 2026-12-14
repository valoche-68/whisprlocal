const test = require("node:test");
const assert = require("node:assert/strict");

// Stub electron's globalShortcut before hotkeyManager loads so slot
// registration can run outside Electron. Accelerators containing "BAD"
// simulate an OS-level conflict.
const registered = new Map();
require.cache[require.resolve("electron")] = {
  exports: {
    globalShortcut: {
      register(accelerator, callback) {
        if (accelerator.includes("BAD") || registered.has(accelerator)) return false;
        registered.set(accelerator, callback);
        return true;
      },
      unregister(accelerator) {
        registered.delete(accelerator);
      },
      isRegistered(accelerator) {
        return registered.has(accelerator);
      },
      unregisterAll() {
        registered.clear();
      },
    },
    BrowserWindow: class {},
  },
};

const HotkeyManager = require("../../src/helpers/hotkeyManager.js");

const noop = () => {};

test.beforeEach(() => registered.clear());

test("atomic registerSlot failure keeps the slot's previous working hotkeys", async () => {
  const mgr = new HotkeyManager();

  const first = await mgr.registerSlot("meeting", "F7", noop, { atomic: true });
  assert.equal(first.success, true);
  assert.deepEqual(mgr.getSlotHotkeys("meeting"), ["F7"]);
  assert.equal(registered.has("F7"), true);

  const second = await mgr.registerSlot("meeting", "F7,Control+BAD", noop, { atomic: true });
  assert.equal(second.success, false);
  assert.deepEqual(mgr.getSlotHotkeys("meeting"), ["F7"]);
  assert.equal(registered.has("F7"), true, "previous hotkey must stay registered after rollback");
});

test("non-atomic registerSlot keeps the working subset and reports failures", async () => {
  const mgr = new HotkeyManager();

  const result = await mgr.registerSlot("meeting", "F7,Control+BAD", noop);
  assert.equal(result.success, true);
  assert.deepEqual(result.hotkeys, ["F7"]);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].hotkey, "Control+BAD");
});

test("re-registering a slot replaces its previous accelerators", async () => {
  const mgr = new HotkeyManager();

  await mgr.registerSlot("meeting", "F7", noop, { atomic: true });
  const result = await mgr.registerSlot("meeting", "F6,F5", noop, { atomic: true });
  assert.equal(result.success, true);
  assert.deepEqual(mgr.getSlotHotkeys("meeting"), ["F6", "F5"]);
  assert.equal(registered.has("F7"), false, "old accelerator must be unregistered");
  assert.equal(registered.has("F6"), true);
  assert.equal(registered.has("F5"), true);
});

test("KDE registerSlot awaits unregisterSlot, prevents callback race, restores previous binding on conflict, and rejects intra-app conflicts", async () => {
  const mgr = new HotkeyManager();
  mgr.useKDE = true;
  const order = [];
  const callbacks = new Map();
  const registeredSlots = new Set();
  const conflictKeys = new Set(["Alt+Tab"]);

  mgr.kdeManager = {
    callbacks,
    registeredSlots,
    async unregisterKeybinding(slotName) {
      order.push(`unregister:start:${slotName}`);
      await new Promise((resolve) => setTimeout(resolve, 15));
      callbacks.delete(slotName);
      registeredSlots.delete(slotName);
      order.push(`unregister:end:${slotName}`);
      return true;
    },
    async registerKeybinding(hotkey, slotName, callback) {
      order.push(`register:${slotName}:${hotkey}`);
      if (conflictKeys.has(hotkey)) return "conflict";
      callbacks.set(slotName, callback);
      registeredSlots.add(slotName);
      return true;
    },
  };

  mgr.currentHotkey = "F8";
  const cb1 = () => "cb1";
  const cb2 = () => "cb2";

  // 1. Intra-app conflict with dictation (exact and modifier alias) is rejected before unregistering.
  const stealDictation = await mgr.registerSlot("voiceAgent", "F8", cb1, { atomic: true });
  assert.equal(stealDictation.success, false);
  assert.equal(stealDictation.reason, "slot_conflict");
  assert.equal(stealDictation.conflictSlot, "dictation");
  assert.deepEqual(order, []);

  // 2. Register initial binding on voiceAgent.
  const first = await mgr.registerSlot("voiceAgent", "F7", cb1, { atomic: true });
  assert.equal(first.success, true);
  assert.deepEqual(mgr.getSlotHotkeys("voiceAgent"), ["F7"]);
  assert.equal(callbacks.get("voiceAgent"), cb1);

  // 3. Re-registering awaits unregisterKeybinding so a slow unregister cannot wipe cb2.
  order.length = 0;
  const second = await mgr.registerSlot("voiceAgent", "F9", cb2, { atomic: true });
  assert.equal(second.success, true);
  assert.deepEqual(mgr.getSlotHotkeys("voiceAgent"), ["F9"]);
  assert.equal(callbacks.get("voiceAgent"), cb2);
  assert.deepEqual(order, [
    "unregister:start:voiceAgent",
    "unregister:end:voiceAgent",
    "register:voiceAgent:F9",
  ]);

  // 4. External KDE conflict with atomic: true restores previous F9 and cb2.
  order.length = 0;
  const failed = await mgr.registerSlot("voiceAgent", "Alt+Tab", () => "cb3", { atomic: true });
  assert.equal(failed.success, false);
  assert.deepEqual(mgr.getSlotHotkeys("voiceAgent"), ["F9"]);
  assert.equal(callbacks.get("voiceAgent"), cb2);
  assert.equal(registeredSlots.has("voiceAgent"), true);
  assert.deepEqual(order, [
    "unregister:start:voiceAgent",
    "unregister:end:voiceAgent",
    "register:voiceAgent:Alt+Tab",
    "register:voiceAgent:F9",
  ]);

  // 5. Modifier alias conflict on KDE (CommandOrControl+Shift+F9 vs Control+Shift+F9).
  assert.equal(
    (await mgr.registerSlot("readAloud", "CommandOrControl+Shift+F9", cb1)).success,
    true
  );
  const aliasConflict = await mgr.registerSlot("meeting", "Shift+Ctrl+F9", cb2);
  assert.equal(aliasConflict.success, false);
  assert.equal(aliasConflict.reason, "slot_conflict");
  assert.equal(aliasConflict.conflictSlot, "readAloud");
});

test("GNOME registerSlot checks slot conflicts, preserves callback on failure, and awaits unregisterSlot", async () => {
  const mgr = new HotkeyManager();
  mgr.useGnome = true;
  const registeredInGnome = [];
  const unregisteredInGnome = [];
  let meetingCb = null;

  mgr.gnomeManager = {
    registeredSlots: new Set(),
    setMeetingCallback(cb) {
      meetingCb = cb;
    },
    setVoiceAgentCallback() {},
    setTranslationCallback() {},
    setReadAloudCallback() {},
    async registerKeybinding(shortcut, slotName) {
      registeredInGnome.push({ shortcut, slotName });
      if (shortcut === "<Alt>b") return false;
      this.registeredSlots.add(slotName);
      return true;
    },
    async unregisterKeybinding(slotName) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      unregisteredInGnome.push(slotName);
      this.registeredSlots.delete(slotName);
      return true;
    },
  };

  mgr.currentHotkey = "Control+Shift+F9";

  // Conflict with dictation (different modifier alias + order) is caught before gsettings.
  const conflict = await mgr.registerSlot("meeting", "Shift+CommandOrControl+F9", () => "new");
  assert.equal(conflict.success, false);
  assert.equal(conflict.reason, "slot_conflict");
  assert.equal(conflict.conflictSlot, "dictation");
  assert.deepEqual(registeredInGnome, []);

  // Register F7, then fail registering Alt+B: previous slot & callback stay intact.
  const cb1 = () => "first";
  const cb2 = () => "second";
  assert.equal((await mgr.registerSlot("meeting", "F7", cb1)).success, true);
  assert.equal(meetingCb, cb1);

  const failed = await mgr.registerSlot("meeting", "Alt+B", cb2, { atomic: true });
  assert.equal(failed.success, false);
  assert.deepEqual(mgr.getSlotHotkeys("meeting"), ["F7"]);
  assert.equal(meetingCb, cb1);

  // unregisterSlot returns a Promise and waits for gnomeManager.unregisterKeybinding.
  const removal = mgr.unregisterSlot("meeting");
  assert.deepEqual(mgr.getSlotHotkeys("meeting"), ["F7"]);
  assert.equal(await removal, true);
  assert.deepEqual(unregisteredInGnome, ["meeting"]);
  assert.deepEqual(mgr.getSlotHotkeys("meeting"), []);
});

test("GNOME Hold updateHotkey cleans up a rejected key left in gsettings Tap", async () => {
  const mgr = new HotkeyManager();
  mgr.useGnome = true;
  mgr.activationMode = "push";
  mgr.currentHotkey = "F8";
  const unregistered = [];

  mgr.gnomeManager = {
    registeredSlots: new Set(),
    supportsPushToTalk: () => true,
    async registerPushToTalk() {
      // Simulate gnomeShortcut.js falling back to gsettings Tap for the rejected H2.
      this.registeredSlots.add("dictation");
      return false;
    },
    async unregisterKeybinding(slotName) {
      unregistered.push(slotName);
      this.registeredSlots.delete(slotName);
      return true;
    },
  };

  const result = await mgr.updateHotkey("F9", noop);
  assert.equal(result.success, false);
  assert.equal(mgr.currentHotkey, "F8");
  assert.deepEqual(unregistered, ["dictation"]);
  assert.equal(mgr.gnomeManager.registeredSlots.has("dictation"), false);
});

test("readAloud slot refuses broken X11 globalShortcut fallback on GNOME Wayland and blocks X11 conflicts", async (t) => {
  const prevSession = process.env.XDG_SESSION_TYPE;
  const origPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "linux", configurable: true });
  t.after(() => {
    Object.defineProperty(process, "platform", origPlatform);
    if (prevSession === undefined) delete process.env.XDG_SESSION_TYPE;
    else process.env.XDG_SESSION_TYPE = prevSession;
  });

  // GNOME Wayland without setReadAloudCallback must not silently register X11 globalShortcut.
  process.env.XDG_SESSION_TYPE = "wayland";
  const gnomeMgr = new HotkeyManager();
  gnomeMgr.useGnome = true;
  gnomeMgr.gnomeManager = {
    registeredSlots: new Set(),
    setMeetingCallback() {},
    setVoiceAgentCallback() {},
    setTranslationCallback() {},
    async registerKeybinding() {
      return true;
    },
  };
  const waylandRes = await gnomeMgr.registerSlot("readAloud", "CommandOrControl+Shift+F9", noop);
  assert.equal(waylandRes.success, false);
  assert.equal(registered.size, 0);

  // X11/non-DE tracks readAloud in slots so another slot cannot steal or unregister it.
  process.env.XDG_SESSION_TYPE = "x11";
  const x11Mgr = new HotkeyManager();
  const ok = await x11Mgr.registerSlot("readAloud", "CommandOrControl+Shift+F9", noop);
  assert.equal(ok.success, true);
  assert.equal(registered.has("CommandOrControl+Shift+F9"), true);

  const conflict = await x11Mgr.registerSlot("meeting", "Control+Shift+F9", noop);
  assert.equal(conflict.success, false);
  assert.equal(conflict.reason, "slot_conflict");
  assert.equal(conflict.conflictSlot, "readAloud");
  assert.equal(registered.has("CommandOrControl+Shift+F9"), true);
});
