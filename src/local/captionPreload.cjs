const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("electronAPI", {
  accessibilityAction: (action) =>
    action === "get" ? ipcRenderer.invoke("accessibility-action", "get") : Promise.resolve(),
  captionOverlay: (command, value) => ipcRenderer.send("caption-overlay-control", command, value),
  onAccessibilityStatus(callback) {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on("accessibility-status", listener);
    return () => ipcRenderer.removeListener("accessibility-status", listener);
  },
});
