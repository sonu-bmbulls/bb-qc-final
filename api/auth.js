// ═════════════════════════════════════════════════════════════════════════════
// api/auth.js — checks a team code. POST { "code": "…" } → { ok, role }.
// Free (never calls a paid service). Wrong codes are answered slowly to make
// guessing impractical.
// ═════════════════════════════════════════════════════════════════════════════

import { lockConfigured, roleFor, sendJson } from "./_lib/access.js";

export const config = { runtime: "nodejs", maxDuration: 10 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return sendJson(res, 405, { error: { type: "method_not_allowed", message: "Only POST is supported" } });
  }
  if (!lockConfigured()) {
    return sendJson(res, 503, { ok: false, error: { type: "lock_not_configured", message: "The team code has not been set up yet." } });
  }
  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = {}; } }
  const code = body && typeof body.code === "string" ? body.code.slice(0, 200) : "";
  const role = roleFor(code);
  if (!role) {
    await sleep(1200);
    return sendJson(res, 401, { ok: false, error: { type: "wrong_code", message: "That code is not right. Check it and try again." } });
  }
  return sendJson(res, 200, { ok: true, role });
}
