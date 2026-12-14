const assert = require("node:assert/strict");
const test = require("node:test");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { mountSettingsPanel } = require("../lib/settingsPanelHarness");
const {
  assertAllowed,
  normalizeEndpointUrl,
  setConfigured,
} = require("../../src/local/networkPolicy.cjs");
const {
  resolveProviderRequest,
  testProviderConnection,
} = require("../../src/helpers/providerConnectionTest");

test("scheme-less URLs normalize consistently across networkPolicy, connection test, STT route, and LLM base", async (t) => {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "whisprlocal-url-normalization-",
  });
  const { withHttpsScheme } = await vite.ssrLoadModule("/utils/urlUtils.ts");
  const { resolveTranscriptionRoute } = await vite.ssrLoadModule("/helpers/transcriptionRoute.ts");
  const { resolveSelfHostedOpenAIBase } = await vite.ssrLoadModule("/services/ai/openaiBase.ts");

  t.after(() => setConfigured([]));

  const bare = "speech.example.org/v1";
  assert.equal(withHttpsScheme(bare), "https://speech.example.org/v1");
  assert.equal(normalizeEndpointUrl(bare), "https://speech.example.org/v1");
  assert.equal(
    resolveProviderRequest({ provider: "custom", baseUrl: bare }).endpoint,
    "https://speech.example.org/v1/models"
  );

  setConfigured([bare]);
  const sttRoute = resolveTranscriptionRoute({
    settings: {
      transcriptionMode: "self-hosted",
      remoteTranscriptionUrl: bare,
      remoteTranscriptionModel: "whisper-1",
    },
  });
  assert.equal(sttRoute.transport, "http-batch");
  assert.equal(sttRoute.endpoint, "https://speech.example.org/v1/audio/transcriptions");
  assertAllowed(sttRoute.endpoint, { configuredOnly: true });

  const llmBase = resolveSelfHostedOpenAIBase("speech.example.org");
  assert.equal(llmBase, "https://speech.example.org/v1");
  assertAllowed(`${llmBase}/chat/completions`, { configuredOnly: true });

  // Unsafe schemes and protocol-relative inputs remain rejected everywhere.
  for (const unsafe of [
    "http://speech.example.org/v1",
    "ftp://192.168.1.20/v1",
    "file:/etc/passwd",
    "javascript:alert(1)",
    "//evil.example.org/v1",
  ]) {
    const conn = await testProviderConnection({ provider: "custom", baseUrl: unsafe });
    assert.equal(conn.success, false, `connection test must reject ${unsafe}`);
    const route = resolveTranscriptionRoute({
      settings: { transcriptionMode: "self-hosted", remoteTranscriptionUrl: unsafe },
    });
    assert.equal(route.transport, "error", `transcriptionRoute must reject ${unsafe}`);
    assert.throws(() => resolveSelfHostedOpenAIBase(unsafe), `openaiBase must reject ${unsafe}`);
  }
});

