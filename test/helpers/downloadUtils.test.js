const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter, getEventListeners } = require("events");
const { PassThrough } = require("stream");

function loadWithElectronMock(electron) {
  const electronPath = require.resolve("electron");
  const downloadUtilsPath = require.resolve("../../src/helpers/downloadUtils.js");
  const originalElectronCache = require.cache[electronPath];
  require.cache[electronPath] = { exports: electron };
  delete require.cache[downloadUtilsPath];
  return {
    downloadUtils: require(downloadUtilsPath),
    restore() {
      delete require.cache[downloadUtilsPath];
      if (originalElectronCache) require.cache[electronPath] = originalElectronCache;
      else delete require.cache[electronPath];
    },
  };
}

function loadWithNetFetch(fetchImpl) {
  return loadWithElectronMock({
    app: { isReady: () => false },
    net: { fetch: fetchImpl },
    session: { fromPartition: () => ({ fetch: fetchImpl }) },
  });
}

function mockDownload(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "download-timeout-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const destination = path.join(dir, "model.bin");
  const requests = [];
  const sent = new EventEmitter();
  function createRequest() {
    const request = new EventEmitter();
    request.headers = {};
    request.setHeader = (key, value) => {
      request.headers[key] = value;
    };
    request.abort = t.mock.fn();
    request.end = () => {
      requests.push(request);
      sent.emit("request", request);
    };
    return request;
  }
  const { downloadUtils, restore } = loadWithElectronMock({
    app: { isReady: () => false },
    session: { fromPartition: () => ({}) },
    net: { request: createRequest },
  });
  t.after(restore);
  return {
    ...downloadUtils,
    destination,
    requests,
    nextRequest: () => new Promise((resolve) => sent.once("request", resolve)),
  };
}

test("fetchJson sends the app User-Agent and returns the parsed body", async (t) => {
  const calls = [];
  const { downloadUtils, restore } = loadWithNetFetch(async (url, init) => {
    calls.push({ url, init });
    return Response.json({ tag_name: "v1" });
  });
  t.after(restore);

  assert.deepEqual(await downloadUtils.fetchJson("https://example.com/release.json"), {
    tag_name: "v1",
  });
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.headers["User-Agent"], "OpenWhispr/1.0");
});

// The status is the only thing standing between an error page and a caller that
// would otherwise treat a valid-looking JSON body as a successful response.
test("fetchJson rejects a non-2xx response even when its body is valid JSON", async (t) => {
  const { downloadUtils, restore } = loadWithNetFetch(async () =>
    Response.json({ error: "Entry not found" }, { status: 404 })
  );
  t.after(restore);

  await assert.rejects(
    () => downloadUtils.fetchJson("https://example.com/missing.json"),
    (error) => error.isHttpError === true && error.statusCode === 404
  );
});

test("fetchJson forwards caller init and keeps the User-Agent alongside caller headers", async (t) => {
  const calls = [];
  const { downloadUtils, restore } = loadWithNetFetch(async (url, init) => {
    calls.push({ url, init });
    return Response.json({});
  });
  t.after(restore);
  const signal = new AbortController().signal;

  await downloadUtils.fetchJson("https://example.com/pinned.json", {
    headers: { Accept: "application/vnd.github+json" },
    credentials: "omit",
    cache: "no-store",
    signal,
  });

  const { init } = calls[0];
  assert.equal(init.credentials, "omit");
  assert.equal(init.cache, "no-store");
  assert.equal(init.signal, signal);
  assert.deepEqual(init.headers, {
    "User-Agent": "OpenWhispr/1.0",
    Accept: "application/vnd.github+json",
  });
});

