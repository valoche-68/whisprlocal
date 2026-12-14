const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

async function setupAccessibility(
  t,
  {
    initialConfig = null,
    captureMonitorImpl = null,
    loadWindowContentImpl = null,
    hotkeyManager = null,
    useRealHotkeyManager = false,
    platform = "linux",
  } = {}
) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "wl-a11y-tray-hk-"));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  if (initialConfig) {
    fs.writeFileSync(path.join(userData, "accessibility.json"), JSON.stringify(initialConfig));
  }

  const origPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  t.after(() => Object.defineProperty(process, "platform", origPlatform));

  const accessibilityPath = require.resolve("../../src/local/accessibility.cjs");
  const hotkeyManagerPath = require.resolve("../../src/helpers/hotkeyManager.js");
  const trayPath = require.resolve("../../src/helpers/tray.js");
  delete require.cache[accessibilityPath];
  delete require.cache[hotkeyManagerPath];
  delete require.cache[trayPath];

  const ipcHandlers = new Map();
  const globalShortcuts = new Map();
  const notifications = [];
  const overlays = [];

  class FakeBrowserWindow {
    static getAllWindows() {
      return [];
    }
    constructor() {
      this._destroyed = false;
      this.webContents = {
        isDestroyed: () => this._destroyed,
        send: () => {},
        setWindowOpenHandler: () => {},
        on: () => {},
      };
      overlays.push(this);
    }
    isDestroyed() {
      return this._destroyed;
    }
    destroy() {
      this._destroyed = true;
    }
    once() {}
    getSize() {
      return [600, 160];
    }
    getPosition() {
      return [0, 0];
    }
    setShape() {}
    showInactive() {}
  }

  class FakeNotification {
    static isSupported() {
      return true;
    }
    constructor(opts) {
      this.opts = opts;
    }
    show() {
      notifications.push(this.opts);
    }
  }

  class FakeWhisperManager {
    constructor() {
      this.serverManager = { isAvailable: () => true, setIdleTimeoutSeconds: () => {} };
    }
    setGpuBinaryManagers() {}
    getModelsDir() {
      return userData;
    }
    isModelDownloaded() {
      return true;
    }
    async stopServer() {}
    async transcribeLocalWhisper() {
      return { success: true, text: "hello" };
    }
  }

  class FakeLlamaServer {
    async start() {}
    async inference() {
      return "ok";
    }
    cancelInference() {}
    async stop() {}
  }

  const fakeElectron = {
    app: { getPath: () => userData },
    BrowserWindow: FakeBrowserWindow,
    Notification: FakeNotification,
    Tray: class {},
    Menu: {},
    nativeImage: {},
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    globalShortcut: {
      register(accel, cb) {
        if (globalShortcuts.has(accel)) return false;
        globalShortcuts.set(accel, cb);
        return true;
      },
      unregister(accel) {
        globalShortcuts.delete(accel);
      },
      isRegistered(accel) {
        return globalShortcuts.has(accel);
      },
      unregisterAll() {
        globalShortcuts.clear();
      },
    },
    ipcMain: {
      handle: (channel, fn) => ipcHandlers.set(channel, fn),
      removeHandler: (channel) => ipcHandlers.delete(channel),
      on: () => {},
      removeListener: () => {},
    },
    screen: {
      getCursorScreenPoint: () => ({ x: 0, y: 0 }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 720 } }),
    },
  };

  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "electron") return fakeElectron;
    if (request === "../helpers/whisper") return FakeWhisperManager;
    if (request === "../helpers/llamaServer") return FakeLlamaServer;
    if (request === "../helpers/modelManagerBridge") {
      return {
        default: {
          modelsDir: userData,
          ensureInitialized: () => {},
          findModelById: () => null,
          checkModelValid: async () => true,
        },
      };
    }
    if (request === "./liveAudio.cjs") {
      return {
        listMonitors: async () => ["default.monitor"],
        captureMonitor:
          captureMonitorImpl ||
          (async () => {
            return async () => {};
          }),
      };
    }
    if (request === "./accessibilityModels.cjs") {
      return {
        createAccessibilityModels: () => ({
          listVoices: async () => ({ ok: true, installed: [], available: [] }),
          detectPiper: async () => ({ ok: true }),
          dispose: async () => {},
        }),
      };
    }
    if (request === "../helpers/ipcSender") {
      return { isFromWindow: (event, win) => Boolean(win && event.window === win) };
    }
    if (request === "../helpers/dragManager") {
      return class {
        async stopWindowDrag() {}
      };
    }
    if (request === "../helpers/windowConfig") {
      return { WindowPositionUtil: { clampToWorkArea: (b) => b } };
    }
    if (request === "../helpers/plasmaWorkAreas") return { plasmaWorkAreas: { resolve: (d) => d } };
    if (request === "../helpers/debugLogger" || request === "./debugLogger") {
      return { log: () => {}, warn: () => {}, info: () => {}, debug: () => {}, error: () => {} };
    }
    if (request === "./dockManager") return {};
    if (request === "./i18nMain") return { i18nMain: { t: (key) => key } };
    return origLoad.call(this, request, parent, isMain);
  };

  let dispose;
  let trayManager;
  let realHotkeyManager;
  let accessibility;
  const controlPanelWindow = {
    isDestroyed: () => false,
    webContents: { isDestroyed: () => false, send: () => {} },
  };
  try {
    const TrayManager = require(trayPath);
    trayManager = new TrayManager();
    trayManager.windowManager = {
      isDictationPanelVisible: () => false,
      isDictating: () => false,
      getMeetingRecordingRefusal: () => null,
    };

    if (useRealHotkeyManager) {
      const HotkeyManager = require(hotkeyManagerPath);
      realHotkeyManager = new HotkeyManager();
    }

    const { installAccessibility } = require(accessibilityPath);
    accessibility = await installAccessibility({
      windowManager: {
        controlPanelWindow,
        hotkeyManager: hotkeyManager ||
          realHotkeyManager || { once: () => {}, removeListener: () => {} },
        loadWindowContent: loadWindowContentImpl || (async () => {}),
      },
      selectionManager: { readLinuxSelectionOnly: async () => "" },
      whisperManager: {},
      trayManager,
      cuda: null,
      vulkan: null,
      livePolicy: () => ({ success: true, managed: false }),
    });
    dispose = accessibility.dispose;
  } finally {
    Module._load = origLoad;
    delete require.cache[accessibilityPath];
    delete require.cache[hotkeyManagerPath];
    delete require.cache[trayPath];
  }
  t.after(() => dispose?.());

  const invoke = (action, ...args) =>
    ipcHandlers.get("accessibility-action")({ window: controlPanelWindow }, action, ...args);
  return {
    accessibility,
    hotkeyManager: hotkeyManager || realHotkeyManager,
    trayManager,
    notifications,
    overlays,
    globalShortcuts,
    invoke,
  };
}

