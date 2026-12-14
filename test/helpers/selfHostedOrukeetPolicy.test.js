const { withDevicePolicy } = require("./harness/devicePolicy");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { once, EventEmitter } = require("node:events");
const { WebSocket, WebSocketServer } = require("ws");
const { setConfigured } = require("../../src/local/networkPolicy.cjs");
const { defaultDevicePolicy } = require("../../src/helpers/managedDevicePolicy");
const orukeetStreamingModule = require("../../src/helpers/orukeetStreaming");

const { OrukeetStreaming } = orukeetStreamingModule;
const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const originalLoad = Module._load;

const handlers = new Map();
const userDataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "wl-orukeet-policy-"));
const openedUrls = [];
const openedHeaders = [];
let server;
let target;

const event = { sender: new EventEmitter() };
event.sender.send = () => {};
event.sender.id = 1;

const electronStub = {
  app: {
    getPath: () => userDataDirectory,
    getName: () => "test",
    getVersion: () => "1.11.2",
    isPackaged: false,
    on: () => {},
    requestSingleInstanceLock: () => true,
  },
  ipcMain: {
    handle: (channel, fn) => handlers.set(channel, fn),
    on: (channel, fn) => handlers.set(channel, fn),
    removeHandler: () => {},
  },
  net: { fetch: async () => Response.json({}) },
  BrowserWindow: class BrowserWindow {
    static getAllWindows() {
      return [];
    }
    static fromWebContents() {
      return null;
    }
  },
  shell: {},
  dialog: {},
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 0, height: 0 } }) },
  systemPreferences: { getMediaAccessStatus: () => "granted" },
  session: { fromPartition: () => ({ webRequest: { onBeforeSendHeaders: () => {} } }) },
  clipboard: {},
  nativeImage: {},
  globalShortcut: {},
  utilityProcess: {},
  MessageChannelMain: class {},
};

Module._load = function loadWithMocks(request, parent, isMain) {
  if (request === "electron") return electronStub;
  if (parent?.filename === handlersModulePath) {
    if (request === "./debugLogger") {
      return new Proxy({}, { get: () => () => {} });
    }
    if (request === "./orukeetStreaming") {
      return {
        ...orukeetStreamingModule,
        OrukeetStreaming: class extends OrukeetStreaming {
          constructor(options) {
            super({
              ...options,
              createSocket: (url, socketOptions, protocols) => {
                openedUrls.push(url);
                openedHeaders.push(socketOptions.headers);
                return new WebSocket(
                  `ws://127.0.0.1:${server.address().port}`,
                  protocols,
                  socketOptions
                );
              },
            });
          }
        },
      };
    }
  }
  return originalLoad.call(this, request, parent, isMain);
};

function anything() {
  return new Proxy(function () {}, {
    get: (_t, property) => {
      if (property === Symbol.toPrimitive || property === "toString") return () => "";
      if (property === "then") return undefined;
      return anything();
    },
    apply: () => anything(),
  });
}

test.before(async () => {
  server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  server.on("connection", (socket) => {
    socket.send(
      JSON.stringify({
        type: "ready",
        channels: 1,
        sample_rate: 16000,
        encoding: "pcm_s16le",
        max_seconds: 600,
      })
    );
    let bytes = 0;
    socket.on("message", (data, binary) => {
      if (binary) bytes += data.length;
      else if (JSON.parse(data).type === "commit") {
        socket.send(
          JSON.stringify({
            type: "final",
            text: `Recorded ${bytes} bytes`,
            model: "orukeet-v0.1.0",
          })
        );
      }
    });
  });

  delete require.cache[handlersModulePath];
  const IPCHandlers = require(handlersModulePath);
  const Ctor = IPCHandlers.default || IPCHandlers;
  target = {
    sessionId: "test-session",
    _dictationStreaming: null,
    _dictationConnectPromise: null,
    _dictationIdleTimer: null,
    environmentManager: {
      getCustomTranscriptionKey: () => "saved-orukeet-token",
      getSelfHostedSttHeaders: () =>
        JSON.stringify({
          dictation: [{ name: "X-Dictation-Header", value: "dictation-only" }],
          upload: [{ name: "X-Upload-Header", value: "upload-only" }],
        }),
    },
  };
  const proxied = withDevicePolicy(
    new Proxy(target, {
      get: (value, property) => (property in value ? value[property] : anything()),
    })
  );
  Ctor.prototype.setupHandlers.call(proxied);
  target.effectivePolicyManager = proxied.effectivePolicyManager;
});