test("OpenAICompatiblePanel waits for configureLocalEndpoints before discovering /models", async (t) => {
  const configuredOrigins = new Set();
  const pendingConfigures = [];
  const events = [];

  const configureLocalEndpoints = (urls) =>
    new Promise((resolve) => {
      events.push({ type: "configure:start", urls: [...urls] });
      pendingConfigures.push({
        urls: [...urls],
        resolve: () => {
          configuredOrigins.clear();
          for (const url of urls) {
            try {
              configuredOrigins.add(new URL(url).origin);
            } catch {}
          }
          events.push({ type: "configure:done", urls: [...urls] });
          resolve(true);
        },
      });
    });

  const fetchSpy = async (url) => {
    const target = String(url);
    events.push({ type: "fetch", url: target });
    if (!configuredOrigins.has(new URL(target).origin)) {
      throw new Error(`Blocked unconfigured origin: ${target}`);
    }
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      json: async () => ({ data: [{ id: "self-hosted-llama" }] }),
      text: async () => "",
    };
  };

  let storeRef;
  const panel = await mountSettingsPanel(t, {
    module: "/components/OpenAICompatiblePanel.tsx",
    props: {
      baseUrl: "",
      setBaseUrl: (value) => storeRef.getState().setCleanupRemoteUrl(value),
      apiKey: "",
      setApiKey() {},
      model: "",
      setModel() {},
    },
    electronAPI: { configureLocalEndpoints },
    fetch: fetchSpy,
  });
  storeRef = (await panel.vite.ssrLoadModule("/stores/settingsStore.ts")).useSettingsStore;

  // Drain initial empty startup sync.
  while (pendingConfigures.length > 0) {
    pendingConfigures.shift().resolve();
    await panel.wait(0);
  }
  events.length = 0;

  // Enter a self-hosted endpoint and leave the field: applyBase sets the store URL and starts discovery.
  const endpoint = "https://llm.example.org/v1";
  await panel.type("reasoning.custom.endpointTitle", endpoint);
  await panel.blur("reasoning.custom.endpointTitle");
  await panel.setProps({ baseUrl: endpoint });

  assert.equal(pendingConfigures.length, 1, "configureLocalEndpoints must be in flight");
  assert.deepEqual(pendingConfigures[0].urls, [endpoint]);
  assert.equal(
    events.some((entry) => entry.type === "fetch"),
    false,
    "/models must not be fetched before configureLocalEndpoints resolves"
  );
  assert.equal(
    panel.requests().length,
    0,
    "testProviderConnection must also wait for configureLocalEndpoints"
  );

  pendingConfigures.shift().resolve();
  await panel.wait(0);
  await Promise.resolve();
  await panel.wait(0);

  const configureDoneIndex = events.findIndex((entry) => entry.type === "configure:done");
  const fetchIndex = events.findIndex(
    (entry) => entry.type === "fetch" && entry.url === `${endpoint}/models`
  );
  assert.ok(configureDoneIndex >= 0, "expected configure:done event");
  assert.ok(fetchIndex > configureDoneIndex, "expected /models fetch strictly after configure:done");

  const list = panel.find((node) => Array.isArray(node.props?.models))[0];
  assert.deepEqual(
    list.props.models.map((item) => item.value),
    ["self-hosted-llama"]
  );
  assert.equal(panel.requests().length, 1);
});

test("rapid endpoint switches serialize configureLocalEndpoints and skip stale /models discovery", async (t) => {
  const configuredOrigins = new Set();
  const pendingConfigures = [];
  const fetchedUrls = [];

  const configureLocalEndpoints = (urls) =>
    new Promise((resolve) => {
      pendingConfigures.push({
        urls: [...urls],
        resolve: () => {
          configuredOrigins.clear();
          for (const url of urls) {
            try {
              configuredOrigins.add(new URL(url).origin);
            } catch {}
          }
          resolve(true);
        },
      });
    });

  let storeRef;
  const panel = await mountSettingsPanel(t, {
    module: "/components/OpenAICompatiblePanel.tsx",
    props: {
      baseUrl: "",
      setBaseUrl: (value) => storeRef.getState().setCleanupRemoteUrl(value),
      apiKey: "",
      setApiKey() {},
      model: "",
      setModel() {},
    },
    electronAPI: { configureLocalEndpoints },
    fetch: async (url) => {
      const target = String(url);
      fetchedUrls.push(target);
      assert.ok(configuredOrigins.has(new URL(target).origin), `origin must be configured: ${target}`);
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({ data: [{ id: "second-model" }] }),
        text: async () => "",
      };
    },
  });
  storeRef = (await panel.vite.ssrLoadModule("/stores/settingsStore.ts")).useSettingsStore;

  while (pendingConfigures.length > 0) {
    pendingConfigures.shift().resolve();
    await panel.wait(0);
  }

  const first = "https://first.example.org/v1";
  const second = "https://second.example.org/v1";
  await panel.type("reasoning.custom.endpointTitle", first);
  await panel.blur("reasoning.custom.endpointTitle");
  await panel.setProps({ baseUrl: first });

  // Change to the second URL before the first configureLocalEndpoints resolves.
  await panel.type("reasoning.custom.endpointTitle", second);
  await panel.blur("reasoning.custom.endpointTitle");
  await panel.setProps({ baseUrl: second });

  // Only the first IPC is in flight until it settles; the second is queued behind it.
  assert.equal(pendingConfigures.length, 1);
  assert.deepEqual(pendingConfigures[0].urls, [first]);
  assert.deepEqual(fetchedUrls, []);

  pendingConfigures.shift().resolve();
  await panel.wait(0);
  assert.equal(pendingConfigures.length, 1);
  assert.deepEqual(pendingConfigures[0].urls, [second]);
  assert.deepEqual(fetchedUrls, [], "stale first endpoint must not fetch /models");

  pendingConfigures.shift().resolve();
  await panel.wait(0);
  await Promise.resolve();
  await panel.wait(0);

  assert.deepEqual(fetchedUrls, [`${second}/models`]);
});
