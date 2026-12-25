const { parentPort, workerData } = require("node:worker_threads");

import("./registry.js")
  .then(({ runImporterForPaths }) => runImporterForPaths(workerData.source, workerData.paths))
  .then((bundle) => parentPort.postMessage({ bundle }))
  .catch((error) => {
    // Never pass paths or contents from a parser error into the renderer.
    const limit = ["TOO_MANY_FILES", "FILE_TOO_LARGE"].includes(error.code);
    parentPort.postMessage({ error: limit ? "limit" : "failed" });
  });