test("tray caption start propagates captureMonitor and openOverlay failures to desktop Notification", async (t) => {
  for (const [label, opts, expectedMsg] of [
    [
      "captureMonitor failure",
      {
        captureMonitorImpl: async () => {
          throw new Error("PipeWire monitor capture unavailable");
        },
      },
      "PipeWire monitor capture unavailable",
    ],
    [
      "openOverlay failure",
      {
        loadWindowContentImpl: async () => {
          throw new Error("Overlay renderer failed to load");
        },
      },
      "Overlay renderer failed to load",
    ],
  ]) {
    const { trayManager, notifications, overlays, invoke } = await setupAccessibility(t, {
      initialConfig: { captionsEnabled: true },
      ...opts,
    });

    const captionItem = trayManager
      .buildContextMenuTemplate()
      .find((item) => item.label === "accessibility.startCaptions");
    assert.ok(captionItem, `expected tray startCaptions item for ${label}`);

    await captionItem.click();

    assert.equal(notifications.length, 1, `Notification must fire on ${label}`);
    assert.equal(notifications[0].title, "accessibility.captions");
    assert.equal(notifications[0].body, expectedMsg);
    assert.equal(
      overlays.every((win) => win.isDestroyed()),
      true,
      "overlay must be cleaned up"
    );

    const snapshot = await invoke("get");
    assert.equal(snapshot.data.state.captions, "error");
    assert.equal(snapshot.data.state.captionError, expectedMsg);

    // IPC start also reports the error cleanly.
    const ipcStart = await invoke("start");
    assert.equal(ipcStart.error, expectedMsg);
  }
});

test("stopping captions while startup is in flight aborts cleanly without throwing", async (t) => {
  let rejectCapture;
  const { invoke, trayManager, notifications } = await setupAccessibility(t, {
    initialConfig: { captionsEnabled: true },
    captureMonitorImpl: async ({ signal }) =>
      new Promise((_resolve, reject) => {
        rejectCapture = reject;
        signal.addEventListener("abort", () => reject(new Error("aborted by stop")), {
          once: true,
        });
      }),
  });

  const captionItem = trayManager
    .buildContextMenuTemplate()
    .find((item) => item.label === "accessibility.startCaptions");
  const starting = captionItem.click();
  await new Promise((resolve) => setImmediate(resolve));
  await invoke("stop");
  await starting;

  assert.equal(typeof rejectCapture, "function");
  assert.deepEqual(notifications, [], "user-initiated stop must not emit an error notification");
  assert.equal((await invoke("get")).data.state.captions, "idle");
});

