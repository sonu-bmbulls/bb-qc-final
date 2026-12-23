// Run with:  npm test
// Proves the paid routes are closed without the team code, and that a wrong
// code or a non-QC request never reaches (or pays for) the upstream service.
import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";

process.env.TEAM_CODE = "team-secret-1";
process.env.ADMIN_CODE = "admin-secret-2";
process.env.ANTHROPIC_API_KEY = "sk-ant-test";
process.env.ELEVENLABS_API_KEY = "el-test";
process.env.ACRCLOUD_HOST = "example.acrcloud.com";
process.env.ACRCLOUD_ACCESS_KEY = "k";
process.env.ACRCLOUD_ACCESS_SECRET = "s";

const anthropic = (await import("../api/anthropic/v1/messages.js")).default;
const eleven = (await import("../api/elevenlabs/v1/speech-to-text.js")).default;
const acr = (await import("../api/acrcloud/identify.js")).default;
const auth = (await import("../api/auth.js")).default;
const status = (await import("../api/status.js")).default;

let upstreamCalls = [];
globalThis.fetch = async (url, init) => {
  upstreamCalls.push({ url: String(url), init });
  return new Response(JSON.stringify({ upstream: true }), { status: 200, headers: { "content-type": "application/json" } });
};

function call(handler, { method = "POST", headers = {}, body, raw } = {}) {
  return new Promise((resolve) => {
    const req = raw ? Readable.from([raw]) : Readable.from([]);
    req.method = method; req.headers = headers; req.body = body;
    const out = { statusCode: 200, headers: {}, text: "" };
    const res = {
      set statusCode(v) { out.statusCode = v; }, get statusCode() { return out.statusCode; },
      setHeader: (k, v) => { out.headers[k.toLowerCase()] = v; },
      status(c) { out.statusCode = c; return res; },
      json(o) { out.text = JSON.stringify(o); resolve(out); },
      send(t) { out.text = String(t); resolve(out); },
      end(t) { out.text = String(t ?? ""); resolve(out); },
    };
    Promise.resolve(handler(req, res)).catch((e) => { out.statusCode = 599; out.text = String(e); resolve(out); });
  });
}
const qc = { model: "claude-sonnet-4-6", max_tokens: 4096, messages: [{ role: "user", content: "hi" }] };
const team = { "x-bb-code": "team-secret-1" };

test("AI route: no code → 401 and nothing is sent upstream", async () => {
  upstreamCalls = [];
  const r = await call(anthropic, { body: qc });
  assert.equal(r.statusCode, 401);
  assert.equal(upstreamCalls.length, 0);
});
test("AI route: wrong code → 401, nothing upstream", async () => {
  upstreamCalls = [];
  const r = await call(anthropic, { headers: { "x-bb-code": "guess" }, body: qc });
  assert.equal(r.statusCode, 401);
  assert.equal(upstreamCalls.length, 0);
});
test("AI route: team code + QC request → forwarded with the server key", async () => {
  upstreamCalls = [];
  const r = await call(anthropic, { headers: team, body: qc });
  assert.equal(r.statusCode, 200);
  assert.equal(upstreamCalls.length, 1);
  assert.equal(upstreamCalls[0].init.headers["x-api-key"], "sk-ant-test");
});
test("AI route: other model / huge output / streaming are refused even with the code", async () => {
  for (const bad of [{ ...qc, model: "claude-opus-4-1" }, { ...qc, max_tokens: 64000 }, { ...qc, stream: true }, { ...qc, messages: "x" }, null]) {
    upstreamCalls = [];
    const r = await call(anthropic, { headers: team, body: bad });
    assert.equal(r.statusCode, 400);
    assert.equal(upstreamCalls.length, 0);
  }
});
test("Speech + music routes: closed without the code, open with it", async () => {
  for (const h of [eleven, acr]) {
    upstreamCalls = [];
    assert.equal((await call(h, { raw: Buffer.from("audio") })).statusCode, 401);
    assert.equal(upstreamCalls.length, 0);
    const ok = await call(h, { headers: { ...team, "content-type": "audio/wav" }, raw: Buffer.from("audio") });
    assert.equal(ok.statusCode, 200);
    assert.equal(upstreamCalls.length, 1);
  }
});
test("auth: roles", async () => {
  assert.deepEqual(JSON.parse((await call(auth, { body: { code: "team-secret-1" } })).text), { ok: true, role: "team" });
  assert.deepEqual(JSON.parse((await call(auth, { body: { code: " admin-secret-2 " } })).text), { ok: true, role: "admin" });
  const bad = await call(auth, { body: { code: "nope" } });
  assert.equal(bad.statusCode, 401);
  assert.equal((await call(auth, { body: {} })).statusCode, 401);
});
test("status: free, reports ok, never calls upstream", async () => {
  upstreamCalls = [];
  const r = await call(status, { method: "GET" });
  assert.equal(JSON.parse(r.text).ok, true);
  assert.equal(upstreamCalls.length, 0);
});
test("no TEAM_CODE configured → routes stay CLOSED (503), not open", async () => {
  const saved = process.env.TEAM_CODE; delete process.env.TEAM_CODE;
  try {
    upstreamCalls = [];
    assert.equal((await call(anthropic, { headers: team, body: qc })).statusCode, 503);
    assert.equal((await call(anthropic, { headers: { "x-bb-code": "admin-secret-2" }, body: qc })).statusCode, 503);
    assert.equal(upstreamCalls.length, 0);
    assert.equal(JSON.parse((await call(status, { method: "GET" })).text).ok, false);
  } finally { process.env.TEAM_CODE = saved; }
});