test("downloadFile times out before headers and ignores a late response", async (t) => {
  const { downloadFile, destination, nextRequest } = mockDownload(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const done = downloadFile("https://example.com/model", destination, {
    timeout: 50,
    maxRetries: 0,
  });
  const request = await nextRequest();
  t.mock.timers.tick(50);
  await assert.rejects(done, { code: "ETIMEDOUT" });
  assert.equal(request.abort.mock.callCount(), 1);
  const response = new PassThrough();
  response.statusCode = 200;
  response.headers = {};
  request.emit("response", response);
  response.end("late bytes");
  await new Promise((resolve) => response.once("end", resolve));
  assert.equal(response.listenerCount("data"), 0);
  assert.equal(fs.existsSync(destination + ".tmp"), false);
  assert.equal(fs.existsSync(destination), false);
});

test("native cancellation and deadlines interrupt pending downloads without retrying", async (t) => {
  const { downloadFile, destination, nextRequest, requests } = mockDownload(t);
  for (const timeout of [false, true]) {
    const controller = new AbortController();
    const { signal } = controller;
    const done = downloadFile("https://example.com/model", destination, { signal });
    const request = await nextRequest();
    controller.abort(timeout ? new DOMException("Deadline expired", "TimeoutError") : undefined);
    await assert.rejects(done, timeout ? { code: "TIMEOUT" } : { isAbort: true });
    assert.equal(request.abort.mock.callCount(), 1);
    assert.equal(getEventListeners(signal, "abort").length, 0);
  }
  assert.equal(requests.length, 2);
});

test("a timeout retries from the partial file and progress renews the stall timer", async (t) => {
  const { downloadFile, destination, nextRequest } = mockDownload(t);
  const { signal } = new AbortController();
  fs.writeFileSync(destination + ".tmp", "a");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const done = downloadFile("https://example.com/model", destination, { signal, maxRetries: 1 });
  const first = await nextRequest();
  t.mock.timers.tick(30_000);
  await new Promise(setImmediate);
  assert.equal(first.abort.mock.callCount(), 1);
  const retry = nextRequest();
  t.mock.timers.tick(1000);
  const second = await retry;
  assert.equal(second.headers.Range, "bytes=1-");
  const response = new PassThrough();
  response.statusCode = 206;
  response.headers = { "content-range": "bytes 1-2/3" };
  second.emit("response", response);
  t.mock.timers.tick(20_000);
  response.write("b");
  t.mock.timers.tick(20_000);
  response.end("c");
  await done;
  assert.equal(fs.readFileSync(destination, "utf8"), "abc");
  assert.equal(getEventListeners(signal, "abort").length, 0);
  t.mock.timers.tick(30_000);
  assert.equal(second.abort.mock.callCount(), 0);
});

test("manager cancellation during retry delay stops the retry and clears the partial file", async (t) => {
  const { downloadFile, createDownloadSignal, destination, nextRequest, requests } =
    mockDownload(t);
  const { signal, abort } = createDownloadSignal();
  fs.writeFileSync(destination + ".tmp", "a");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const done = downloadFile("https://example.com/model", destination, { signal });
  const request = await nextRequest();
  request.emit("error", Object.assign(new Error("Connection reset"), { code: "ECONNRESET" }));
  await new Promise(setImmediate);
  abort();
  await assert.rejects(done, { isAbort: true });
  assert.equal(requests.length, 1);
  assert.equal(signal.onAbort, null);
  assert.equal(fs.existsSync(destination + ".tmp"), false);
});

test("downloadFile waits for a cancelled write stream to close before removing its temp file", async (t) => {
  const { createDownloadSignal, downloadFile, destination, nextRequest } = mockDownload(t);
  const response = new PassThrough();
  response.statusCode = 200;
  response.headers = {};

  const originalCreateWriteStream = fs.createWriteStream;
  let releaseOpen;
  const openGate = new Promise((resolve) => (releaseOpen = resolve));
  let onOpenStarted;
  const openStarted = new Promise((resolve) => (onOpenStarted = resolve));
  const order = [];

  fs.createWriteStream = (filePath, options) => {
    const stream = originalCreateWriteStream(filePath, {
      ...options,
      fs: {
        open: (...args) => {
          const callback = args.at(-1);
          onOpenStarted();
          openGate.then(() => fs.open(...args.slice(0, -1), callback));
        },
        write: fs.write.bind(fs),
        writev: fs.writev.bind(fs),
        close: fs.close.bind(fs),
      },
    });
    stream.once("close", () => order.push("close"));
    return stream;
  };

  try {
    const { signal, abort } = createDownloadSignal();
    let settled = null;
    const done = downloadFile("https://example.com/model.bin", destination, {
      signal,
      maxRetries: 0,
    }).then(
      () => (settled = "resolved"),
      (error) => {
        order.push("rejected");
        settled = error;
      }
    );

    const request = await nextRequest();
    request.emit("response", response);
    await openStarted;
    abort();
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));

    assert.equal(settled, null, "cancellation must not settle while the open is still pending");

    releaseOpen();
    await done;

    assert.equal(settled.isAbort, true);
    assert.deepEqual(order, ["close", "rejected"]);
    assert.equal(
      fs.existsSync(`${destination}.tmp`),
      false,
      "the late open must not leave a temp file"
    );
  } finally {
    fs.createWriteStream = originalCreateWriteStream;
    releaseOpen();
  }
});
