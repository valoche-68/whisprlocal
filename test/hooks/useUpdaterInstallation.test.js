const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

test("an unrelated update error keeps installation pending until IPC responds", async (t) => {
  const first = Promise.withResolvers();
  let installationCalls = 0;
  let onError;
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        getUpdateStatus: async () => ({ updateDownloaded: true }),
        onUpdateError(callback) {
          onError = callback;
        },
        installUpdate() {
          installationCalls++;
          return installationCalls === 1
            ? first.promise
            : Promise.resolve({ success: false, message: "Failed to install" });
        },
      },
    },
  });
  const container = installHookDom(t);
  const vite = await createRendererServer(t, { cachePrefix: "whisprlocal-update-install-" });
  const { useUpdater } = await vite.ssrLoadModule("/hooks/useUpdater.ts");
  let current;
  function App() {
    current = useUpdater();
    return null;
  }
  const root = createRoot(container);
  try {
    await React.act(async () => root.render(React.createElement(App)));
    let install;
    await React.act(async () => {
      install = current.installUpdate();
    });
    assert.equal(current.isInstalling, true);
    await React.act(async () => onError());
    assert.equal(current.isInstalling, true);
    await assert.rejects(current.installUpdate(), /already in progress/);
    assert.equal(installationCalls, 1);

    await React.act(async () => {
      first.reject(new Error("Cancelled"));
      await assert.rejects(install, /Cancelled/);
    });
    assert.equal(current.isInstalling, false);
    await React.act(async () => {
      await assert.rejects(current.installUpdate(), /Failed to install/);
    });
    assert.equal(installationCalls, 2);
    assert.equal(current.isInstalling, false);
    assert.equal(current.status.updateDownloaded, true);
  } finally {
    await React.act(async () => root.unmount());
  }
});
