const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

const KDEShortcutManager = require("../../src/helpers/kdeShortcut");

test("modifier-only KDE shortcuts are rejected for push-to-talk on Wayland", async () => {
  const previousSessionType = process.env.XDG_SESSION_TYPE;
  process.env.XDG_SESSION_TYPE = "wayland";
  const component = new EventEmitter();
  const manager = new KDEShortcutManager();
  manager.bus = {
    invoke(_message, callback) {
      callback(null, []);
    },
    getService() {
      return {
        getInterface(_path, _interface, callback) {
          callback(null, component);
        },
      };
    },
  };
  manager.kglobalaccel = {
    unRegister(_actionId, callback) {
      callback(null);
    },
    doRegister(_actionId, callback) {
      callback(null);
    },
    setShortcut(_actionId, keys, _flags, callback) {
      callback(null, keys);
    },
  };

  try {
    assert.equal(
      await manager.registerKeybinding("Control+Super", "dictation", () => undefined, true),
      "modifier-only"
    );
  } finally {
    if (previousSessionType === undefined) delete process.env.XDG_SESSION_TYPE;
    else process.env.XDG_SESSION_TYPE = previousSessionType;
  }
});

test("KDE release events use the same friendly-name fallback as press events", async () => {
  const component = new EventEmitter();
  const phases = [];
  const manager = new KDEShortcutManager();
  manager.bus = {
    getService() {
      return {
        getInterface(_path, _interface, callback) {
          callback(null, component);
        },
      };
    },
  };
  manager.registeredSlots.add("dictation");
  manager.callbacks.set("dictation", (_hotkey, phase) => phases.push(phase));

  assert.equal(await manager._listenForComponent(), true);
  component.emit("globalShortcutReleased", "openwhispr", "OpenWhispr dictation");
  assert.deepEqual(phases, ["up"]);
});

test("KDE registerKeybinding rejects intra-component conflicts with another slot but allows same-slot re-registration", async () => {
  const component = new EventEmitter();
  const manager = new KDEShortcutManager();
  manager.bus = {
    invoke(_message, callback) {
      callback(null, [["openwhispr", "dictation", "OpenWhispr", "OpenWhispr dictation"]]);
    },
    getService() {
      return {
        getInterface(_path, _interface, callback) {
          callback(null, component);
        },
      };
    },
  };
  let setShortcutCalls = 0;
  manager.kglobalaccel = {
    unRegister(_actionId, callback) {
      callback(null);
    },
    doRegister(_actionId, callback) {
      callback(null);
    },
    setShortcut(_actionId, keys, _flags, callback) {
      setShortcutCalls += 1;
      callback(null, keys);
    },
  };

  assert.equal(
    await manager.registerKeybinding("F8", "voiceAgent", () => undefined, false),
    "conflict"
  );
  assert.equal(setShortcutCalls, 0, "conflicting slot must not overwrite KGlobalAccel");

  assert.equal(
    await manager.registerKeybinding("F8", "dictation", () => undefined, false),
    true,
    "re-registering the owning slot on the same key must succeed"
  );
  assert.equal(setShortcutCalls, 1);
});

test("a late KDE unregisterKeybinding does not wipe a newer registerKeybinding callback", async () => {
  const component = new EventEmitter();
  const manager = new KDEShortcutManager();
  const pendingUnregisters = [];
  manager.bus = {
    invoke(_message, callback) {
      callback(null, []);
    },
    getService() {
      return {
        getInterface(_path, _interface, callback) {
          callback(null, component);
        },
      };
    },
  };
  manager.kglobalaccel = {
    unRegister(actionId, callback) {
      if (pendingUnregisters.length === 0) {
        pendingUnregisters.push(() => callback(null));
        return;
      }
      callback(null);
    },
    doRegister(_actionId, callback) {
      callback(null);
    },
    setShortcut(_actionId, keys, _flags, callback) {
      callback(null, keys);
    },
  };

  const oldCb = () => "old";
  const newCb = () => "new";
  manager.callbacks.set("voiceAgent", oldCb);
  manager.registeredSlots.add("voiceAgent");

  const slowUnregister = manager.unregisterKeybinding("voiceAgent");
  const registered = await manager.registerKeybinding("F9", "voiceAgent", newCb, false);
  assert.equal(registered, true);
  assert.equal(manager.callbacks.get("voiceAgent"), newCb);

  // Now finish the earlier slow unregister; it must not clobber the newer callback.
  pendingUnregisters[0]();
  await slowUnregister;

  assert.equal(manager.callbacks.get("voiceAgent"), newCb);
  assert.equal(manager.registeredSlots.has("voiceAgent"), true);
});
