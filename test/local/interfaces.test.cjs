const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { PassThrough } = require("node:stream");
const { readBridge, invoke } = require("../../src/local/bridgeClient.cjs");
const { dispatch, serve } = require("../../src/local/mcp.cjs");
const { assertAllowed, isAllowed, setConfigured } = require("../../src/local/networkPolicy.cjs");
test("network policy refuses official and unconfigured services, preserves downloads and explicit servers", () => {
  setConfigured([
    "https://speech.example.org/v1",
    "https://api.openwhispr.com",
    "https://api.openwhispr.com.",
    "https://openwhisper.com.",
  ]);
  for (const u of [
    "https://api.openwhispr.com/a",
    "https://auth.openwhispr.com",
    "https://mcp.openwhispr.com",
    "https://openwhisper.com",
    "https://api.openwhispr.com./v1",
    "wss://api.openwhispr.com./v1",
    "https://openwhisper.com./v1",
    "https://raw.githubusercontent.com/OpenWhispr/model-registry/published/v2/manifest.json",
    "https://raw.githubusercontent.com./%4fpenWhispr/model-registry/published/v2/manifest.json",
    "https://api.github.com/repos/openwhispr/model-registry/releases/latest",
    "https://google.com",
    "https://speech.example.org.evil.com",
  ])
    assert.equal(isAllowed(u), false, u);
  for (const u of [
    "http://127.0.0.1:8178/health",
    "http://localhost:8221",
    "file:///tmp/app",
    "https://github.com/OpenWhispr/whisper.cpp/releases",
    "https://huggingface.co/a",
    "https://speech.example.org/v1/transcriptions",
  ])
    assert.equal(isAllowed(u), true, u);
  assertAllowed("https://speech.example.org/v1/transcriptions", { configuredOnly: true });
  assert.throws(() => assertAllowed("https://huggingface.co/a", { configuredOnly: true }), {
    code: "NETWORK_POLICY",
  });
  setConfigured([
    "speech-bare.example.org/v1",
    "openwhispr.com",
    "file:/etc/passwd",
    "//evil.example.org",
  ]);
  assert.equal(isAllowed("https://speech-bare.example.org/v1/models"), true);
  assertAllowed("https://speech-bare.example.org/v1/models", { configuredOnly: true });
  assertAllowed("wss://speech-bare.example.org/v1/audio/transcriptions/stream", {
    configuredOnly: true,
  });
  assert.equal(isAllowed("http://speech-bare.example.org/v1/models"), false);
  assert.equal(isAllowed("https://openwhispr.com/v1"), false);
  assert.equal(isAllowed("https://file/etc/passwd"), false);
  assert.equal(isAllowed("https://evil.example.org"), false);
  setConfigured([]);
  assert.equal(isAllowed("https://speech.example.org/v1"), false);
  assert.equal(isAllowed("https://speech-bare.example.org/v1"), false);
});
test("CLI and MCP use authenticated loopback requests and validate operations", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wl-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const token = "a".repeat(64);
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, method: req.method, auth: req.headers.authorization });
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        data: req.url.includes("/notes") ? [{ id: 1, title: "Bonjour français" }] : { ok: true },
      })
    );
  });
  let port;
  for (let p = 8200; p <= 8219; p++) {
    try {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(p, "127.0.0.1", resolve);
      });
      port = p;
      break;
    } catch {}
  }
  assert.ok(port, "test bridge port");
  t.after(() => server.close());
  const file = path.join(dir, "bridge.json");
  fs.writeFileSync(file, JSON.stringify({ version: 1, port, token }), { mode: 0o600 });
  const bridge = readBridge(file);
  assert.equal(
    (await invoke("notes_list", { limit: 2 }, bridge)).data[0].title,
    "Bonjour français"
  );
  assert.equal(seen.at(-1).auth, `Bearer ${token}`);
  assert.equal(seen.at(-1).url, "/v1/notes/list?limit=2");
  await assert.rejects(invoke("notes_read", { id: "../../etc/passwd" }, bridge), /integer/);
  await assert.rejects(invoke("notes_list", { url: "https://evil.test" }, bridge), /Unknown/);
  const result = await dispatch(
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "notes_list", arguments: {} } },
    bridge
  );
  assert.equal(result.isError, false);
  assert.match(result.content[0].text, /Bonjour/);
  const cli = (...args) =>
    promisify(execFile)(process.execPath, ["src/local/command.cjs", ...args], {
      env: { ...process.env, WHISPRLOCAL_BRIDGE: file },
    });
  assert.match((await cli("notes", "list")).stdout, /Bonjour/);
  await cli("history", "delete", "audio", "42");
  assert.equal(seen.at(-1).method, "DELETE");
  assert.equal(seen.at(-1).url, "/v1/transcriptions/42/audio");
  await cli("history_delete_audio", "--id", "43");
  assert.equal(seen.at(-1).url, "/v1/transcriptions/43/audio");
  await cli("history", "delete", "44");
  assert.equal(seen.at(-1).url, "/v1/transcriptions/44");
  const beforeInvalid = seen.length;
  await assert.rejects(cli("history", "delete", "audio", "42", "43"), /Duplicate argument: id/);
  await assert.rejects(
    cli("history", "delete", "audio", "--id", "42", "43"),
    /Duplicate argument: id/
  );
  await assert.rejects(cli("history", "list", "42"), /Unexpected positional argument/);
  assert.equal(seen.length, beforeInvalid);
  const tools = await dispatch({ jsonrpc: "2.0", id: 1, method: "tools/list" }, bridge);
  assert.equal(tools.tools.length, 19);
  for (const name of ["notes_delete", "dictionary_update", "snippets_update"]) {
    assert.ok(tools.tools.find((tool) => tool.name === name).annotations.destructiveHint, name);
  }
  assert.equal(
    tools.tools.find((tool) => tool.name === "notes_create").annotations.destructiveHint,
    false
  );
  const previousDescriptor = process.env.WHISPRLOCAL_BRIDGE;
  process.env.WHISPRLOCAL_BRIDGE = file;
  const input = new PassThrough();
  const output = new PassThrough();
  const session = serve(input, output);
  const sendMessage = async (message) => {
    const response = new Promise((resolve) =>
      output.once("data", (data) => resolve(JSON.parse(data)))
    );
    input.write(JSON.stringify(message) + "\n");
    return response;
  };
  const call = (id) =>
    sendMessage({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "health" } });
  try {
    assert.equal((await call(10)).result.isError, false);
    assert.equal(seen.at(-1).auth, `Bearer ${token}`);
    const rotatedToken = "b".repeat(64);
    fs.writeFileSync(file, JSON.stringify({ version: 1, port, token: rotatedToken }), {
      mode: 0o600,
    });
    assert.equal((await call(11)).result.isError, false);
    assert.equal(
      seen.at(-1).auth,
      `Bearer ${rotatedToken}`,
      "live MCP session re-reads rotated desktop token"
    );
    for (const invalid of [null, 42, true, "invalid", {}]) {
      const response = await sendMessage(invalid);
      assert.equal(response.id, null);
      assert.equal(response.error.code, -32600);
    }
    assert.equal(
      (await call(12)).result.isError,
      false,
      "invalid input does not terminate the stdio session"
    );
  } finally {
    input.end();
    await session;
    if (previousDescriptor === undefined) delete process.env.WHISPRLOCAL_BRIDGE;
    else process.env.WHISPRLOCAL_BRIDGE = previousDescriptor;
  }
  fs.chmodSync(file, 0o644);
  assert.throws(() => readBridge(file), /private/);
  fs.chmodSync(file, 0o600);
  await new Promise((resolve) => server.close(resolve));
  await assert.rejects(invoke("health", {}, bridge), /not running/);
});
test("MCP negotiates a supported protocol and ignores notifications", async () => {
  const reply = await dispatch({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18" },
  });
  assert.equal(reply.protocolVersion, "2025-06-18");
  assert.deepEqual(reply.capabilities, { tools: {} });
  assert.equal(await dispatch({ jsonrpc: "2.0", method: "notifications/initialized" }), undefined);
});