test("readAloud registers through HotkeyManager slots on KDE, GNOME Wayland, Hyprland, and X11 with conflict detection", async (t) => {
  // 1. KDE: registers in hotkeyManager.slots and blocks dictation/meeting conflicts.
  {
    const kdeRegistered = [];
    const kdeUnregistered = [];
    const { accessibility, hotkeyManager, invoke } = await setupAccessibility(t, {
      initialConfig: { speechEnabled: true, shortcut: "CommandOrControl+Shift+F9" },
      useRealHotkeyManager: true,
    });
    const ready = Promise.withResolvers();
    hotkeyManager.useKDE = true;
    hotkeyManager.registrationReady = ready.promise;
    hotkeyManager.currentHotkey = "F8";
    hotkeyManager.kdeManager = {
      async registerKeybinding(hotkey, slot) {
        kdeRegistered.push({ hotkey, slot });
        return true;
      },
      async unregisterKeybinding(slot) {
        kdeUnregistered.push(slot);
        return true;
      },
    };

    const restore = accessibility.restoreShortcut();
    assert.deepEqual(kdeRegistered, [], "must wait for registrationReady");
    ready.resolve();
    await restore;

    assert.deepEqual(kdeRegistered, [{ hotkey: "CommandOrControl+Shift+F9", slot: "readAloud" }]);
    assert.deepEqual(hotkeyManager.getSlotHotkeys("readAloud"), ["CommandOrControl+Shift+F9"]);

    // Another slot cannot steal readAloud's shortcut (even with alias Control+Shift+F9).
    const conflict = await hotkeyManager.registerSlot("meeting", "Control+Shift+F9", () => {});
    assert.equal(conflict.success, false);
    assert.equal(conflict.reason, "slot_conflict");
    assert.equal(conflict.conflictSlot, "readAloud");

    // Read Aloud cannot steal dictation's F8 and preserves its previous shortcut.
    const stealDictation = await invoke("save", { shortcut: "F8" });
    assert.match(stealDictation.error, /could not be registered/);
    assert.deepEqual(hotkeyManager.getSlotHotkeys("readAloud"), ["CommandOrControl+Shift+F9"]);
    assert.equal((await invoke("get")).data.shortcutAvailable, true);

    // Disabling speech releases the slot cleanly.
    await invoke("save", { speechEnabled: false });
    assert.deepEqual(kdeUnregistered, ["readAloud"]);
    assert.deepEqual(hotkeyManager.getSlotHotkeys("readAloud"), []);
  }

  // 2. Hyprland: awaits registrationReady and routes readAloud through hyprlandManager.
  {
    const hyprCalls = [];
    const { accessibility, hotkeyManager, invoke } = await setupAccessibility(t, {
      initialConfig: { speechEnabled: true, shortcut: "Control+Alt+R" },
      useRealHotkeyManager: true,
    });
    const ready = Promise.withResolvers();
    hotkeyManager.useHyprland = true;
    hotkeyManager.registrationReady = ready.promise;
    hotkeyManager.hyprlandManager = {
      async registerSlotKeybinding(hotkey, slot) {
        hyprCalls.push({ hotkey, slot });
        return true;
      },
      async unregisterKeybinding() {
        return true;
      },
    };

    const restore = accessibility.restoreShortcut();
    assert.deepEqual(hyprCalls, []);
    ready.resolve();
    await restore;

    assert.deepEqual(hyprCalls, [{ hotkey: "Control+Alt+R", slot: "readAloud" }]);
    assert.equal((await invoke("get")).data.shortcutAvailable, true);
  }

  // 3. GNOME Wayland: routes readAloud natively when supported by gnomeManager.
  {
    const gnomeCalls = [];
    let readAloudCb = null;
    const { accessibility, hotkeyManager, invoke } = await setupAccessibility(t, {
      initialConfig: { speechEnabled: true, shortcut: "Control+Alt+R" },
      useRealHotkeyManager: true,
    });
    hotkeyManager.useGnome = true;
    hotkeyManager.gnomeManager = {
      registeredSlots: new Set(),
      setReadAloudCallback(cb) {
        readAloudCb = cb;
      },
      async registerKeybinding(shortcut, slot) {
        gnomeCalls.push({ shortcut, slot });
        this.registeredSlots.add(slot);
        return true;
      },
      async unregisterKeybinding(slot) {
        this.registeredSlots.delete(slot);
        return true;
      },
    };

    await accessibility.restoreShortcut();
    assert.deepEqual(gnomeCalls, [{ shortcut: "<Control><Alt>r", slot: "readAloud" }]);
    assert.equal(typeof readAloudCb, "function");
    assert.equal((await invoke("get")).data.shortcutAvailable, true);
  }

  // 4. X11: readAloud is tracked in hotkeyManager.slots so hotkeyManager cannot silently unregister it.
  {
    const { accessibility, hotkeyManager, globalShortcuts } = await setupAccessibility(t, {
      initialConfig: { speechEnabled: true, shortcut: "CommandOrControl+Shift+F9" },
      useRealHotkeyManager: true,
    });

    await accessibility.restoreShortcut();
    assert.equal(globalShortcuts.has("CommandOrControl+Shift+F9"), true);
    assert.deepEqual(hotkeyManager.getSlotHotkeys("readAloud"), ["CommandOrControl+Shift+F9"]);

    const conflict = await hotkeyManager.registerSlot("voiceAgent", "Control+Shift+F9", () => {});
    assert.equal(conflict.success, false);
    assert.equal(conflict.reason, "slot_conflict");
    assert.equal(conflict.conflictSlot, "readAloud");
    assert.equal(
      globalShortcuts.has("CommandOrControl+Shift+F9"),
      true,
      "readAloud accelerator must stay registered"
    );
  }
});
