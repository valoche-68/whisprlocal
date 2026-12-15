const assert = require("node:assert/strict");
const test = require("node:test");

const load = () => import("../../src/utils/urlUtils.ts");

test("a scheme-less endpoint is read as https, as the connection test does", async () => {
  const { withHttpsScheme } = await load();
  assert.equal(withHttpsScheme("stt.example.com/v1"), "https://stt.example.com/v1");
  assert.equal(withHttpsScheme("localhost:11434/v1"), "https://localhost:11434/v1");
  assert.equal(withHttpsScheme("192.168.1.20:8178"), "https://192.168.1.20:8178");
  assert.equal(withHttpsScheme("[::1]:8178"), "https://[::1]:8178");
  assert.equal(withHttpsScheme("  http://127.0.0.1:8178 "), "http://127.0.0.1:8178");
  assert.equal(withHttpsScheme("   "), "");
  for (const unsafe of [
    "file:/etc/passwd",
    "javascript:alert(1)",
    "mailto:user@example.com",
    "//evil.example.org",
    "not-a-host",
  ]) {
    assert.equal(withHttpsScheme(unsafe), unsafe, unsafe);
  }
});