test.after(async () => {
  setConfigured([]);
  await handlers.get("dictation-realtime-stop")();
  for (const client of server.clients) client.terminate();
  await new Promise((resolve) => server.close(resolve));
  Module._load = originalLoad;
  fs.rmSync(userDataDirectory, { recursive: true, force: true });
});

const selfHostedOptions = (baseUrl = "https://orukeet.example.org/v1") => ({
  provider: "orukeet",
  mode: "byok",
  model: "orukeet-v0.1.0",
  transcriptionMode: "self-hosted",
  baseUrl,
});

test("self-hosted Orukeet warmup and start succeed only for explicitly configured destinations", async (t) => {
  t.after(async () => {
    setConfigured([]);
    await handlers.get("dictation-realtime-stop")();
  });

  // Unconfigured destinations (including download hosts and unconfigured loopback) are refused.
  const openedBefore = openedUrls.length;
  for (const baseUrl of [
    "https://orukeet.example.org/v1",
    "https://huggingface.co",
    "https://github.com",
    "http://127.0.0.1:9999",
    "https://api.openwhispr.com",
  ]) {
    for (const channel of ["dictation-realtime-warmup", "dictation-realtime-start"]) {
      const res = await handlers.get(channel)(event, selfHostedOptions(baseUrl));
      assert.equal(res.success, false, `${channel} must refuse unconfigured ${baseUrl}`);
      assert.equal(res.code, "NETWORK_POLICY", `${channel} ${baseUrl}`);
    }
  }
  assert.equal(openedUrls.length, openedBefore, "no socket may open to unconfigured hosts");

  // Configure the explicit self-hosted destination (even without scheme -> https/wss).
  setConfigured(["orukeet.example.org/v1", "https://api.openwhispr.com"]);
  assert.equal(
    (await handlers.get("dictation-realtime-start")(event, selfHostedOptions("https://api.openwhispr.com")))
      .code,
    "NETWORK_POLICY",
    "official hosts remain blocked even if passed to setConfigured"
  );

  const warmup = await handlers.get("dictation-realtime-warmup")(
    event,
    selfHostedOptions("orukeet.example.org/v1")
  );
  assert.equal(warmup.success, true);
  assert.equal(openedUrls.at(-1), "wss://orukeet.example.org/v1/audio/transcriptions/stream");
  assert.equal(openedHeaders.at(-1).authorization, "Bearer saved-orukeet-token");
  assert.equal(openedHeaders.at(-1)["x-dictation-header"], "dictation-only");
  assert.equal(openedHeaders.at(-1)["x-upload-header"], undefined);

  const countAfterWarmup = openedUrls.length;
  const start = await handlers.get("dictation-realtime-start")(
    event,
    selfHostedOptions("https://orukeet.example.org/v1")
  );
  assert.equal(start.success, true);
  assert.equal(openedUrls.length, countAfterWarmup, "start reuses the normalized warm socket");

  handlers.get("dictation-realtime-send")(event, Buffer.alloc(640));
  const final = await handlers.get("dictation-realtime-finalize")();
  assert.equal(final.success, true);
  assert.equal(final.text, "Recorded 640 bytes");
  await handlers.get("dictation-realtime-stop")();
});

