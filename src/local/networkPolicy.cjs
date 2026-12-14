const fs = require("node:fs");
const path = require("node:path");
const DOWNLOAD_HOSTS = new Set([
  "github.com",
  "api.github.com",
  "objects.githubusercontent.com",
  "raw.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com",
  "huggingface.co",
  "hf.co",
  "us.aws.cdn.hf.co",
  "eu.aws.cdn.hf.co",
  "us.gcp.cdn.hf.co",
  "cdn-lfs.hf.co",
  "cdn-lfs.huggingface.co",
  "cdn-lfs-us-1.huggingface.co",
  "cdn-lfs-eu-1.huggingface.co",
  "cas-bridge.xethub.hf.co",
  "cas-server.xethub.hf.co",
  "transfer.xethub.hf.co",
]);
const configured = new Set();
function isOfficialHost(host) {
  // A trailing DNS dot denotes the same host and must not bypass the ban.
  return /(^|\.)(openwhispr|openwhisper)\.com$/i.test(host.replace(/\.+$/, ""));
}
function normalizeEndpointUrl(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("://") || trimmed.startsWith("//")) return trimmed;
  if (/^[a-z][a-z0-9+.-]*:(?!\d+(?:[/?#]|$))/i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}
function configuredOrigin(value) {
  const normalized = normalizeEndpointUrl(value);
  if (!normalized) return "";
  try {
    const u = new URL(normalized);
    if (!isOfficialHost(u.hostname) && ["http:", "https:"].includes(u.protocol)) {
      return u.origin;
    }
  } catch {
    /* Unset endpoint */
  }
  return "";
}
function isAllowed(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  const h = url.hostname.toLowerCase().replace(/\.+$/, "");
  if (isOfficialHost(h)) return false;
  const registryPath = /^\/(?:repos\/)?openwhispr\/model-registry(?:\/|$)/i;
  if (["github.com", "api.github.com", "raw.githubusercontent.com"].includes(h)) {
    try {
      if (registryPath.test(decodeURIComponent(url.pathname))) return false;
    } catch {
      return false;
    }
  }
  if (["file:", "data:", "blob:", "devtools:", "chrome-extension:"].includes(url.protocol))
    return true;
  if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) return false;
  if (["localhost", "127.0.0.1", "[::1]"].includes(h)) return true;
  if (configured.has(url.origin)) return true;
  return url.protocol === "https:" && DOWNLOAD_HOSTS.has(h);
}
function setConfigured(urls) {
  configured.clear();
  for (const value of urls) {
    const origin = configuredOrigin(value);
    if (origin) {
      configured.add(origin);
      configured.add(origin.replace(/^http/, "ws"));
    }
  }
}
function audit(url, allowed, transport) {
  const file = process.env.WHISPRLOCAL_NETWORK_AUDIT;
  if (!file) return;
  try {
    const target = new URL(String(url));
    if (["http:", "https:", "ws:", "wss:"].includes(target.protocol))
      fs.appendFileSync(
        file,
        JSON.stringify({
          time: new Date().toISOString(),
          origin: target.origin,
          allowed,
          transport,
        }) + "\n",
        { mode: 0o600 }
      );
  } catch {
    /* Auditing must not affect the request. No paths, query strings or credentials. */
  }
}
function assertAllowed(url, { configuredOnly = false } = {}) {
  const destination = String(url);
  const allowed = isAllowed(destination) && (!configuredOnly || configured.has(new URL(destination).origin));
  audit(destination, allowed, "node");
  if (!allowed)
    throw Object.assign(new Error("WhisprLocal blocked an unconfigured network destination"), {
      code: "NETWORK_POLICY",
    });
}
let installed = false;
function install({ app, session }) {
  if (installed) return;
  installed = true;
  const file = path.join(app.getPath("userData"), "self-hosted-origins.json");
  try {
    setConfigured(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    /* New profile */
  }
  const originalFetch = globalThis.fetch;
  globalThis.fetch = function (input, init) {
    assertAllowed(typeof input === "string" || input instanceof URL ? input : input.url);
    return originalFetch(input, { ...init, redirect: "error" });
  };
  for (const protocol of ["http", "https"]) {
    const mod = require(`node:${protocol}`);
    const request = mod.request;
    mod.request = function (input, ...args) {
      const opts =
        typeof input === "string" || input instanceof URL
          ? input
          : new URL(
              `${input.protocol || protocol + ":"}//${input.hostname || input.host || "localhost"}${input.port ? ":" + input.port : ""}${input.path || "/"}`
            );
      assertAllowed(String(opts));
      return request.call(this, input, ...args);
    };
    mod.get = function (...args) {
      const req = mod.request(...args);
      req.end();
      return req;
    };
  }
  const protect = (s) =>
    s.webRequest.onBeforeRequest((details, done) => {
      const allowed = isAllowed(details.url);
      audit(details.url, allowed, "electron");
      done({ cancel: !allowed });
    });
  app.on("session-created", protect);
  app.whenReady().then(() => {
    protect(session.defaultSession);
    require("electron").ipcMain.handle("whisprlocal-configure-endpoints", (event, urls) => {
      if (
        !event.sender.getURL().startsWith("file:") &&
        !/^http:\/\/127\.0\.0\.1:5183/.test(event.sender.getURL())
      )
        throw new Error("Untrusted window");
      if (
        !Array.isArray(urls) ||
        urls.length > 32 ||
        urls.some((u) => typeof u !== "string" || u.length > 4096)
      )
        throw new Error("Invalid endpoint list");
      setConfigured(urls);
      fs.writeFileSync(
        file,
        JSON.stringify(Array.from(new Set(urls.map(configuredOrigin).filter(Boolean)))),
        { mode: 0o600 }
      );
      return true;
    });
  });
}
module.exports = {
  isOfficialHost,
  isAllowed,
  normalizeEndpointUrl,
  setConfigured,
  assertAllowed,
  install,
};
