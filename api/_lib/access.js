// ═════════════════════════════════════════════════════════════════════════════
// api/_lib/access.js  (folders starting with "_" are NOT turned into routes)
//
// The lock on every paid route. BB Studio has no user accounts — instead the
// team shares ONE code. The browser sends it in the "x-bb-code" header and the
// server compares it with the TEAM_CODE (or ADMIN_CODE) environment variable.
// The codes live only in Vercel → Settings → Environment Variables, never in
// this (public) repository.
//
//   TEAM_CODE   editors — may run QC Check
//   ADMIN_CODE  admin   — may run QC Check and open the admin view
//
// If TEAM_CODE is not set the routes stay CLOSED (503), never open.
// ═════════════════════════════════════════════════════════════════════════════

import crypto from "crypto";

const clean = (v) => (v || "").trim().replace(/^["']|["']$/g, "").replace(/[\u200B-\u200D\uFEFF]/g, "");

function same(a, b) {
  // constant-time compare (hash first so lengths never leak or throw)
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function lockConfigured() {
  return clean(process.env.TEAM_CODE).length > 0;
}

/** "" (no access) | "team" | "admin" */
export function roleFor(code) {
  const given = clean(typeof code === "string" ? code : "");
  if (!given) return "";
  const admin = clean(process.env.ADMIN_CODE);
  const team = clean(process.env.TEAM_CODE);
  if (admin && same(given, admin)) return "admin";
  if (team && same(given, team)) return "team";
  return "";
}

export function sendJson(res, code, obj) {
  // raw statusCode/end — the res.status()/.json() helpers misbehaved on this runtime
  res.statusCode = code;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(obj));
}

/** Returns the role, or "" after having already answered 401 / 503. */
export function requireAccess(req, res) {
  if (!lockConfigured()) {
    sendJson(res, 503, {
      error: {
        type: "lock_not_configured",
        message: "QC Check is locked: the team code has not been set up yet. " +
          "(Admin: add TEAM_CODE under Vercel → Settings → Environment Variables, then redeploy.)",
      },
    });
    return "";
  }
  const header = req.headers["x-bb-code"];
  const role = roleFor(Array.isArray(header) ? header[0] : header);
  if (!role) {
    sendJson(res, 401, {
      error: { type: "team_code_required", message: "Team code missing or wrong. Enter the BB team code to use QC Check." },
    });
    return "";
  }
  return role;
}