test("removing a configured destination revokes a warm Orukeet socket on start", async (t) => {
  t.after(async () => {
    setConfigured([]);
    await handlers.get("dictation-realtime-stop")();
  });

  setConfigured(["https://orukeet.example.org"]);
  assert.equal(
    (await handlers.get("dictation-realtime-warmup")(event, selfHostedOptions())).success,
    true
  );
  const warmSocket = target._dictationStreaming;
  assert.ok(warmSocket?.isConnected);

  setConfigured([]);
  const start = await handlers.get("dictation-realtime-start")(event, selfHostedOptions());
  assert.equal(start.success, false);
  assert.equal(start.code, "NETWORK_POLICY");
  assert.equal(target._dictationStreaming, null);
  assert.equal(warmSocket.isConnected, false);
});

test("handleRemoteProduct keeps cloud, non-self-hosted, and other realtime providers blocked", async (t) => {
  setConfigured(["https://orukeet.example.org", "http://192.168.1.20:8178"]);
  t.after(async () => {
    setConfigured([]);
    await handlers.get("dictation-realtime-stop")();
  });

  const openedBefore = openedUrls.length;
  const blockedPayloads = [
    { provider: "orukeet", mode: "openwhispr", baseUrl: "https://orukeet.example.org" },
    { provider: "orukeet", mode: "byok", baseUrl: "https://orukeet.example.org" },
    {
      provider: "orukeet",
      mode: "byok",
      transcriptionMode: "providers",
      baseUrl: "https://orukeet.example.org",
    },
    { provider: "orukeet", mode: "byok", transcriptionMode: "self-hosted", baseUrl: "   " },
    { provider: "openai-realtime", mode: "byok" },
    { provider: "tinfoil-realtime", mode: "byok" },
    {},
  ];

  for (const payload of blockedPayloads) {
    for (const channel of ["dictation-realtime-warmup", "dictation-realtime-start"]) {
      const res = await handlers.get(channel)(event, payload);
      assert.equal(res.success, false, `${channel} must block ${JSON.stringify(payload)}`);
    }
  }

  // Non-loopback plain HTTP on Orukeet remains rejected even when configured.
  const plainHttp = await handlers.get("dictation-realtime-start")(
    event,
    selfHostedOptions("http://192.168.1.20:8178")
  );
  assert.equal(plainHttp.success, false);
  assert.match(plainHttp.error, /HTTPS/i);
  assert.equal(openedUrls.length, openedBefore);
});

test("managed policy restrictions still govern self-hosted Orukeet warmup and start", async (t) => {
  const originalGetCurrent = target.effectivePolicyManager.getCurrent;
  setConfigured(["https://orukeet.example.org"]);
  t.after(async () => {
    target.effectivePolicyManager.getCurrent = originalGetCurrent;
    setConfigured([]);
    await handlers.get("dictation-realtime-stop")();
  });

  const localOnly = defaultDevicePolicy();
  localOnly.transcription.allowedModes = ["local"];
  target.effectivePolicyManager.getCurrent = () => ({
    success: true,
    status: "managed",
    managed: true,
    deviceReady: true,
    accountId: null,
    authGeneration: 0,
    policy: localOnly,
  });

  const openedBefore = openedUrls.length;
  for (const channel of ["dictation-realtime-warmup", "dictation-realtime-start"]) {
    const blocked = await handlers.get(channel)(event, selfHostedOptions());
    assert.equal(blocked.success, false, `${channel} blocked by local-only managed policy`);
  }
  assert.equal(openedUrls.length, openedBefore);

  const allowSelfHosted = defaultDevicePolicy();
  allowSelfHosted.transcription.allowedModes = ["local", "self-hosted"];
  allowSelfHosted.transcription.allowedByokProviders = [];
  target.effectivePolicyManager.getCurrent = () => ({
    success: true,
    status: "managed",
    managed: true,
    deviceReady: true,
    accountId: null,
    authGeneration: 0,
    policy: allowSelfHosted,
  });

  const allowed = await handlers.get("dictation-realtime-warmup")(event, selfHostedOptions());
  assert.equal(allowed.success, true);
  assert.equal(openedUrls.length, openedBefore + 1);
});
