// Detached helper: the current executable remains available for rollback.
const { spawn } = require("node:child_process");
const path = require("node:path");
const { switchVersion } = require("./archiveUpdates.cjs");

function parseArgs(argv) {
  let relaunch = true;
  let index = 0;
  while (index < argv.length) {
    if (argv[index] === "--no-relaunch") {
      relaunch = false;
      index += 1;
    } else if (argv[index] === "--relaunch") {
      relaunch = true;
      index += 1;
    } else if (argv[index] === "--") {
      index += 1;
      break;
    } else {
      break;
    }
  }
  const [pidText, base, target] = argv.slice(index);
  const pid = Number(pidText);
  if (!Number.isInteger(pid) || pid < 2) throw new Error("Invalid parent PID");
  if (!base || !target) throw new Error("Missing update paths");
  return { pid, base, target, relaunch };
}

async function applyUpdate(argv = process.argv.slice(2)) {
  const { pid, base, target, relaunch } = parseArgs(argv);
  for (let n = 0; n < 240; n++) {
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch (err) {
      if (!err || err.code !== "EPERM") {
        alive = false;
      }
    }
    if (!alive) {
      await switchVersion(base, target);
      if (relaunch) {
        const env = { ...process.env };
        delete env.ELECTRON_RUN_AS_NODE;
        spawn(path.join(base, "current", "whisprlocal"), [], {
          detached: true,
          stdio: "ignore",
          env,
        }).unref();
      }
      return;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("Application did not close; update remains staged");
}

if (require.main === module) {
  applyUpdate().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
}

module.exports = { parseArgs, applyUpdate };
