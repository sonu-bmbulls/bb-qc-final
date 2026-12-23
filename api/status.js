// ═════════════════════════════════════════════════════════════════════════════
// api/status.js — free health check for the status dot. It only looks at
// whether the keys are present; it never calls (or pays for) an AI request.
// ═════════════════════════════════════════════════════════════════════════════

import { lockConfigured, sendJson } from "./_lib/access.js";

export const config = { runtime: "nodejs", maxDuration: 5 };

export default function handler(req, res) {
  const key = (process.env.ANTHROPIC_API_KEY || "").trim().replace(/^["']|["']$/g, "");
  const ai = key.startsWith("sk-ant-");
  const lock = lockConfigured();
  return sendJson(res, 200, {
    ok: ai && lock,
    ai,
    lock,
    detail: !ai ? "The AI key is missing on the server." : !lock ? "The team code has not been set up yet." : "",
  });
}
