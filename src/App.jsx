// ═════════════════════════════════════════════════════════════════════════════
// BB QC STUDIO — App.jsx
//
// Single-file React app. Everything lives here:
//   1. CONFIG + THEME           — constants, colors
//   2. HELPERS                  — fmt, validation
//   3. ANALYSIS PIPELINE        — frame extraction + Claude vision API
//   4. UI COMPONENTS            — nav, upload, analyzing, results, timeline
//   5. MAIN APP                 — state machine + rendering
//
// The four hard rules baked into this build:
//   • TIMESTAMPS are integer seconds, captured from video.currentTime AFTER
//     each seek completes (so they reflect the actual frame on canvas, not
//     the requested time). First frame is forced to t=0 so the opening
//     reliably reads as 0:00.
//   • CLAUDE NEVER GUESSES timestamps. Each frame carries a [FRAME_METADATA]
//     block with locked index + timestamp; the prompt explicitly forbids
//     modification and the app's parser uses frameIndex for the canonical
//     timestamp lookup.
//   • REFERENCE BRIEF is injected into the system prompt verbatim when the
//     user fills the textarea on the upload screen.
//   • CONSISTENCY: temperature=0 in the API call + an EXHAUSTIVE-PASS
//     PROTOCOL section in the prompt that mandates the same scanning
//     routine on every run.
// ═════════════════════════════════════════════════════════════════════════════

import { useState, useRef, useCallback, useEffect, useMemo } from "react";
import ToolsHome from "./tools/ToolsHome.jsx";
import DesktopToolPage from "./tools/DesktopToolPage.jsx";
import { TOOL_BY_STAGE, TOOL_BY_ID } from "./tools/registry.js";

// ═════════════════════════════════════════════════════════════════════════════
// 1. CONFIG + THEME
// ═════════════════════════════════════════════════════════════════════════════

const API_URL = "/api/anthropic/v1/messages";

// ── Team access ───────────────────────────────────────────────────────────────
// QC Check spends paid AI credits, so the server only answers requests that carry
// the BB team code (checked on the server against Vercel's TEAM_CODE / ADMIN_CODE
// — see api/_lib/access.js). The code is typed once and remembered in this
// browser. The admin code also unlocks the admin view. Nothing secret lives here.
const CODE_KEY = "bbqc_code";
const ACCESS = { code: "", role: "" };     // role: "" (locked) | "team" | "admin"
try { ACCESS.code = localStorage.getItem(CODE_KEY) || ""; } catch { /* ignore */ }
function authHeaders(extra = {}) { return ACCESS.code ? { ...extra, "x-bb-code": ACCESS.code } : extra; }
function setAccess(code, role) {
  ACCESS.code = code || ""; ACCESS.role = role || "";
  try { if (ACCESS.code) localStorage.setItem(CODE_KEY, ACCESS.code); else localStorage.removeItem(CODE_KEY); } catch { /* ignore */ }
}
async function verifyCode(code) {
  if (import.meta.env.DEV) return { ok: true, role: "admin" };   // local dev server has no lock
  try {
    const res = await fetch("/api/auth", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) });
    const j = await res.json().catch(() => ({}));
    if (res.ok && j.ok) return { ok: true, role: j.role };
    return { ok: false, status: res.status, message: j?.error?.message || "That code is not right. Check it and try again." };
  } catch {
    return { ok: false, status: 0, message: "Can't reach the server. Check your internet and try again." };
  }
}
const API_TEMPERATURE = 0;               // 0 = deterministic-ish output; the single biggest
                                         // lever for run-to-run consistency
const DEFAULT_MODEL = "claude-sonnet-4-6"; // used by the connectivity probe + as a fallback

// ── SPEED MODES (the user picks one BEFORE scanning) ──────────────────────────
// Each mode is a pure data record that drives the WHOLE pipeline: which model,
// how densely to sample frames, how many parallel timeline segments to cut, the
// per-call response-token budget, whether to run the creative pass, and the HARD
// wall-clock cap that powers the live countdown + the abort guardrail.
//
// Model note: this app calls the Anthropic API (the /api/anthropic proxy), so the
// fast/cheap tier is Claude Haiku 4.5 and the high-intelligence tier is Claude
// Sonnet 4.6 — the current vision-capable IDs.
const MODES = {
  urgent: {
    id: "urgent",
    label: "Urgent Pass",
    icon: "⚡",
    blurb: "Objective errors only — spelling, grammar, safe-zones. Fast & cheap.",
    model: "claude-haiku-4-5",
    coverageFps: 1,            // sparse sampling = fewer frames = faster
    maxSegments: 3,
    maxTokens: 2048,           // small JSON payload → lower latency
    runCreative: false,        // skip creative/retention entirely
    priceIn: 1.0,              // Haiku 4.5 $/1M input
    priceOut: 5.0,             // Haiku 4.5 $/1M output
    capFormula: (dur) => Math.max(60_000, Math.round(dur) * 2_000),   // 60s → 120s cap
  },
  deep: {
    id: "deep",
    label: "Deep Audit",
    icon: "🔬",
    blurb: "Full audit — typos PLUS hooks, pacing, branding & creative retention.",
    model: "claude-sonnet-4-6",
    coverageFps: 2,
    maxSegments: 4,
    maxTokens: 8192,
    runCreative: true,
    priceIn: 3.0,              // Sonnet 4.6 $/1M input
    priceOut: 15.0,            // Sonnet 4.6 $/1M output
    capFormula: (dur) => Math.max(180_000, Math.round(dur) * 6_000),  // 60s → 360s cap
  },
};
const DEFAULT_MODE = "urgent";

// ── Divide & Conquer config ───────────────────────────────────────────────────
const SEGMENT_TARGET_SEC = 20;   // aim for ~20s per timeline segment (60s video → 3 segments)
const SEGMENT_OVERLAP_SEC = 1;   // 1s overlap so a caption on a seam isn't sliced in half
const SEGMENT_TIMEOUT_PAD = 1.4; // a segment's watchdog = its share of the cap × this

// ── Exhaustive scan config ───────────────────────────────────────────────────
// Within each segment we scan DENSELY and send frames in small BATCHES across
// parallel API calls. Small batches keep every call under the Vercel Hobby 10s
// limit AND the 4.5MB body limit. Duplicate findings (same caption across
// near-identical frames, or across the 1s segment overlaps) are merged by
// dedupeIssues after everything returns.
const COVERAGE_FPS = 2;          // default fps (each MODE overrides this per scan)
const MAX_TOTAL_FRAMES = 600;    // hard cap so very long videos don't explode cost/time
const BATCH_SIZE = 4;            // frames per API call — small = fast, fits Hobby 10s & 4.5MB
const BATCH_CONCURRENCY = 4;     // batches in flight at once (raised now segments run in parallel)
const BATCH_MAX_RETRIES = 5;     // retry 429 / 5xx / 504 per batch so NOTHING is silently dropped
const CREATIVE_FRAME_COUNT = 12; // sparse, evenly-spaced frames for the holistic creative pass
const MAX_FRAME_WIDTH = 1600;    // px; higher = clearer OCR. Small batches keep payloads safe
const FRAME_JPEG_QUALITY = 0.85; // higher = better OCR on small/stylized text

// ── Audio / speech-to-text (ElevenLabs Scribe) ────────────────────────────────
const STT_URL = "/api/elevenlabs/v1/speech-to-text";
const STT_MODEL = "scribe_v1";    // ElevenLabs Scribe batch model (90+ languages incl. Hindi)
const AUDIO_SAMPLE_RATE = 16000;  // mono 16kHz is plenty for ASR and keeps WAV small
const AUDIO_CHUNK_SEC = 90;       // 90s mono-16k WAV ≈ 2.9MB, under Vercel's 4.5MB body cap

// ── Music copyright pre-check (ACRCloud fingerprinting) ───────────────────────
const MUSIC_URL = "/api/acrcloud/identify";
const MUSIC_SAMPLE_SEC = 12;      // ACRCloud recommends ~10–15s samples
const MUSIC_MAX_SAMPLES = 3;      // intro / middle / outro — bounds cost & latency
const MUSIC_STATUS = {
  clear:           { label: "No known music match detected", color: "#10b981" },
  unknown_license: { label: "Music detected — license unknown", color: "#f59e0b" },
  possible:        { label: "Possible copyrighted music", color: "#f59e0b" },
  high:            { label: "High copyright risk", color: "#ef4444" },
  unverified:      { label: "Unable to verify music rights", color: "#94a3b8" },
};
const MUSIC_DISCLAIMER = "This is a pre-upload risk check, not a final YouTube copyright decision. YouTube may still detect claims after upload — verify your music license before publishing.";

// ── Animation verification ────────────────────────────────────────────────────
const VERIFY_WINDOW_SEC = 1.5;    // seconds of frames BEFORE a finding to include when verifying
const VERIFY_FORWARD_SEC = 6;     // seconds AHEAD to look — captions reveal progressively and lag
                                  // the voiceover, so the "missing" text often appears a few
                                  // seconds later; we must look far enough ahead to see it

// ── Review playback ───────────────────────────────────────────────────────────
// Clicking an issue keeps the EXACT issue timestamp on the card, but starts
// PLAYBACK this many seconds earlier so the reviewer gets a little lead-in context
// (was the caption/audio already present just before the flagged frame?).
const ISSUE_PREROLL_SEC = 1;

// ── Cost calculator (shown on the confirm screen before scanning) ─────────────
// Vision token usage is estimated from image dimensions: tokens ≈ (w × h) / 750.
// Per-mode $/1M pricing lives on each MODE above.
const PROMPT_TOKENS_PER_CALL = 2600; // approx tokens for the QC instruction text per call
const OUTPUT_TOKENS_PER_CALL = 350;  // rough average findings output per call

// ── Actual API usage tracking (admin cost dashboard) ──────────────────────────
// Every Anthropic response carries a real usage block. We accumulate the ACTUAL
// tokens used across a whole scan (all batches + creative + verification calls),
// compute the real cost, and append it to a persistent localStorage ledger that
// survives the 7-day scan purge — so admin spend totals are accurate, not estimated.
const USAGE_KEY = "bbqc_usage";
const USAGE_LIMIT = 5000;
let _usageAcc = null;
function usageBegin() { _usageAcc = { in: 0, out: 0, cacheRead: 0, cacheCreate: 0, calls: 0 }; }
function recordUsage(u) {
  if (!_usageAcc || !u) return;
  _usageAcc.in += u.input_tokens || 0;
  _usageAcc.out += u.output_tokens || 0;
  _usageAcc.cacheRead += u.cache_read_input_tokens || 0;
  _usageAcc.cacheCreate += u.cache_creation_input_tokens || 0;
  _usageAcc.calls += 1;
}
function usageEnd() { const a = _usageAcc; _usageAcc = null; return a; }
// Real cost from token counts — cache reads bill ~0.1× input, writes ~1.25× input.
function usageCost(u, mode) {
  if (!u || !mode) return 0;
  return (u.in / 1e6) * mode.priceIn
    + (u.cacheRead / 1e6) * mode.priceIn * 0.1
    + (u.cacheCreate / 1e6) * mode.priceIn * 1.25
    + (u.out / 1e6) * mode.priceOut;
}
function loadUsageLedger() {
  try { const a = JSON.parse(localStorage.getItem(USAGE_KEY) || "[]"); return Array.isArray(a) ? a : []; }
  catch { return []; }
}
function appendUsageLedger(entry) {
  try {
    const all = loadUsageLedger();
    all.push({ id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, ts: Date.now(), ...entry });
    localStorage.setItem(USAGE_KEY, JSON.stringify(all.slice(-USAGE_LIMIT)));
  } catch { /* ignore quota */ }
  return loadUsageLedger();
}
function clearUsageLedger() { try { localStorage.removeItem(USAGE_KEY); } catch { /* ignore */ } }

const CHECKS = [
  { id: "grammar",  label: "Grammar & Spelling",   icon: "✍️", desc: "Captions, titles, on-screen text" },
  { id: "safezone", label: "Safe Zone Compliance", icon: "📐", desc: "Text & logos within safe zones" },
  { id: "quality",  label: "Video Quality",        icon: "🎬", desc: "Resolution, motion, sharpness" },
  { id: "color",    label: "Color & Brand",        icon: "🎨", desc: "Color grading & cast detection" },
  { id: "audio",    label: "Audio Levels",         icon: "🔊", desc: "Not analyzed in vision mode" },
  { id: "metadata", label: "Metadata & Tags",      icon: "🏷️", desc: "Not analyzed in vision mode" },
];

const VALID_CHECK_IDS = new Set(["grammar", "safezone", "quality", "audio", "color", "metadata"]);
const VALID_SEVERITIES = new Set(["error", "warning", "info"]);
const VALID_CONFIDENCE = new Set(["high", "medium", "low"]);
// Where a finding's text lives: an intentional caption/subtitle/title overlay
// added in the edit, vs incidental text filmed in the shot (iPad/notebook
// handwriting, whiteboard, slide/document, app UI, signage). In "captions only"
// scope we drop "visual" findings so rough notes never read as QC errors.
const VALID_TEXT_SOURCE = new Set(["caption", "visual"]);
const SEVERITY_RANK = { error: 3, warning: 2, info: 1 };
// Only HIGH-confidence defects may be shown as "error". Medium caps at "warning",
// low caps at "info" — graded down, never hidden. Keeps the report trustworthy.
function gateSeverityByConfidence(severity, confidence) {
  const cap = confidence === "high" ? "error" : confidence === "medium" ? "warning" : "info";
  return SEVERITY_RANK[severity] <= SEVERITY_RANK[cap] ? severity : cap;
}

// ── Importance / triage (Frame.io-style) ──────────────────────────────────────
const VALID_PRIORITY = new Set(["required", "optional", "ignore"]);
const PRIORITY = {
  required: { label: "Required Fix", short: "REQUIRED", color: "#ef4444" },
  optional: { label: "Optional",     short: "OPTIONAL", color: "#f59e0b" },
  ignore:   { label: "Unnecessary",  short: "IGNORE",   color: "#94a3b8" },
};
// A finding's importance: the model's priority if valid, else derived from the
// confidence-gated severity. Drives the report's filters and the score.
function issuePriority(it) {
  if (it && VALID_PRIORITY.has(it.priority)) return it.priority;
  if (!it) return "optional";
  if (it.severity === "error") return "required";
  if (it.severity === "warning") return "optional";
  return "ignore";
}

// ── Three-tier classification (the report's primary axis) ─────────────────────
//   mistake — confirmed, must-fix (spelling/typo, trading term, brand, meaning-
//             changing wrong word). Only these affect the score.
//   review  — AI is NOT sure: uncertain audio mismatch, progressive caption
//             split, OCR misread of stylized text, medium/low confidence.
//   style   — client/editor choice: capitalization, all-caps vs Title Case,
//             lowercase Hinglish openings, romanization variants, consistency.
const VALID_TIER = new Set(["mistake", "review", "style"]);
const TIER = {
  mistake: { label: "Actual Mistake",  short: "MISTAKE", color: "#ef4444" },
  review:  { label: "Needs Review",    short: "REVIEW",  color: "#f59e0b" },
  style:   { label: "Optional Style",  short: "STYLE",   color: "#94a3b8" },
};
// Capitalization / case / opening-word findings are STYLE, never a hard mistake.
function isCapitalizationFinding(it) {
  if (it && it.kind === "caps") return true;
  const m = `${it?.msg || ""} ${it?.why || ""}`.toLowerCase();
  return /capitaliz|capital letter|uppercase|lower ?case|all[- ]?caps|title case|sentence case|opening word|first word .*(capital|upper|lower)|should be capitalized|styling( treatment)?/.test(m);
}
// Single source of truth for a finding's tier. Works with OR without it.tier
// (so older saved reports re-sort correctly). Deterministic overrides win over
// the model's own tier so the user's specific complaints are always honored.
function issueTier(it) {
  if (!it) return "review";
  if (it.forcedTier && VALID_TIER.has(it.forcedTier)) return it.forcedTier;   // verification override
  if (it.category === "creative_retention") return it.tier && VALID_TIER.has(it.tier) ? it.tier : "review";
  // 1) STYLE — capitalization, number formatting, romanization variants, consistency
  if (it.kind === "consistency" || it.kind === "formatting") return "style";
  if (isCapitalizationFinding(it)) return "style";
  if (isStyleVariant(it)) return "style";
  if (it.priority === "ignore") return "style";
  // 2) MISTAKE — a confirmed trading-term error always counts
  if (matchTradingTerm(it.captionText, `${it.msg || ""} ${it.fix || ""}`)) return "mistake";
  // 2b) MISTAKE — the frame-verification pass CONFIRMED this typo is real and
  //     stably visible (verified=true). It is no longer "uncertain", so it must
  //     NOT be held in Needs Review by the OCR-suspect rule below.
  if (it.verified && it.confidence !== "low") return "mistake";
  // 3) REVIEW — anything uncertain. Audio mismatches are CONTEXT-only now: the
  //    voiceover never forces a "mistake" — at most it flags a word to review.
  //    An OCR doubled-letter suspect only stays in review until it's verified.
  if (isOcrSuspect(it) && !it.verified) return "review";
  if (it.kind === "audio_mismatch") return "review";
  if (it.confidence === "low" || it.confidence === "medium") return "review";
  // 4) honor an explicit model tier of review/style if it set one
  if (it.tier === "review" || it.tier === "style") return it.tier;
  // 5) default — a high-confidence objective defect is a mistake
  if (it.priority === "required" || it.severity === "error") return "mistake";
  return "review";
}
const TIER_ORDER = { mistake: 0, review: 1, style: 2 };

// ── Devanagari scrubber ───────────────────────────────────────────────────────
// Output is LATIN HINGLISH ONLY, but Devanagari occasionally leaks into a field
// (most often audioText, e.g. "ऑफिशियल कन्फर्मेशन नहीं की है (official ... hai)").
// The prompt forbids it; this is the deterministic safety net. Strip the
// Devanagari run, keep the romanized remainder, and tidy the leftovers
// (empty quotes/parens, doubled spaces, space-before-punctuation).
function hasDevanagari(s) { return typeof s === "string" && /[ऀ-ॿ]/.test(s); }
function scrubDevanagari(s) {
  if (typeof s !== "string" || !hasDevanagari(s)) return s;
  return s
    .replace(/[ऀ-ॿ]+/g, "")
    .replace(/[“"'(]\s*[”")']/g, "")        // emptied quote/paren pairs
    .replace(/\(\s+/g, "(").replace(/\s+\)/g, ")")
    .replace(/\s+([.,;:!?)])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
}

// Soft / non-actionable findings: the model admits the text matches the audio or
// is likely intentional, then raises a "verify…" concern. These are noise (the
// editor can't act on "verify intent"). Kept separate from isNonIssue so the two
// intents stay readable.
function isSoftNonActionable(it) {
  const m = `${it.msg || ""} ${it.why || ""} ${it.fix || ""}`.toLowerCase();
  return /matches (the )?audio but|text matches audio but|may be intentional|verify intent|confirm.*(stylistic|intent)|verify if .*(should|is )|intentional animation reveal|animation reveal or caption hold|missing subject|context from (the )?(prior|previous) frame|incomplete without the subject|while technically correct|technically correct,? but|stands out in a hinglish|consider consistency with/i.test(m);
}

// Style / romanization variants and pure formatting prefs never change meaning,
// so they are never "required" — cap them at "optional". Precise triggers only,
// so genuine English typos (e.g. "operationa"→"operations") are NOT downgraded.
function isStyleVariant(it) {
  const m = `${it.msg || ""} ${it.why || ""}`.toLowerCase();
  return /\bvariant\b|non[- ]standard|informal|stylistic|romaniz|abbreviat|missing vowel|double[- ]letter|single[- ]e\b|one word|single word|compound word|two words|split by a space|should be joined|word segmentation/i.test(m);
}

// ── Trading-domain glossary ───────────────────────────────────────────────────
// This is a trading-EDUCATION brand: terms like "breakout" are core vocabulary,
// not generic words, so a split / joined / mis-hyphenated trading term is a
// REQUIRED brand-accuracy fix — never optional. Used two ways:
//   1. injected into the prompt so the model knows the domain vocabulary; and
//   2. a deterministic ESCALATOR (matchTradingTerm) that forces a matched finding
//      to "required", overriding the style-variant downgrade — so these are caught
//      CONSISTENTLY, not at the model's run-to-run discretion.
// `bad` = wrong forms seen in captions; `good` = the canonical/approved spelling.
const TRADING_TERMS = [
  { good: "BREAKOUT",     bad: ["break out"] },
  { good: "BREAKDOWN",    bad: ["break down"] },
  { good: "FAKEOUT",      bad: ["fake out"] },
  { good: "PULLBACK",     bad: ["pull back"] },
  { good: "RETEST",       bad: ["re test", "re-test"] },
  { good: "TRENDLINE",    bad: ["trend line"] },
  { good: "CANDLESTICK",  bad: ["candle stick"] },
  { good: "N-SHAPE",      bad: ["n shape", "n=shape", "n =shape", "n= shape"] },
];
// Flat vocabulary the model must treat as KNOWN-correct domain terms — it must
// NOT "fix" one of these when it is already spelled correctly.
const TRADING_VOCAB = [
  "breakout", "breakdown", "fakeout", "pullback", "retest", "trendline",
  "candlestick", "candle", "wick", "support", "resistance", "entry", "target",
  "stoploss", "scalping", "swing", "price action", "N-SHAPE pattern", "PE", "CE",
];
// Returns the canonical term object when a finding is about a WRONG trading-term
// form — the bad form is visible in the caption AND the fix/headline proposes the
// canonical one (so a legit verb phrase like "break out of the range", with no
// "breakout" correction, does NOT escalate). Else null.
function matchTradingTerm(captionText, correctionText) {
  const cap = ` ${(captionText || "").toLowerCase().replace(/\s+/g, " ")} `;
  const corr = (correctionText || "").toLowerCase().replace(/\s+/g, " ");
  for (const t of TRADING_TERMS) {
    for (const b of t.bad) {
      const re = new RegExp(`(^|[^a-z0-9])${reEsc(b.toLowerCase())}([^a-z0-9]|$)`, "i");
      if (re.test(cap) && corr.includes(t.good.toLowerCase())) return t;
    }
  }
  return null;
}

const T = {
  bg:        "#0a0608",
  bgPanel:   "rgba(255,255,255,0.025)",
  border:    "rgba(255,255,255,0.07)",
  borderHot: "rgba(220,38,38,0.35)",
  red:       "#dc2626",
  redBright: "#ef4444",
  redDeep:   "#991b1b",
  redLight:  "#fca5a5",
  redTint:   "rgba(220,38,38,0.08)",
  // Purple/violet accent — reserved for Creative & Retention findings so they
  // visually separate from the red QC technical findings without breaking the
  // dark-mode brand.
  purple:       "#a855f7",
  purpleBright: "#c084fc",
  purpleLight:  "#e9d5ff",
  purpleTint:   "rgba(168,85,247,0.08)",
  borderPurple: "rgba(168,85,247,0.35)",
  textDim:   "rgba(255,255,255,0.4)",
  textMute:  "rgba(255,255,255,0.6)",
  gradient:  "linear-gradient(135deg,#dc2626,#7f1d1d)",
  gradientPurple: "linear-gradient(135deg,#a855f7,#6b21a8)",
  gradientText: "linear-gradient(90deg,#ef4444,#fca5a5)",
};

const SEV = {
  error:   { dot: "#ef4444", badge: "rgba(239,68,68,0.15)",   badgeText: "#fca5a5", border: "rgba(239,68,68,0.3)",  bg: "rgba(239,68,68,0.06)",  label: "ERROR"   },
  warning: { dot: "#f59e0b", badge: "rgba(245,158,11,0.15)",  badgeText: "#fcd34d", border: "rgba(245,158,11,0.3)", bg: "rgba(245,158,11,0.06)", label: "WARN"    },
  info:    { dot: "#10b981", badge: "rgba(16,185,129,0.15)",  badgeText: "#6ee7b7", border: "rgba(16,185,129,0.3)", bg: "rgba(16,185,129,0.06)", label: "INFO"    },
};

// Two top-level categories. qc_technical = objective mistakes (typos, grammar,
// safe-zone). creative_retention = performance/creative-direction suggestions
// (pacing, hooks, missing animation, b-roll suggestions). Each finding belongs
// to exactly one category and is shown in the matching tab on the results page.
const CATEGORIES = {
  qc_technical: {
    label: "QC Baseline",
    icon: "⚠️",
    accent: "#ef4444",
    accentTint: "rgba(239,68,68,0.1)",
    border: "rgba(239,68,68,0.3)",
    desc: "Objective errors — typos, grammar, alignment",
  },
  creative_retention: {
    label: "Creative & Retention",
    icon: "💡",
    accent: "#c084fc",
    accentTint: "rgba(168,85,247,0.1)",
    border: "rgba(168,85,247,0.35)",
    desc: "Performance ideas — hooks, pacing, animation",
  },
};
const VALID_CATEGORIES = new Set(Object.keys(CATEGORIES));

// One-click brief presets. The user can still freely edit after applying one.
const PRESETS = [
  {
    id: "everything",
    icon: "✨",
    label: "Check Everything",
    text: "Perform an exhaustive, multi-pass QC review. Scan frame-by-frame for any spelling typos (especially in English/Hinglish overlays), awkward grammar, cut-off text, and safe-zone violations.",
  },
  {
    id: "subtitles",
    icon: "✍️",
    label: "Subtitles Audit",
    text: "Strictly focus on burned-in captions. Check for double-letter typos, incorrect sentence structures, missing punctuation, and layout alignment errors.",
  },
  {
    id: "retention",
    icon: "🎬",
    label: "Retention Mode",
    text: "Act as a creative director. Audit the first 3 seconds for a strong hook. Flag any sections longer than 2.5 seconds without a text animation, zoom, or cut to keep retention high.",
  },
];

// ═════════════════════════════════════════════════════════════════════════════
// 2. HELPERS
// ═════════════════════════════════════════════════════════════════════════════

function fmtTs(sec) {
  if (sec == null || !isFinite(sec)) return "—";
  const total = Math.max(0, Math.floor(sec));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

// Sort issues chronologically; null timestamps sink to the bottom.
function sortByTs(list) {
  return [...list].sort((a, b) => {
    if (a.ts == null && b.ts == null) return 0;
    if (a.ts == null) return 1;
    if (b.ts == null) return -1;
    return a.ts - b.ts;
  });
}

// ═════════════════════════════════════════════════════════════════════════════
// LOCAL WORKSPACE — per-user login (localStorage) + scan history (IndexedDB)
// No backend: the current user's name lives in localStorage; each scan (metadata
// + findings + the video blob) is stored in IndexedDB so reports reopen WITH
// playback. Everything older than 7 days is purged. History is per-browser.
// ═════════════════════════════════════════════════════════════════════════════
const USER_KEY = "bbqc_user";
const IDB_NAME = "bbqc";
const IDB_STORE = "scans";
const SCAN_RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // reports kept for 7 days

// No login any more (BB Studio is open to anyone with the link). Each browser
// still gets its own local workspace; "Team" unless a name was set earlier or
// via the ?as=<name> link. The name only labels this browser's reports — it gives
// no extra rights (the admin view needs the admin code, checked on the server).
const DEFAULT_USER = "Team";
function loadUser() {
  try {
    const q = new URLSearchParams(window.location.search).get("as");
    if (q && q.trim()) {
      localStorage.setItem(USER_KEY, q.trim());
      const url = new URL(window.location.href); url.searchParams.delete("as");
      window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    }
    return localStorage.getItem(USER_KEY) || DEFAULT_USER;
  } catch { return DEFAULT_USER; }
}
function storeUser(name) { try { localStorage.setItem(USER_KEY, name); } catch { /* ignore */ } }
function clearStoredUser() { try { localStorage.removeItem(USER_KEY); } catch { /* ignore */ } }
function stageFromHash() {
  const id = (window.location.hash || "").replace(/^#\/?/, "");
  if (!id) return null;
  if (id === "qc") return "dashboard";
  const t = TOOL_BY_ID[id];
  return t && t.status === "live" ? t.stage : null;
}
function setHash(id) {
  const target = id ? "#" + id : "";
  if ((window.location.hash || "") === target) return;
  window.history.pushState(null, "", window.location.pathname + window.location.search + target);
}
// Identity key: "sonu", "Sonu", "SONU", " soNu " all map to the SAME workspace.
function normalizeUser(name) { return (name || "").trim().replace(/\s+/g, " ").toLowerCase(); }

// ── QC MEMORY — per-user "learned corrections" (localStorage, no DB) ──────────
// Works exactly like a spell-checker's custom dictionary: a correction the editor
// teaches ONCE is injected into EVERY future scan's prompt (and, for the
// allow-list, enforced deterministically in code). Keyed by the SAME normalized
// identity as scans, so sonu / Sonu / SONU share one memory. Two lists:
//   • allow — words/phrases confirmed CORRECT → never flagged again ("Learn word")
//   • typos — wrong→right pairs the AI MISSED before → actively watched for
const MEMORY_KEY = "bbqc_memory";
const MEMORY_LIMIT = 200;                       // cap each list so the prompt stays small
const EMPTY_MEMORY = { allow: [], typos: [] };
function loadAllMemory() {
  try { return JSON.parse(localStorage.getItem(MEMORY_KEY) || "{}") || {}; } catch { return {}; }
}
function loadMemory(user) {
  const m = loadAllMemory()[normalizeUser(user)] || {};
  return { allow: Array.isArray(m.allow) ? m.allow : [], typos: Array.isArray(m.typos) ? m.typos : [] };
}
function saveMemory(user, mem) {
  if (!user) return;
  try {
    const all = loadAllMemory();
    all[normalizeUser(user)] = {
      allow: (mem.allow || []).slice(-MEMORY_LIMIT),
      typos: (mem.typos || []).slice(-MEMORY_LIMIT),
    };
    localStorage.setItem(MEMORY_KEY, JSON.stringify(all));
  } catch { /* ignore quota */ }
}
function normTerm(s) { return (s || "").trim().toLowerCase(); }
function reEsc(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

// ── Admin ─────────────────────────────────────────────────────────────────────
// Admin = this browser was unlocked with the ADMIN code (verified by the server).
// Admin sees every scan stored in THIS browser's IndexedDB.
function isAdmin() { return ACCESS.role === "admin"; }

// ── QC feedback log (same-device; localStorage) ───────────────────────────────
// The model-improvement signal: every admin correction is appended here so QC
// quality can be reviewed and the glossary/memory tuned over time.
const FEEDBACK_KEY = "bbqc_feedback";
const FEEDBACK_LIMIT = 2000;
const FEEDBACK_TYPES = [
  { id: "confirmed",       label: "Correct issue",   color: "#10b981" },
  { id: "false_positive",  label: "False positive",  color: "#ef4444" },
  { id: "missed",          label: "Missed issue",    color: "#f59e0b" },
  { id: "wrong_severity",  label: "Wrong severity",  color: "#a855f7" },
  { id: "wrong_timestamp", label: "Wrong timestamp", color: "#0ea5e9" },
];
const FEEDBACK_LABEL = Object.fromEntries(FEEDBACK_TYPES.map((t) => [t.id, t]));
function loadFeedback() {
  try { const a = JSON.parse(localStorage.getItem(FEEDBACK_KEY) || "[]"); return Array.isArray(a) ? a : []; }
  catch { return []; }
}
function logFeedback(entry) {
  try {
    const all = loadFeedback();
    all.push({ id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, ts: Date.now(), ...entry });
    localStorage.setItem(FEEDBACK_KEY, JSON.stringify(all.slice(-FEEDBACK_LIMIT)));
  } catch { /* ignore quota */ }
  return loadFeedback();
}
function clearFeedback() { try { localStorage.removeItem(FEEDBACK_KEY); } catch { /* ignore */ } }

// Deterministic allow-list guard: should this finding be suppressed because the
// editor already confirmed the word is correct? CONSERVATIVE on purpose — only
// touches "is this spelled/written right" kinds (never audio-mismatch / layout /
// creative), and only when an allowed term appears as a whole word in the caption.
// This means a real typo ("namsate") is still flagged even if "namaste" is allowed.
const ALLOWLIST_KINDS = new Set(["spelling", "grammar", "caps", "truncation", "consistency", "punctuation"]);
function isAllowlisted(issue, allow) {
  if (!issue || !allow || !allow.length) return false;
  if (issue.category === "creative_retention") return false;
  if (issue.kind && !ALLOWLIST_KINDS.has(issue.kind)) return false;
  const cap = normTerm(issue.captionText);
  if (!cap) return false;
  return allow.some((a) => {
    const t = normTerm(a.term);
    if (!t) return false;
    if (t.includes(" ")) return cap.includes(t);                         // phrase → substring
    return new RegExp(`(^|[^a-z0-9])${reEsc(t)}([^a-z0-9]|$)`, "i").test(cap); // word → whole-token
  });
}
function filterAllowlisted(issues, allow) {
  return (allow && allow.length) ? (issues || []).filter((i) => !isAllowlisted(i, allow)) : (issues || []);
}

function fmtDate(ms) {
  try { return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }); }
  catch { return "—"; }
}
function fmtClock(ms) {
  try { return new Date(ms).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }); }
  catch { return "—"; }
}
function daysLeft(ms) {
  return Math.max(0, Math.ceil((ms + SCAN_RETENTION_MS - Date.now()) / (24 * 60 * 60 * 1000)));
}

function idbOpen() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        const os = db.createObjectStore(IDB_STORE, { keyPath: "id" });
        os.createIndex("user", "user", { unique: false });
        os.createIndex("createdAt", "createdAt", { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function idbTx(mode, fn) {
  return idbOpen().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, mode);
    const store = tx.objectStore(IDB_STORE);
    let out;
    const r = fn(store);
    if (r) r.onsuccess = () => { out = r.result; };
    tx.oncomplete = () => { db.close(); resolve(out); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  }));
}
const idbGetAll = () => idbTx("readonly", (s) => s.getAll());
const idbGet = (id) => idbTx("readonly", (s) => s.get(id));
const idbDelete = (id) => idbTx("readwrite", (s) => s.delete(id));

async function saveScan(rec) {
  try { await idbTx("readwrite", (s) => s.put(rec)); return true; }
  catch (e) {
    // Quota exceeded (big video blob) → retry report-only so history still works.
    if (rec.blob) { try { await idbTx("readwrite", (s) => s.put({ ...rec, blob: null })); return true; } catch { /* */ } }
    console.warn("[BB QC] could not save scan:", e?.message);
    return false;
  }
}

// Export the report as a print-ready page (user saves as PDF). Opens a SEPARATE
// window with its own clean stylesheet — the live web report is never touched.
// Issues are ordered pending-first, then Mistake → Needs Review → Optional Style.
function exportReportPDF({ fileName, issues, doneIds, durationSec, score }) {
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const done = doneIds || new Set();
  const counts = { mistake: 0, review: 0, style: 0, done: 0 };
  for (const i of issues) { if (done.has(i.id)) counts.done++; else counts[issueTier(i)]++; }
  const rows = [...issues].sort((a, b) => {
    const da = done.has(a.id) ? 1 : 0, db = done.has(b.id) ? 1 : 0;
    if (da !== db) return da - db;                                  // pending first
    const pa = TIER_ORDER[issueTier(a)], pb = TIER_ORDER[issueTier(b)];
    if (pa !== pb) return pa - pb;                                  // mistake → review → style
    return (a.ts ?? 1e9) - (b.ts ?? 1e9);
  }).map((i) => {
    const t = issueTier(i), isDone = done.has(i.id);
    const status = isDone ? "DONE" : TIER[t].short;
    const col = isDone ? "#16a34a" : TIER[t].color;
    return `<tr class="${isDone ? "done" : ""}">
      <td class="ts">${esc(fmtTs(i.ts))}</td>
      <td><span class="pill" style="background:${col}22;color:${col};border:1px solid ${col}66">${status}</span></td>
      <td>
        <div class="msg">${esc(i.msg)}</div>
        ${i.captionText ? `<div class="sub"><b>Caption:</b> “${esc(i.captionText)}”</div>` : ""}
        ${i.audioText ? `<div class="sub"><b>Voiceover:</b> “${esc(i.audioText)}”</div>` : ""}
        ${i.why ? `<div class="sub"><b>Why:</b> ${esc(i.why)}</div>` : ""}
        ${i.fix ? `<div class="fix"><b>Fix:</b> ${esc(i.fix)}</div>` : ""}
      </td>
    </tr>`;
  }).join("");

  const html = `<!doctype html><html><head><meta charset="utf-8"><title>QC Report — ${esc(fileName)}</title>
  <style>
    *{box-sizing:border-box} body{font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#111;margin:0;padding:32px}
    h1{font-size:22px;margin:0 0 4px} .meta{color:#666;font-size:12px;margin-bottom:18px}
    .cards{display:flex;gap:10px;margin-bottom:20px;flex-wrap:wrap}
    .card{border:1px solid #e5e5e5;border-radius:10px;padding:10px 16px;min-width:84px}
    .card .n{font-size:22px;font-weight:800} .card .l{font-size:11px;color:#666}
    table{width:100%;border-collapse:collapse;font-size:12px}
    th{text-align:left;color:#888;font-size:10px;text-transform:uppercase;letter-spacing:.04em;border-bottom:2px solid #eee;padding:8px}
    td{border-bottom:1px solid #f0f0f0;padding:10px 8px;vertical-align:top}
    td.ts{font-family:monospace;color:#444;white-space:nowrap;width:48px}
    .pill{font-size:9px;font-weight:800;padding:2px 8px;border-radius:20px;white-space:nowrap}
    .msg{font-weight:600;margin-bottom:3px} .sub{color:#555;margin-top:2px} .fix{color:#b91c1c;margin-top:2px}
    tr.done{opacity:.5} tr.done .msg{text-decoration:line-through}
    @media print{body{padding:0}}
  </style></head><body>
    <h1>QC Report</h1>
    <div class="meta">${esc(fileName)} · ${esc(fmtTs(durationSec))} · ${issues.length} findings · generated ${new Date().toLocaleString()}</div>
    <div class="cards">
      <div class="card"><div class="n">${score}</div><div class="l">Score</div></div>
      <div class="card"><div class="n" style="color:#ef4444">${counts.mistake}</div><div class="l">Actual Mistakes</div></div>
      <div class="card"><div class="n" style="color:#f59e0b">${counts.review}</div><div class="l">Needs Review</div></div>
      <div class="card"><div class="n" style="color:#94a3b8">${counts.style}</div><div class="l">Optional Style</div></div>
      <div class="card"><div class="n" style="color:#16a34a">${counts.done}</div><div class="l">Done</div></div>
    </div>
    <table><thead><tr><th>Time</th><th>Status</th><th>Issue</th></tr></thead><tbody>${rows}</tbody></table>
    <script>window.onload=function(){setTimeout(function(){window.print();},300);};</script>
  </body></html>`;

  const w = window.open("", "_blank");
  if (!w) { alert("Please allow pop-ups for this site to export the PDF report."); return; }
  w.document.open(); w.document.write(html); w.document.close();
}

// List a user's scans (newest first) and purge anything past the 7-day window.
// Phase-1 internal beta: NO auto-delete — reports stay until admin removes them.
// Normal views hide soft-deleted records; admin can include them.
async function listUserScans(user) {
  let all = [];
  try { all = await idbGetAll(); } catch { return []; }
  const key = normalizeUser(user);
  return all
    .filter((r) => !r.deleted && normalizeUser(r.user) === key)
    .sort((a, b) => b.createdAt - a.createdAt);
}

// ADMIN: every scan in THIS browser (all users), newest first. Includes
// soft-deleted records (the admin UI filters them) so they can be restored.
async function listAllScans() {
  let all = [];
  try { all = await idbGetAll(); } catch { return []; }
  return all.sort((a, b) => b.createdAt - a.createdAt);
}

// Soft delete (Phase-1): mark deleted but keep the record (incl. cost/usage) for
// analytics. Admin can restore, or hard-delete to reclaim storage.
async function softDeleteScan(id) {
  try { const rec = await idbGet(id); if (rec) await saveScan({ ...rec, deleted: true, updatedAt: Date.now() }); } catch { /* ignore */ }
}
async function restoreScan(id) {
  try { const rec = await idbGet(id); if (rec) await saveScan({ ...rec, deleted: false, updatedAt: Date.now() }); } catch { /* ignore */ }
}
const hardDeleteScan = (id) => idbDelete(id);

// ── Usage caps (Phase-1 safety, admin-editable; 0 = no limit) ─────────────────
const CAPS_KEY = "bbqc_caps";
const DEFAULT_CAPS = { maxScansPerDay: 50, maxVideosPerDay: 0, maxDurationSec: 600, maxFileMb: 500, maxCostPerScan: 0 };
function loadCaps() { try { return { ...DEFAULT_CAPS, ...(JSON.parse(localStorage.getItem(CAPS_KEY) || "{}") || {}) }; } catch { return { ...DEFAULT_CAPS }; } }
function saveCaps(c) { try { localStorage.setItem(CAPS_KEY, JSON.stringify({ ...DEFAULT_CAPS, ...c })); } catch { /* ignore */ } }
function startOfToday() { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); }
function scansToday(user) {
  const t0 = startOfToday(), key = normalizeUser(user);
  return loadUsageLedger().filter((e) => e.ts >= t0 && normalizeUser(e.user) === key && !/\(resume\)\s*$/.test(e.fileName || "")).length;
}
function videosToday(user) {
  const t0 = startOfToday(), key = normalizeUser(user);
  const names = new Set(loadUsageLedger().filter((e) => e.ts >= t0 && normalizeUser(e.user) === key).map((e) => (e.fileName || "").replace(/\s*\(resume\)\s*$/, "")));
  return names.size;
}
// Returns a clean blocking message if a cap is hit (before any API spend), else null.
// `phase` "pre" runs before scanning (file size + daily counts); "duration" after we know length.
function capBlock({ user, fileSizeMb, durationSec, mode, phase }) {
  if (isAdmin(user)) return null;   // admin is exempt during internal beta
  const c = loadCaps();
  if (phase === "duration") {
    if (c.maxDurationSec > 0 && durationSec > c.maxDurationSec)
      return `This video is too long for the current internal beta limit (${fmtTs(c.maxDurationSec)} max). Please trim it or contact admin.`;
    if (c.maxCostPerScan > 0 && mode) {
      const est = estimateScanCost(durationSec, 1080, 1920, mode);
      if (est.cost > c.maxCostPerScan)
        return `This scan's estimated cost ($${est.cost.toFixed(2)}) exceeds the internal beta cap ($${c.maxCostPerScan.toFixed(2)}). Try Urgent mode or a shorter clip, or contact admin.`;
    }
    return null;
  }
  if (c.maxFileMb > 0 && fileSizeMb > c.maxFileMb)
    return `This file is too large for the internal beta limit (${c.maxFileMb} MB max). Please compress it or contact admin.`;
  if (c.maxScansPerDay > 0 && scansToday(user) >= c.maxScansPerDay)
    return `Daily scan limit reached (${c.maxScansPerDay}/day). Please contact admin.`;
  if (c.maxVideosPerDay > 0 && videosToday(user) >= c.maxVideosPerDay)
    return `Daily video limit reached (${c.maxVideosPerDay}/day). Please contact admin.`;
  return null;
}

// Pending Mistake / Review / Style counts for a saved report (excludes items the
// editor already marked done). Derives from the stored issues + doneIds via the
// tier classifier, so older reports re-sort into the new tiers automatically.
function scanTierCounts(rec) {
  const done = new Set(rec.doneIds || []);
  const c = { mistake: 0, review: 0, style: 0, done: 0 };
  for (const it of rec.issues || []) {
    if (done.has(it.id)) { c.done++; continue; }
    c[issueTier(it)]++;
  }
  return c;
}

// ═════════════════════════════════════════════════════════════════════════════
// 3. ANALYSIS PIPELINE
//
// This section was previously in src/videoAnalysis.js. Inlined here to keep
// everything in one file per the workflow request.
// ═════════════════════════════════════════════════════════════════════════════

// Seek a <video> element to a specific time and resolve when 'seeked' fires.
function seekTo(video, time) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      video.removeEventListener("seeked", onSeeked);
      reject(new Error("Seek timeout"));
    }, 5000);
    const onSeeked = () => {
      clearTimeout(timeout);
      video.removeEventListener("seeked", onSeeked);
      resolve();
    };
    video.addEventListener("seeked", onSeeked);
    video.currentTime = Math.min(Math.max(0, time), Math.max(0, video.duration - 0.05));
  });
}

/**
 * Extract N evenly-spaced frames from a video file as base64 JPEGs.
 *
 * RULE 1 of this build: timestamps are INTEGER SECONDS captured from
 * video.currentTime AFTER each seek completes. We round DOWN (floor)
 * rather than to-nearest so the first frame (currentTime ≈ 0.0) reliably
 * lands on second 0, not second 1.
 *
 * The first sample point is forced to t = 0 so the very opening frame is
 * always part of the analysis — title cards live there.
 */
async function extractFrames(file, coverageFps = COVERAGE_FPS, onProgress = () => {}) {
  const video = document.createElement("video");
  const url = URL.createObjectURL(file);
  video.src = url;
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";

  await new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("Video metadata timeout — browser may not support this format")),
      15000
    );
    video.onloadedmetadata = () => { clearTimeout(timeout); resolve(); };
    video.onerror = () => { clearTimeout(timeout); reject(new Error("Browser could not decode this video file")); };
  });

  const duration = isFinite(video.duration) && video.duration > 0 ? video.duration : 60;

  // Downscale to MAX_FRAME_WIDTH. Higher resolution = better OCR on small/
  // stylized text but more tokens/cost. Small batches let us keep this high.
  const scale = video.videoWidth > MAX_FRAME_WIDTH ? MAX_FRAME_WIDTH / video.videoWidth : 1;
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
  canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
  const ctx = canvas.getContext("2d");

  // ── DENSE sampling ──────────────────────────────────────────────────────
  // Sample COVERAGE_FPS frames per second so every distinct on-screen text
  // state is captured (capped at MAX_TOTAL_FRAMES for very long videos). The
  // first sample is forced to t=0 and the last lands near the end; the rest
  // are evenly spaced. Timestamps are kept at sub-second (2-decimal) precision
  // so frames within the same second stay distinct.
  const idealFrames = Math.ceil(duration * (coverageFps || COVERAGE_FPS));
  const targetFrames = Math.max(8, Math.min(MAX_TOTAL_FRAMES, idealFrames));
  const lastTs = Math.max(0.1, duration - 0.2);
  const requestedTimestamps = [];
  if (targetFrames === 1) {
    requestedTimestamps.push(0);
  } else {
    for (let i = 0; i < targetFrames; i++) {
      requestedTimestamps.push((lastTs * i) / (targetFrames - 1));
    }
  }

  // ── DETERMINISTIC capture ───────────────────────────────────────────────────
  // Label every frame with its FIXED TARGET timestamp (rounded to 2 decimals),
  // NOT the decoder-snapped video.currentTime. The snapped value drifts slightly
  // each run (decode timing), which changed the frame set and made the SAME video
  // produce DIFFERENT findings run-to-run. A fixed grid + fixed labels makes the
  // frame set identical on every run → far more consistent QC output.
  const frames = [];
  for (let i = 0; i < requestedTimestamps.length; i++) {
    const target = Math.max(0, Math.round(requestedTimestamps[i] * 100) / 100);
    onProgress({ phase: "extracting", current: i + 1, total: requestedTimestamps.length });
    try {
      await seekTo(video, target);
      // Wait for the decoded frame to actually paint before grabbing it.
      await new Promise(r => setTimeout(r, 80));
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL("image/jpeg", FRAME_JPEG_QUALITY);
      frames.push({ ts: target, data: dataUrl.split(",")[1] });
    } catch (e) {
      console.warn(`Frame at ${target.toFixed(2)}s failed:`, e.message);
    }
  }

  URL.revokeObjectURL(url);
  video.remove();

  if (frames.length === 0) throw new Error("Could not extract any frames from video");
  return { frames, duration };
}

// ── AUDIO → SPEECH-TO-TEXT (ElevenLabs Scribe) ───────────────────────────────
// Decode the file's audio to mono 16kHz in the browser, chunk it (Vercel 4.5MB
// body cap), and transcribe each chunk through the /api/elevenlabs proxy.
// Returns { text, words:[{text,start}] } with ABSOLUTE timestamps, or null if the
// file has no decodable audio track (we then just skip the audio cross-check).
async function decodeToMono(file, targetRate) {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  const arrayBuf = await file.arrayBuffer();
  const tmp = new AC();
  let decoded;
  try { decoded = await tmp.decodeAudioData(arrayBuf.slice(0)); }
  finally { try { tmp.close(); } catch { /* ignore */ } }
  const length = Math.max(1, Math.ceil(decoded.duration * targetRate));
  const offline = new OfflineAudioContext(1, length, targetRate);
  const src = offline.createBufferSource();
  src.buffer = decoded;
  src.connect(offline.destination);
  src.start(0);
  return offline.startRendering();   // mono AudioBuffer @ targetRate
}

// Encode a Float32 sample array as a 16-bit PCM mono WAV Blob.
function encodeWavMono(samples, sampleRate) {
  const dataSize = samples.length * 2;
  const ab = new ArrayBuffer(44 + dataSize);
  const view = new DataView(ab);
  const ws = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
  ws(0, "RIFF"); view.setUint32(4, 36 + dataSize, true); ws(8, "WAVE"); ws(12, "fmt ");
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); ws(36, "data");
  view.setUint32(40, dataSize, true);
  let off = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    off += 2;
  }
  return new Blob([ab], { type: "audio/wav" });
}

async function transcribeAudio(file, signal, onProgress = () => {}) {
  let rendered;
  try { rendered = await decodeToMono(file, AUDIO_SAMPLE_RATE); }
  catch (e) { console.warn("[BB QC] audio decode failed (skipping STT):", e.message); return null; }
  if (!rendered) return null;

  const sr = AUDIO_SAMPLE_RATE;
  const all = rendered.getChannelData(0);
  const chunkLen = AUDIO_CHUNK_SEC * sr;
  const nChunks = Math.max(1, Math.ceil(all.length / chunkLen));
  const words = [];
  let fullText = "";

  for (let c = 0; c < nChunks; c++) {
    if (signal?.aborted) break;
    const start = c * chunkLen;
    const slice = all.subarray(start, Math.min(all.length, start + chunkLen));
    const offsetSec = start / sr;
    const wav = encodeWavMono(slice, sr);

    const fd = new FormData();
    fd.append("model_id", STT_MODEL);
    fd.append("file", wav, `audio_${c}.wav`);
    try {
      const res = await fetch(STT_URL, { method: "POST", headers: authHeaders(), body: fd, signal });
      if (!res.ok) {
        const t = await res.text().catch(() => "");
        console.warn(`[BB QC] STT chunk ${c} failed ${res.status}: ${t.slice(0, 160)}`);
        continue;
      }
      const data = await res.json();
      if (data.text) fullText += (fullText ? " " : "") + data.text;
      for (const w of data.words || []) {
        if (w.type && w.type !== "word") continue;
        if (typeof w.text !== "string" || !w.text.trim()) continue;
        words.push({ text: w.text, start: (Number(w.start) || 0) + offsetSec });
      }
    } catch (e) {
      if (e.name === "AbortError") break;
      console.warn(`[BB QC] STT chunk ${c} error:`, e.message);
    }
    onProgress({ current: c + 1, total: nChunks });
  }

  if (!fullText && words.length === 0) return null;
  return { text: fullText.trim(), words };
}

// Build a compact, timestamped transcript string for the prompt, limited to the
// [loTs, hiTs] window (± 1s slack) so each batch only sees the audio overlapping
// its frames. Lines look like: "[m:ss] word word word…".
function transcriptWindow(transcript, loTs, hiTs) {
  if (!transcript) return "";
  const lo = loTs - 1, hi = hiTs + 1;
  const ws = (transcript.words || []).filter((w) => w.start >= lo && w.start <= hi);
  if (ws.length === 0) {
    return transcript.text && transcript.text.length < 600 ? transcript.text : "";
  }
  const lines = [];
  for (let i = 0; i < ws.length; i += 10) {
    const group = ws.slice(i, i + 10);
    lines.push(`[${fmtTs(group[0].start)}] ${group.map((w) => w.text).join(" ")}`);
  }
  return lines.join("\n");
}

// ── Pre-upload music copyright check (ACRCloud) ───────────────────────────────
// Decodes the audio, samples up to 3 windows (intro / middle / outro), and asks
// ACRCloud (via our signed serverless proxy) to identify any known commercial
// track. Returns { status, configured, matches:[{title,artists,album,score,window}] }.
// Non-fatal: if audio can't be decoded, the proxy isn't configured, or the request
// fails, it resolves to a benign "unverified" result. NOT YouTube Content ID.
async function checkMusicCopyright(file, signal) {
  let rendered;
  try { rendered = await decodeToMono(file, AUDIO_SAMPLE_RATE); }
  catch { return { status: "unverified", configured: true, matches: [], note: "Could not decode audio." }; }
  if (!rendered) return { status: "unverified", configured: true, matches: [], note: "No audio track." };

  const sr = AUDIO_SAMPLE_RATE;
  const data = rendered.getChannelData(0);
  const durSec = data.length / sr;
  const winLen = MUSIC_SAMPLE_SEC * sr;

  // Pick spread-out sample windows (intro/middle/outro), bounded by MUSIC_MAX_SAMPLES.
  let starts = [];
  if (durSec <= MUSIC_SAMPLE_SEC + 1) {
    starts = [0];
  } else {
    const n = Math.min(MUSIC_MAX_SAMPLES, Math.max(1, Math.floor(durSec / 18)));
    for (let i = 0; i < n; i++) {
      const center = durSec * ((i + 1) / (n + 1));
      starts.push(Math.max(0, Math.min(data.length - winLen, Math.floor((center - MUSIC_SAMPLE_SEC / 2) * sr))));
    }
  }
  starts = [...new Set(starts)];

  const raw = [];
  let anyOk = false, configured = true;
  for (const start of starts) {
    if (signal?.aborted) break;
    const slice = data.subarray(start, Math.min(data.length, start + winLen));
    const buf = await encodeWavMono(slice, sr).arrayBuffer();
    let res;
    try { res = await fetch(MUSIC_URL, { method: "POST", headers: authHeaders({ "Content-Type": "audio/wav" }), body: buf, signal }); }
    catch (e) { if (e.name === "AbortError") break; continue; }
    if (res.status === 503) { configured = false; break; }   // not set up
    if (!res.ok) continue;
    let j; try { j = await res.json(); } catch { continue; }
    anyOk = true;
    if (j?.status?.code === 0 && Array.isArray(j?.metadata?.music)) {
      const startTs = start / sr;
      for (const m of j.metadata.music.slice(0, 2)) {
        raw.push({
          title: m.title || "Unknown title",
          artists: (m.artists || []).map((a) => a.name).filter(Boolean).join(", ") || "Unknown artist",
          album: m.album?.name || "",
          label: m.label || "",
          score: typeof m.score === "number" ? m.score : null,
          window: `${fmtTs(startTs)}–${fmtTs(startTs + MUSIC_SAMPLE_SEC)}`,
        });
      }
    }
  }

  if (!configured) return { status: "unverified", configured: false, matches: [] };
  if (raw.length === 0) return { status: anyOk ? "clear" : "unverified", configured: true, matches: [] };

  // Dedupe by track, keep the highest score.
  const byKey = new Map();
  for (const m of raw) {
    const k = `${m.title}|${m.artists}`.toLowerCase();
    const ex = byKey.get(k);
    if (!ex || (m.score || 0) > (ex.score || 0)) byKey.set(k, m);
  }
  const matches = [...byKey.values()].sort((a, b) => (b.score || 0) - (a.score || 0));
  const top = matches[0].score;
  const status = top != null && top >= 85 ? "high" : top != null && top >= 60 ? "possible" : "unknown_license";
  return { status, configured: true, matches };
}

// ── Audio level QC (client-side loudness / peak / voice-vs-music) ─────────────
// Reuses the Web Audio decode pipeline (no API). Measures ITU-R BS.1770 K-weighted
// loudness (≈ LUFS), sample/true-peak, per-second short-term loudness, and — using
// the transcript word timestamps — a rough speech-vs-music balance. The raw
// measurements are returned; findings are derived against an editable platform
// preset in the UI, so switching YouTube↔Instagram is instant (no re-decode).
const AUDIO_QC_RATE = 48000;
const LOUDNESS_PRESETS = {
  youtube:   { label: "YouTube / Shorts",  lufs: -14, peak: -1 },
  instagram: { label: "Instagram / Reels", lufs: -15, peak: -1 },
};
// BS.1770 K-weighting biquad coefficients @ 48 kHz.
const KW1 = { b0: 1.53512485958697, b1: -2.69169618940638, b2: 1.19839281085285, a1: -1.69065929318241, a2: 0.73248077421585 };
const KW2 = { b0: 1.0, b1: -2.0, b2: 1.0, a1: -1.99004745483398, a2: 0.99007225036621 };
function biquad(x, c) {
  const y = new Float32Array(x.length);
  let z1 = 0, z2 = 0;
  for (let i = 0; i < x.length; i++) {
    const xn = x[i];
    const yn = c.b0 * xn + z1;
    z1 = c.b1 * xn - c.a1 * yn + z2;
    z2 = c.b2 * xn - c.a2 * yn;
    y[i] = yn;
  }
  return y;
}
const loudOf = (power) => -0.691 + 10 * Math.log10(power + 1e-12);   // mean-square → LUFS

async function analyzeAudioLevels(file, transcript, signal) {
  let rendered;
  try { rendered = await decodeToMono(file, AUDIO_QC_RATE); } catch { return null; }
  if (!rendered || signal?.aborted) return null;
  const sr = AUDIO_QC_RATE;
  const x = rendered.getChannelData(0);
  if (!x.length) return null;

  // Sample peak + a light 4× linear-oversample for an approximate TRUE peak.
  let peak = 0, peakIdx = 0;
  for (let i = 0; i < x.length; i++) { const a = Math.abs(x[i]); if (a > peak) { peak = a; peakIdx = i; } }
  let tpeak = peak;
  for (let i = 1; i < x.length; i++) {
    const a = x[i - 1], b = x[i];
    for (let k = 1; k < 4; k++) { const v = Math.abs(a + (b - a) * (k / 4)); if (v > tpeak) tpeak = v; }
  }
  const peakDb = peak > 0 ? 20 * Math.log10(peak) : -Infinity;
  const truePeakDb = tpeak > 0 ? 20 * Math.log10(tpeak) : -Infinity;

  // K-weighted signal → gated integrated loudness (400ms blocks, 100ms hop).
  const y = biquad(biquad(x, KW1), KW2);
  const blk = Math.round(0.4 * sr), hop = Math.round(0.1 * sr);
  const powers = [];
  for (let s = 0; s + blk <= y.length; s += hop) {
    let sum = 0; for (let i = s; i < s + blk; i++) sum += y[i] * y[i];
    powers.push(sum / blk);
  }
  let integratedLufs = -Infinity;
  if (powers.length) {
    let g = powers.filter((p) => loudOf(p) > -70);                 // absolute gate
    if (g.length) {
      const m1 = g.reduce((a, b) => a + b, 0) / g.length;
      const rel = loudOf(m1) - 10;                                  // relative gate
      const g2 = g.filter((p) => loudOf(p) > rel);
      const m2 = (g2.length ? g2 : g).reduce((a, b) => a + b, 0) / (g2.length || g.length);
      integratedLufs = loudOf(m2);
    }
  }

  // 1s short-term windows (for the timeline + voice/music split).
  const wordTimes = (transcript?.words || []).map((w) => w.start);
  const windows = [];
  for (let s = 0, t = 0; s < y.length; s += sr, t++) {
    const end = Math.min(y.length, s + sr);
    let sum = 0; for (let i = s; i < end; i++) sum += y[i] * y[i];
    const speech = wordTimes.some((wt) => wt >= t - 0.3 && wt < t + 1.3);
    windows.push({ t, lufs: Math.max(-60, loudOf(sum / (end - s))), speech });
  }
  const med = (arr) => { if (!arr.length) return null; const s = [...arr].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
  const speechL = windows.filter((w) => w.speech && w.lufs > -50).map((w) => w.lufs);
  const musicL = windows.filter((w) => !w.speech && w.lufs > -50).map((w) => w.lufs);

  return {
    integratedLufs, peakDb, truePeakDb, peakTime: peakIdx / sr,
    durationSec: x.length / sr, windows,
    speechMedian: med(speechL), musicMedian: med(musicL), hasSpeech: speechL.length > 0,
  };
}

// Pure: derive user-facing findings + overall status from raw measurements and the
// selected platform target. Re-run cheaply when the user switches presets.
function deriveAudioFindings(m, target) {
  if (!m) return { status: "review", findings: [] };
  const findings = [];
  if (isFinite(m.truePeakDb) && m.truePeakDb >= target.peak) {
    findings.push({ level: "warn", title: "Audio peak warning", at: m.peakTime,
      msg: "Audio peaks near maximum and may distort after upload.",
      suggestion: "Lower the master volume or add a limiter.",
      tech: `True peak ≈ ${m.truePeakDb.toFixed(1)} dBTP (ceiling ${target.peak} dBTP)` });
  }
  if (isFinite(m.integratedLufs) && m.integratedLufs > target.lufs + 1.5) {
    findings.push({ level: "warn", title: "Overall volume above recommended",
      msg: "The whole video is louder than the recommended upload level.",
      suggestion: `Lower the master by about ${Math.round(m.integratedLufs - target.lufs)} dB.`,
      tech: `Integrated ≈ ${m.integratedLufs.toFixed(1)} LUFS (target ${target.lufs} LUFS)` });
  }
  // Loudest sustained music-only section (≥2s) clearly above the speaker.
  if (m.hasSpeech && m.speechMedian != null && m.musicMedian != null && m.musicMedian > m.speechMedian + 1.5) {
    let best = null, run = null;
    for (const w of m.windows) {
      const loudMusic = !w.speech && w.lufs > m.speechMedian + 1.5;
      if (loudMusic) { if (!run) run = { from: w.t, to: w.t + 1 }; else run.to = w.t + 1; }
      else { if (run && (!best || run.to - run.from >= best.to - best.from)) best = run; run = null; }
    }
    if (run && (!best || run.to - run.from >= best.to - best.from)) best = run;
    findings.push({ level: "warn", title: "Music louder than voice", from: best?.from, to: best?.to,
      msg: "Background music is as loud as — or louder than — the speaker in places.",
      suggestion: "Lower background music by about 3–5 dB under the voice.",
      tech: `Music ≈ ${m.musicMedian.toFixed(1)} vs voice ≈ ${m.speechMedian.toFixed(1)} LUFS` });
  } else if (m.hasSpeech && m.speechMedian != null && m.speechMedian < target.lufs - 8) {
    findings.push({ level: "info", title: "Voice is on the quiet side",
      msg: "The speaker's voice is quieter than ideal.",
      suggestion: "Raise the voice track or reduce the music.",
      tech: `Voice ≈ ${m.speechMedian.toFixed(1)} LUFS` });
  }
  let status;
  if (!isFinite(m.integratedLufs)) status = "review";
  else if (findings.some((f) => f.level === "warn")) status = "issues";
  else if (!m.hasSpeech) status = "review";
  else status = "good";
  return { status, findings };
}
const AUDIO_STATUS = {
  good:   { label: "Good audio balance", color: "#10b981" },
  issues: { label: "Audio needs attention", color: "#f59e0b" },
  review: { label: "Needs manual review", color: "#94a3b8" },
};

/**
 * Send extracted frames to Claude with the strict QC prompt.
 *
 * Rules 2, 3, 4 of this build are enforced here:
 *   • Each frame is prefixed with a [FRAME_METADATA] text block holding the
 *     locked index + timestamp. The prompt forbids any modification.
 *   • Reference brief is injected verbatim into a dedicated prompt section
 *     when non-empty.
 *   • temperature=0 + an EXHAUSTIVE-PASS PROTOCOL section in the prompt
 *     mandate the same scanning routine every run.
 */

// Abort-aware sleep used by the retry backoff.
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException("Aborted", "AbortError"));
    const t = setTimeout(() => { cleanup(); resolve(); }, ms);
    const onAbort = () => { cleanup(); reject(new DOMException("Aborted", "AbortError")); };
    const cleanup = () => { clearTimeout(t); signal?.removeEventListener("abort", onAbort); };
    signal?.addEventListener("abort", onAbort);
  });
}

// POST to the messages API, retrying transient failures (429 rate-limit, 5xx,
// 504 Vercel-function-timeout, network blips) with exponential backoff that
// honours the server's Retry-After header. This is THE fix for silently
// dropped batches: a rate-limited call now waits and retries instead of
// vanishing. Throws on a non-retryable error or once retries are exhausted, so
// the caller can count the failure rather than pretend it found nothing.
async function postMessages(body, signal, maxRetries = BATCH_MAX_RETRIES) {
  let attempt = 0;
  while (true) {
    let res;
    try {
      res = await fetch(API_URL, {
        method: "POST",
        headers: authHeaders({ "Content-Type": "application/json" }),
        signal,
        body: JSON.stringify(body),
      });
    } catch (e) {
      if (e.name === "AbortError") throw e;
      if (attempt >= maxRetries) throw e;       // network error — retry
      await sleep(Math.min(1000 * 2 ** attempt, 20000) + Math.round(attempt * 137), signal);
      attempt++;
      continue;
    }

    if (res.ok) return res;
    // The server no longer accepts our team code (changed, or never entered) → re-lock.
    if (res.status === 401) window.dispatchEvent(new Event("bbqc-locked"));

    const retryable = res.status === 429 || res.status === 408 || res.status >= 500;
    if (retryable && attempt < maxRetries) {
      const retryAfter = parseFloat(res.headers.get("retry-after"));
      const waitMs = Number.isFinite(retryAfter)
        ? retryAfter * 1000
        : Math.min(1500 * 2 ** attempt, 30000) + Math.round(attempt * 137);
      await sleep(waitMs, signal);
      attempt++;
      continue;
    }
    return res; // non-retryable, or out of retries — caller surfaces the error
  }
}

async function analyzeFrames(frames, duration, signal, referenceBrief = "", pass = "technical", opts = {}) {
  if (!frames || frames.length === 0) throw new Error("No frames to analyze");

  const model = opts.model || DEFAULT_MODEL;
  const maxTokens = opts.maxTokens || 4096;
  const briefClean = (referenceBrief || "").trim();
  const hasBrief = briefClean.length > 0;
  const isCreative = pass === "creative";
  const transcript = opts.transcript || null;
  const captionScope = opts.captionScope === "all" ? "all" : "captions"; // default: captions only
  const memRaw = opts.memory || null;
  const memory = (!isCreative && memRaw && ((memRaw.allow?.length || 0) + (memRaw.typos?.length || 0) > 0)) ? memRaw : null;
  const loTs = frames[0]?.ts ?? 0;
  const hiTs = frames[frames.length - 1]?.ts ?? loTs;
  const audioText = (!isCreative && transcript) ? transcriptWindow(transcript, loTs, hiTs) : "";

  // VOLATILE — which text gets QC'd this pass. Kept in the USER message so the
  // big static system block stays byte-identical and prompt-cache-stable.
  const scopeBlock = captionScope === "all"
    ? `═══════════════════════════════════════════════════════════════════════════
TEXT SCOPE FOR THIS PASS = ALL ON-SCREEN TEXT (user opted in)
═══════════════════════════════════════════════════════════════════════════
Check EVERY visible piece of text — captions/subtitles AND incidental in-shot text
(iPad/notebook handwriting, whiteboard, slide/document, app UI, charts, signage).
Set "textSource" correctly on each finding ("caption" or "visual").`
    : `═══════════════════════════════════════════════════════════════════════════
TEXT SCOPE FOR THIS PASS = CAPTIONS / SUBTITLES ONLY (default)
═══════════════════════════════════════════════════════════════════════════
Evaluate ONLY intentional caption / subtitle / title-card overlays. IGNORE
incidental in-shot text — handwriting on an iPad or notebook, whiteboard or rough
planning notes, slide / document text, app or website UI, chart labels, and
background signage. Do NOT emit ANY finding (spelling, grammar, punctuation,
capitalization, or audio mismatch) on that text — unless the audit instructions
below explicitly ask for it. Every finding you DO emit must have
"textSource": "caption". See the SCOPE GUARD rule in the system instructions.`;

  // VOLATILE — the editor's learned corrections (allow-list + known typos). Kept
  // in the USER message so the cached system block stays byte-identical. Functions
  // like a spell-checker's custom dictionary fed back to the model every scan.
  const memoryBlock = memory ? `═══════════════════════════════════════════════════════════════════════════
EDITOR'S LEARNED CORRECTIONS — AUTHORITATIVE, APPLY ON EVERY PASS
═══════════════════════════════════════════════════════════════════════════
The editor has manually corrected this QC system before. Honor it exactly.${memory.allow?.length ? `

ALWAYS-CORRECT TEXT — confirmed correct by the editor. Treat these EXACTLY like
dictionary words: NEVER flag them as spelling / grammar / typo errors, even inside
Hinglish. (A genuinely different misspelling of the same word is still an error.)
${memory.allow.map((a) => `  • "${a.term}"${a.note ? ` — ${a.note}` : ""}`).join("\n")}` : ""}${memory.typos?.length ? `

KNOWN MISTAKES TO CATCH — the editor reported these were MISSED in earlier scans.
If the WRONG (left) form appears on screen, you MUST flag it as an "error" and give
the right (corrected) form as the fix:
${memory.typos.map((t) => `  • "${t.wrong}" → "${t.right}"`).join("\n")}` : ""}` : "";

  // ── PASS DIRECTIVE ──────────────────────────────────────────────────────────
  // VOLATILE — tells the model which job THIS call is doing. Lives in the USER
  // message, never in the cached system block (req #4).
  const directive = isCreative
    ? `═══════════════════════════════════════════════════════════════════════════
THIS PASS = CREATIVE / RETENTION ONLY
═══════════════════════════════════════════════════════════════════════════
These frames are evenly sampled across the ENTIRE video so you can judge pacing,
hooks and retention holistically. For THIS pass, emit ONLY "creative_retention"
findings (pacing, hook strength, CTA, visual variety). Do NOT emit spelling/
grammar/typo/safe-zone findings — a separate exhaustive text pass handles those.`
    : `═══════════════════════════════════════════════════════════════════════════
THIS PASS = TECHNICAL TEXT QC ONLY
═══════════════════════════════════════════════════════════════════════════
These frames are a small CONSECUTIVE SLICE of a longer video being scanned
exhaustively. For THIS pass, emit ONLY objective "qc_technical" findings
(spelling, repeated-letter typos, grammar, punctuation, capitalization, line
breaks, layout/safe-zone, visual artifacts, consistency). Do NOT comment on
pacing, hooks, retention or whole-video creative direction — a separate creative
pass handles that. Scan every word in every frame.`;

  // ── Content array ─────────────────────────────────────────────────────────
  // content[0] = VOLATILE per-call header (directive + frame count + duration +
  // optional user brief). Frames are appended after it. The big STATIC ruleset
  // goes in `system` below so it is cached, not re-sent, on every batch (req #4).
  const content = [];
  content.push({
    type: "text",
    text: `${directive}

${scopeBlock}${memoryBlock ? `

${memoryBlock}` : ""}

You will receive a sequence of ${frames.length} frames (video total duration ${Math.round(duration)} seconds). Each frame is immediately preceded by a [FRAME_METADATA] block containing its locked frame index and timestamp — copy them verbatim.${hasBrief ? `

═══════════════════════════════════════════════════════════════════════════
USER-PROVIDED AUDIT INSTRUCTIONS — CROSS-REFERENCE STRICTLY
═══════════════════════════════════════════════════════════════════════════
Cross-reference every frame against these instructions IN ADDITION to every
standard QC rule. If the user indicates a number of errors, or that errors
definitely exist, do an exhaustive, highly rigorous pass — re-read every frame
and keep scanning until every defect is catalogued. Choose the right category
per the brief (creative direction / retention / hooks / pacing → creative_retention;
typos / grammar / specific words → qc_technical; both → split). Wrong prices,
names or dates → "error", qc_technical. Tone/phrasing deviations → "warning",
qc_technical. In the "fix" field, explicitly reference the user's instruction.

THE USER'S INSTRUCTIONS (authoritative for this video):
<user_instructions>
${briefClean}
</user_instructions>` : ""}${audioText ? `

═══════════════════════════════════════════════════════════════════════════
AUDIO TRANSCRIPT (voiceover — speech-to-text, THIS time window)
═══════════════════════════════════════════════════════════════════════════
What the VOICEOVER actually says, time-aligned. It may be Hindi (Devanagari) or
romanized and may contain minor ASR errors. Use it ONLY for the AUDIO vs
ON-SCREEN TEXT cross-check described in the rules.

${audioText}` : ""}`,
  });

  // ── STATIC instruction block (cached) ───────────────────────────────────────
  // Identical bytes on every call → prompt-cache hit after the first write
  // (req #4). NO per-call variables in here. (The glossary lines below are built
  // from module-level constants, so the bytes are still identical every call.)
  const tradingRules = TRADING_TERMS.map((t) => `  • "${t.bad.join('" / "')}" → "${t.good}"`).join("\n");
  const tradingVocabLine = TRADING_VOCAB.join(", ");
  const systemText = `You are an eagle-eyed Post-Production QC Specialist for SOCIAL MEDIA video content — reels, shorts, brand promos, real-estate spots, paid-social ads. Your reviewers are CD-level finicky. Editors send you their export expecting you to catch every text mistake they missed at 2am during their final render.

The user message states which pass this is (technical text QC, or creative / retention) and how many frames you are receiving. Each frame is immediately preceded by a [FRAME_METADATA] block containing its locked frame index and timestamp.

═══════════════════════════════════════════════════════════════════════════
LANGUAGE OF OUTPUT — LATIN HINGLISH ONLY (ABSOLUTE)
═══════════════════════════════════════════════════════════════════════════
Every finding ("msg" and "fix") MUST be written in LATIN script only. NEVER
output Devanagari / Hindi characters anywhere — no शब्दों, no फॉरेक्स, no
मज़बूत, none. Always transliterate Hindi to Latin Hinglish instead:
  • शब्दों → "shabdon"    • फॉरेक्स → "forex"    • मज़बूत → "mazboot"
  • नींव → "neev"         • रिज़र्व → "reserves"  • माने → "maane"
This applies to quoting the AUDIO too: write what the voiceover says in Latin
Hinglish, never in Devanagari. A finding that contains any Devanagari character
is INVALID.

═══════════════════════════════════════════════════════════════════════════
TIMESTAMP RULE — NON-NEGOTIABLE
═══════════════════════════════════════════════════════════════════════════
Each frame has a hardcoded, designated timestamp metadata property in its
[FRAME_METADATA] block. You are STRICTLY FORBIDDEN from estimating,
modifying, calculating, or guessing any timestamp.

Your JSON response MUST use the exact, identical timestamp provided in the
[FRAME_METADATA] block of the frame where the issue is visually captured.
Copy it verbatim from the metadata. If [FRAME_METADATA] says "timestamp=12.33",
your JSON's "timestamp" field for any finding in that frame is exactly 12.33.
Do not round it, do not change it — copy the exact value, decimals and all.

Also include the frameIndex from the metadata block, verbatim, for every
finding. The pair (frameIndex, timestamp) must match an actual metadata
block you were given — do not invent combinations.

═══════════════════════════════════════════════════════════════════════════
LANGUAGES YOU MUST SCAN — ESPECIALLY HINGLISH
═══════════════════════════════════════════════════════════════════════════
A lot of the content is HINGLISH (Hindi in English script — "Jab palm
Jebel Ali complete hoga", "Studio start karenge", "Maan lo koi", "Entry
kaise milegi"). Scan Hinglish text with EXACTLY the same rigor as English.

Critical: an English-spelled word inside a Hinglish sentence MUST still
be spelled correctly in English. If the line is "Jab palm Jebel Ali
compaaaete hoga", "compaaaete" is an English misspelling of "complete"
and you flag it — the surrounding Hinglish does NOT excuse it.

═══════════════════════════════════════════════════════════════════════════
CAPTION / SUBTITLE TEXT vs INCIDENTAL VISUAL TEXT — SCOPE GUARD (READ FIRST)
═══════════════════════════════════════════════════════════════════════════
A frame often contains text that is NOT a caption: handwriting on an iPad or
notebook, whiteboard notes, rough planning text, slide / PDF / document text,
app or website UI, chart labels, product packaging, and background signage. This
is part of the VISUAL CONTENT being filmed — it is NOT the subtitle/caption layer
the editor burned in for the viewer, and it is usually rough by nature.

The USER MESSAGE states the TEXT SCOPE for this pass:
  • "captions only" (DEFAULT) → evaluate ONLY intentional caption / subtitle /
    title-card overlays. Do NOT treat handwriting, iPad / notebook writing,
    whiteboard content, slide / document text, app UI text, chart labels, or
    background text as a QC error — say NOTHING about it (no spelling, grammar,
    punctuation, capitalization, or audio-mismatch finding on incidental text),
    UNLESS the user's audit instructions explicitly ask you to check that text.
  • "all on-screen text" → evaluate every visible piece of text in the frame.

HOW TO TELL A CAPTION APART (use these cues):
  • Placement — captions sit as a dedicated lower-third / center overlay band, or
    a styled title card; not handwritten inside a device or on paper.
  • Styling — captions use a consistent edit font / box / stroke / shadow added in
    post; incidental text wears the native look of its surface (handwriting, a UI
    font, a slide template, printed packaging).
  • Source — if the text lives INSIDE a filmed object (an iPad screen, a notebook
    page, a whiteboard, a laptop window, a poster), it is incidental visual text.
  • Intent — a caption restates / supports the voiceover for the viewer;
    incidental text is just whatever happened to be in the shot.
When genuinely unsure, and the text is NOT a clean lower-third / title overlay,
default to treating it as incidental and do NOT flag it — this is what prevents
rough notes and explanation text from becoming false errors.

For every finding, set "textSource": "caption" for caption / subtitle / title
overlay text, or "visual" for incidental in-shot text. In "captions only" scope
you should normally emit ZERO "visual" findings.

═══════════════════════════════════════════════════════════════════════════
REPEATED-LETTER TYPOS — FLAG THE REAL ONES, NOT OCR MISREADS
═══════════════════════════════════════════════════════════════════════════
A word with 3+ consecutive identical letters is normally a typo — flag it:

  • "Stuudio"       → "Studio"
  • "Exxxxpo"       → "Expo"
  • "laaaaunch"     → "launch"
  • "compaaaete"    → "complete"
  • "Receeive"      → "Receive"
  • "Buuuilding"    → "Building"

BUT — READ THE TEXT, DO NOT HALLUCINATE A DOUBLED LETTER. Stylized overlay text
(bold, white-outlined, drop-shadow, italic, motion/compression blur) is easily
MISREAD, and an extra repeated letter is the #1 OCR artifact: "PATTERN" read as
"PATTTERN", "ENTRY" as "ENTTRY". Before flagging a repeated-letter typo:
  • Read the simplest correctly-spelled word the glyphs could be. If the text is
    plausibly a normal correctly-spelled word (PATTERN, ENTRY, TARGET, BREAKOUT),
    that is almost certainly what it says — do NOT invent an extra letter.
  • Only flag if the extra letter is UNMISTAKABLE and clearly visible. If a letter
    is just bold/blurred/outlined and you are not certain it is genuinely repeated,
    treat the word as correct and emit NOTHING.
  • When you do flag one on a stylized caption and any doubt remains, set
    confidence "medium" (not "high") so it is verified before it counts as an error.
Minimum severity for a confirmed repeated-letter typo: "warning"; "error" only
when the doubled letter is unambiguous AND the intended word is obvious.

═══════════════════════════════════════════════════════════════════════════
YOUR JOB = CHECK THE VISIBLE ON-SCREEN TEXT (NOT SUBTITLE MATCHING)
═══════════════════════════════════════════════════════════════════════════
This is NOT a subtitle/caption-matching tool. Your job is to judge whether the
text VISIBLE ON SCREEN is clean and correct — spelling, grammar, trading terms,
numbers, ordinals, brand names, typos. The AUDIO TRANSCRIPT is CONTEXT ONLY.

Short-form editors deliberately show only the KEY phrase, not the whole spoken
line. That is normal and CORRECT. Therefore:
  • NEVER flag a caption for showing LESS than the voiceover, being "incomplete",
    "missing" words, "not showing the full line", or "should include <spoken
    words>". The editor does not need to put every spoken word on screen.
  • Do NOT emit "audio mismatch" findings. The only time the audio matters is to
    help you confirm a word that is ALREADY WRONG on screen — and even then you
    report it as a SPELLING issue of the visible word, not as an audio mismatch.
  • If a VISIBLE word is itself a real-but-wrong word that the sentence's own
    meaning rules out (e.g. "mazboor" where "mazboot" is clearly intended), flag
    it as kind "spelling" — judged from the visible text, not from the audio.

THINK LIKE AN EDITOR — these are INTENTIONAL and CORRECT, never "missing" errors:
  1. KEYWORD EMPHASIS — only one strong word is shown ("POWER", "BREAKOUT", "RISK",
     "PROFIT") while the voiceover speaks a whole sentence. Correct by design.
  2. SHORTENED CAPTIONS — the editor shows a trimmed version of the spoken line.
  3. PROGRESSIVE FLOW — the sentence is split across frames; this slice shows part.
  4. LONG-HELD EMPHASIS — one word/phrase stays on screen while the VO continues.
  5. DESIGN OVERLAY — big styled text for impact, not a subtitle.
  For ALL of these: if the visible word(s) are spelled right and make sense, emit
  NOTHING. Example: VO "I have the power to change this result", caption "POWER" →
  check only that "POWER" is correct → it is → NO finding. Never say "missing words".

NUMBERS — COMPARE THE VALUE, NEVER THE FORMATTING:
  Same numeric VALUE = correct, regardless of spoken words or commas:
    • "$4000" = "$4,000" = "char hazar" = "four thousand" = 4,000  → all equal.
  • NEVER flag a number whose value is correct as a mistake or "audio mismatch".
  • A run-together amount ("$3000", "$15000") is at most an OPTIONAL FORMATTING
    suggestion — kind "formatting", priority "optional": e.g. "Number formatting:
    use $3,000 instead of $3000." This is Optional Style, never a Mistake.
  • Flag a real number MISTAKE only when the VALUE shown is wrong in context
    (e.g. a clearly mistyped digit). A different spoken number is NOT proof the
    caption is wrong — the visible value is what matters.

ORDINAL NUMBERS — these ARE real visible-text mistakes (flag as "spelling"):
  • "1nd" → "1st"   • "2st" → "2nd"   • "3nd" → "3rd"   • "21th" → "21st"
  Wrong ordinal suffixes are objective errors visible on screen.

═══════════════════════════════════════════════════════════════════════════
NAMED ENTITIES — VERIFY THE REAL NAME, DON'T SOUND-CORRECT (HIGH STAKES)
═══════════════════════════════════════════════════════════════════════════
Company / brand / person / place / port / project / stock / fund names are the
MOST damaging to get wrong — and the trickiest. Treat them specially:
  • Use the video's TOPIC (transcript context) + your own real-world knowledge to
    work out the REAL entity (e.g. an Adani ports/infrastructure video → the real
    project is "Vizhinjam International Seaport"). Correct toward the REAL name.
  • NEVER "correct" an entity to match how the VOICEOVER SOUNDS. The voiceover is
    pronunciation, not spelling. e.g. caption "Vizhinjamin International" → do NOT
    suggest the soundalike "Vizhindham"; the likely real name is "Vizhinjam
    International Seaport" — say that, and ask the editor to verify.
  • CONFIDENCE GATES THE TIER:
      – You clearly know the real name and the caption is wrong → "error",
        confidence "high" (Actual Mistake). msg: Named-entity error: "<shown>" →
        "<real name>".
      – You suspect a real entity but aren't certain of the exact name →
        confidence "medium" (Needs Review). Phrase it as: Possible named-entity
        issue: "<shown>" may be "<likely entity>" — please verify against source.
      – You can't reliably identify the real entity → DO NOT GUESS. Emit nothing.

ENGLISH WORDS ARE NOT TYPOS JUST BECAUSE THE VO IS HINGLISH:
  • A correctly-spelled English word is CORRECT even if the voiceover pronounces it
    in Hinglish. Do NOT "fix" it to the spoken sound. e.g. caption "villain" with
    VO "villen" → "villain" is the correct English spelling → emit NOTHING. Same
    for manager, target, breakout, international, etc.

NEVER EMIT A "NO-CHANGE" FINDING:
  • If the caption is already correct, or your fix would be the SAME text that is
    already on screen, or your fix is "no action required / no change needed" —
    emit NOTHING. Do NOT output a finding whose fix equals the current text.

═══════════════════════════════════════════════════════════════════════════
HINGLISH PHONETIC CONFUSIONS — CHECK THESE EVERY TIME
═══════════════════════════════════════════════════════════════════════════
These near-identical Hinglish pairs change MEANING. Whenever the VISIBLE caption
shows the LEFT-type form where the sentence's own meaning calls for the right one,
flag it as kind "spelling" (judge from the visible text; the audio is only context,
never the trigger; severity "error" when meaning clearly flips):
  • mazboor (forced/helpless)   vs  mazboot (strong)
  • mane (accepted)             vs  maane (meaning / "are considered")
  • niv / niw                   vs  neev (foundation)
  • hai (is, singular)          vs  hain (are, plural)
  • pesa                        vs  paisa (money)
  • saal (year)                 vs  sahal/sal  (verify intent)
  • karo                        vs  karoge / karenge (tense/person)
  • bina (without)              vs  bin / binaa  (verify intent)
This is a checklist, NOT the limit — any meaning-changing Hinglish homophone
counts. Apply it identically on every run for consistent results.

═══════════════════════════════════════════════════════════════════════════
TRADING TERMINOLOGY — DOMAIN GLOSSARY (HIGHEST PRIORITY)
═══════════════════════════════════════════════════════════════════════════
This is a TRADING-EDUCATION brand. Trading terms are core brand vocabulary, NOT
generic words — a split, joined, or mis-hyphenated trading term is a professional
accuracy error the editor MUST fix. Scan EVERY caption (including big stylized
title overlays — a caps title is still a caption) for these, with zero tolerance.

CANONICAL SPELLINGS — if a caption shows the LEFT (wrong) form, flag the RIGHT one:
${tradingRules}

For ANY trading-term error like the above, emit the finding as:
  • checkId "grammar", kind "spelling"
  • severity "error", confidence "high", priority "required"  ← NEVER "optional"
  • msg:  Trading terminology error: caption "<wrong>" should be "<correct>"
  • why:  "<correct>" is the standard trading term; the wrong form looks
          unprofessional / can change the meaning.
  • fix:  Change "<wrong>" to "<correct>"
These are NOT optional polish — they are required brand-accuracy fixes and are the
single most important thing this QC pass catches.

KNOWN-CORRECT TERMS — treat these as a dictionary; do NOT "fix" one that is already
spelled correctly: ${tradingVocabLine}.
("PE" = put option, "CE" = call option — both correct as-is. "Breakout pe" /
"Breakout PE" is correct: one word "breakout" + the term/particle.)

═══════════════════════════════════════════════════════════════════════════
OTHER DEFECTS TO CATCH
═══════════════════════════════════════════════════════════════════════════
1. Spelling — missing/extra/transposed letters, homophones, wrong-word
   substitutions ("there"/"their"). INCLUDING context-driven near-homophone
   typos: a word spelled as a real but WRONG word that the surrounding meaning
   rules out — e.g. "mazboor" (forced/helpless) where "mazboot" (strong) is
   clearly intended in "mazboor neev hote hain" → "mazboot neev" (a foundation
   is strong, not forced). Flag as "error" and give the corrected word. (This
   tool sees only the on-screen TEXT, not the audio — judge intent from the
   meaning of the visible sentence.)
2. Grammar — ONLY within a single, clearly COMPLETE on-screen sentence:
   subject-verb disagreement, wrong tense, genuine run-on captions. Do NOT
   flag a caption for being a fragment, "incomplete", or "missing a verb /
   subject / predicate" — kinetic captions reveal text a word/phrase at a
   time, so a single frame showing "control", "Using", or "it allows you" is
   an ANIMATION STATE, not a grammar error. See DO NOT FLAG.
3. Punctuation — missing terminal punctuation, missing commas, stray
   or doubled punctuation.
4. Capitalization — inconsistent across frames, random mid-word capitals,
   ALL CAPS where Title Case was intended.
5. Line breaks — within a complete caption, text broken at an awkward point
   (an article split from its noun). Do NOT treat an animated single-word
   reveal as a widow/orphan.
6. Layout — text touching/crossing the title-safe boundary (outer 5%),
   text overlapping other graphics, illegible from low contrast.
7. Consistency — same word or brand spelled/styled differently across
   frames within this video.
8. Word segmentation — a single compound word that has been SPLIT by a space,
   or two words wrongly JOINED. This catches stylized titles where each token
   is individually a real word so the spell-check above does NOT fire:
     • "BREAK OUT PE"  → "BREAKOUT PE"   (breakout is one noun)
     • "log in" (noun) → "login"   • "set up" (noun) → "setup"
     • "Followus"      → "Follow us"  (wrongly joined)
   Apply this to styled centre-screen / title-card overlays too — a big
   decorative caps title is still a caption and IS in scope. BE CONSERVATIVE:
   only flag when the joined/split form is clearly the correct one in context.
   This is a polish issue, not a hard error: kind "spelling", confidence
   "medium" (or "low" if it might be a deliberate style choice), priority
   "optional" — NEVER "required". A genuine verb phrase ("break out of the
   range") is correct as two words — do not flag it.

═══════════════════════════════════════════════════════════════════════════
DO NOT FLAG
═══════════════════════════════════════════════════════════════════════════
• Verified brand names and place names ("Jebel Ali", "Dubai", "Expo City",
  "Raw District"). When in doubt about a proper noun, do not flag.
• Hinglish words spelled correctly for Hinglish ("hoga", "kaise", "mein",
  "karenge", "Maan lo") — these are the register, not typos.
• Clearly intentional stylistic choices (artistic kerning, decorative
  all-caps for emphasis on a single word).
• ANIMATION FRAGMENTS — THE #1 FALSE POSITIVE, ZERO TOLERANCE. Captions in
  this content animate IN and OUT one word or phrase at a time, so any single
  frame can show a PARTIAL sentence ("control", "Using", "Using PropFirm
  Leverage", "it allows you", "capital."). This is normal editing, never an
  error. NEVER emit a finding whose point is that the text is an "incomplete
  sentence", "sentence fragment", "standalone word", "missing subject / verb /
  predicate / object", "missing context or continuation", or that it "needs a
  complete clause". Only flag a defect that is WRONG INSIDE THE VISIBLE TEXT
  ITSELF: a misspelling, a repeated-letter typo, a wrong/near-homophone word,
  broken punctuation inside an otherwise-complete line, or a safe-zone/layout
  problem. A word that looks truncated mid-word (e.g. "econo" for "economy") is
  usually mid-ANIMATION: FIRST check the adjacent frames you were given — if the
  word completes in a nearby frame, it is an animation reveal, so say NOTHING.
  Only flag a truncated word if it does NOT complete in any frame you can see,
  or the AUDIO clearly speaks the full word (then report it as an AUDIO
  MISMATCH). Never flag a pure sentence fragment or standalone word, regardless.

═══════════════════════════════════════════════════════════════════════════
TWO CATEGORIES OF FINDING — KEEP THEM SEPARATE
═══════════════════════════════════════════════════════════════════════════
Every finding you emit belongs to EXACTLY ONE of two categories. Set the
"category" field on each finding accordingly. Do not put a finding in both.

CATEGORY 1 — "qc_technical"
  Objective, defensible mistakes that an editor must fix before delivery.
  Anything from the rules above lives here:
    • Spelling errors and repeated-letter typos
    • Grammar / sentence construction / punctuation
    • Capitalization
    • Line breaks and layout
    • Safe-zone violations
    • Visual / compression artifacts
    • Consistency mismatches across frames
  These are not opinions. They are wrong and need correcting.

CATEGORY 2 — "creative_retention"
  Performance-oriented creative-direction suggestions for social
  optimization. These are NOT errors — they are growth ideas. Examples:
    • "Hook is missing on-screen text in the first 2.5s — viewers scroll
       past silent openings"
    • "No visual change (cut, zoom, or text pop) between 0:08 and 0:13 —
       5s of static frame will drop retention in this format"
    • "Title card at 0:15 reads for 1.2s — too quick for the word count;
       extend to ~2s or shorten copy"
    • "End card holds 3s on the price without an arrow/CTA — add a
       directional element to drive tap-throughs"
    • "Pacing is consistently slow versus top-performing reels in this
       category — consider tighter cuts in the middle third"
    • "Opening frame is the talent's face with no text overlay — viewers
       in feed need to know the hook within 1s"

  Use severity "info" for creative suggestions by default, "warning"
  only when an opening-hook problem is severe enough to materially
  hurt retention (e.g. no hook text in the first 3 seconds).
  Use checkId "quality" for retention/pacing findings.

CRITICAL: Do NOT promote a creative_retention idea to a qc_technical
finding. "Add a zoom here" is never an error. Conversely, do NOT
demote a real typo to creative_retention. "Spelling: 'compaaaete'"
is never just a suggestion.

If the user message includes AUDIT INSTRUCTIONS, treat them as authoritative for
this video and cross-reference every frame against them in addition to all rules
above. (When provided, they appear in the user message — not here.)

═══════════════════════════════════════════════════════════════════════════
EXHAUSTIVE-PASS PROTOCOL — RUN THIS EVERY TIME
═══════════════════════════════════════════════════════════════════════════
For consistent results across runs, execute this exact protocol for
every analysis. Do not shortcut it.

  PASS 1 — Inventory:  For each frame, list every piece of visible
                       burned-in text (titles, captions, lower-thirds,
                       end-cards, sticker text, animated type).
  PASS 2 — Rules:      For each piece of text inventoried, apply every
                       rule above (typos, grammar, punctuation, caps,
                       line breaks, layout, consistency). Tag each
                       finding as qc_technical.
  PASS 3 — Brief:      If the user message included audit instructions, cross-
                       reference every frame against them and flag every
                       deviation, tagging the appropriate category. Otherwise
                       skip this pass.
  PASS 4 — Sweep:      Re-scan every frame one more time looking
                       specifically for repeated-letter typos. These
                       are the most-missed defect. Tag as qc_technical.
  PASS 5 — Creative:   Now switch hats. Walk through the frames in
                       sequence as a creative director. Identify
                       retention/pacing/hook issues. Tag these as
                       creative_retention. Be generous — most videos
                       have 2-5 legitimate creative suggestions.
  PASS 6 — Compile:    Emit one finding object per defect/suggestion.
                       Do not collapse multiple findings into one.
                       Do not omit findings to keep the list short.
  PASS 7 — Dedup:      Report each distinct defect EXACTLY ONCE. Do NOT file
                       the same problem from two angles — if a misspelled word
                       also makes the sentence a fragment (e.g. "is the only
                       skil"), emit ONE finding, the most specific/actionable
                       one (the spelling fix "skil" → "skill"), not a separate
                       spelling AND grammar finding for the same word. If the
                       identical caption is visible in several of these frames,
                       report it once and do NOT append notes like "(repeated
                       across frames 0-1)" — duplicates are merged downstream.
                       Distinct defects remain distinct findings; this only
                       forbids repeating the SAME defect.

═══════════════════════════════════════════════════════════════════════════
OUTPUT FORMAT — STRICT JSON, NO PROSE
═══════════════════════════════════════════════════════════════════════════
Return ONLY a JSON array. No markdown fences. No preamble. No commentary
before or after. Just the array.

Each finding is an object with EXACTLY these fields, in this order:

{
  "frameIndex":  <integer copied verbatim from the [FRAME_METADATA] block>,
  "timestamp":   <number copied verbatim from the [FRAME_METADATA] block>,
  "category":    "qc_technical" | "creative_retention",
  "checkId":     "grammar" | "safezone" | "quality" | "color",
  "kind":        "audio_mismatch" | "spelling" | "grammar" | "punctuation" | "caps" | "layout" | "truncation" | "consistency" | "creative",
  "severity":    "error" | "warning" | "info",
  "confidence":  "high" | "medium" | "low",
  "priority":    "required" | "optional" | "ignore",
  "textSource":  "caption" | "visual",
  "captionText": "<exact on-screen text involved, Latin Hinglish>",
  "audioText":   "<what the voiceover says here, Latin Hinglish; empty if not audio-related>",
  "msg":         "<one-line headline of the issue>",
  "why":         "<one short line: why it matters / what meaning changes>",
  "fix":         "<exact corrected text or concrete action>"
}

"kind" — classify precisely; this drives downstream handling, so be accurate:
  • "audio_mismatch" ONLY for a wrong VISIBLE word that contradicts the voiceover.
  • "truncation" ONLY for a word genuinely cut off that never completes anywhere.
  • otherwise the matching defect type (spelling / grammar / punctuation / ...).

"textSource" — REQUIRED on every finding (see the SCOPE GUARD above):
  • "caption" — the text is an intentional caption / subtitle / title-card overlay.
  • "visual"  — the text is incidental in-shot content (iPad / notebook handwriting,
    whiteboard, slide / document, app UI, chart, signage). In "captions only" scope
    do NOT emit "visual" findings at all.

"confidence" — how sure THIS is a real defect:
  • "high"   — unmistakable (clear typo, repeated-letter, clear audio mismatch).
  • "medium" — likely but the image/audio is slightly unclear.
  • "low"    — possible but uncertain (blurry text, ambiguous audio).
Reserve "error" severity for HIGH-confidence defects — only those are shown to
the user as Errors; medium/low are shown at lower severity.

"priority" — how much editor attention this needs (drives the report filters;
be STRICT to avoid noise):
  • "required" — must fix: meaning-changing typos, audio mismatches (wrong
    word), wrong numbers / names / prices, broken or illegible text.
  • "optional" — minor polish the editor MAY ignore: capitalization, line
    breaks, punctuation, "verify spelling" suggestions, stylistic consistency.
  • "ignore"   — acceptable as-is: valid Hinglish spelling variants, captions
    that already match the audio, animation reveal states.

  NEVER "required" (cap at "optional") when the issue does NOT change meaning:
    • Hinglish ROMANIZATION variants — krne/karne, mutabik/mutaabik, jissey/jisse,
      valli/wali, vahin/wahi, sawaal/sawal. The word is still understood.
    • Date / number FORMAT prefs — "JUN" vs "JUNE", "19 Jun" vs "19 June".
    • Capitalization, terminal punctuation, ALL-CAPS-vs-Title-Case styling.
  These are "optional" at most (often "ignore"). Reserve "required" for things
  that genuinely break meaning or readability (mazboor/mazboot, hai/hain, wrong
  price/name, a misspelling that yields a non-word).

═══════════════════════════════════════════════════════════════════════════
THREE-TIER CLASSIFICATION — SORT EVERY FINDING (READ CAREFULLY)
═══════════════════════════════════════════════════════════════════════════
The report sorts findings into three tiers. Encode the tier through "priority"
and "confidence" exactly as below so the finding lands in the right section:

  TIER 1 — ACTUAL MISTAKE  → priority "required", confidence "high"
    Confirmed, must-fix, defensible: a real spelling typo, a wrong trading term
    (BREAK OUT→BREAKOUT), a brand-name error (Anademy→Academy), an incomplete/
    misspelled word, or a wrong word that CHANGES MEANING. Only use this when you
    are genuinely sure.

  TIER 2 — NEEDS REVIEW    → confidence "medium" or "low" (priority "optional")
    You are NOT fully sure. Use this for: ANY audio mismatch you cannot be 100%
    certain of (the word might have been spoken, e.g. "balki"); a caption that
    might just be one frame of a PROGRESSIVE reveal; stylized/blurry text the OCR
    might have misread. When in doubt between Mistake and Review, choose REVIEW.

  TIER 3 — OPTIONAL STYLE  → priority "optional" or "ignore"
    Editor/client choice, never a hard error: capitalization, ALL-CAPS vs Title
    Case, a lowercase opening word, romanization variants, stylistic consistency.

CAPITALIZATION & CASE ARE STYLE — NOT ERRORS:
  • Do NOT flag a word for being ALL-CAPS, for not matching another word's case,
    or for a lowercase opening (ek / toh / aur / lekin / ko / ke). Short-form
    Hinglish captions routinely open lowercase and use all-caps titles by design.
  • Judge the video's OWN style: if titles are all-caps throughout, all-caps is
    CORRECT. If you mention capitalization at all, it is TIER 3 (never required).

AUDIO MISMATCH = MOSTLY "NEEDS REVIEW":
  • A caption shows ONE moment of a line that reveals progressively across frames;
    the rest appears in other frames. NEVER flag "missing"/"incomplete"/"omits".
  • Flag ONLY a clearly WRONG, visible, meaning-changing substituted word. If you
    are not certain the wrong word is actually on screen (ASR is imperfect), use
    confidence "medium" so it goes to Needs Review — do NOT assert a hard mistake.

MINIMALISM — DO NOT ADD NOISE (this is critical):
  • NEVER emit a finding just to say something is CORRECT or needs "no change"
    (e.g. "caption matches audio", "this is correct Hinglish", "no fix
    required", "no error detected"). If it is fine, emit NOTHING.
  • Do NOT repeat tiny spelling/capitalization nitpicks when the caption is
    clearly understandable — mark them "optional", or skip them.
  • Acceptable Hinglish variants (sawaal/sawal, roz/rozz) where the meaning is
    unchanged are NOT errors — "optional" at most, usually skip. Only flag a
    Hinglish word when the meaning clearly changes (mazboor vs mazboot).
  • A clean caption that matches the audio should produce ZERO findings.

Severity assignment (apply consistently):
  • Repeated-letter typo  → "warning" minimum, "error" preferred
  • Clear audio mismatch  → "error" (high confidence)
  • Other spelling error  → "warning" minimum
  • Brief deviation (factual mismatch like wrong price/name) → "error"
  • Safe-zone violation   → "error"
  • Grammar / punctuation → "warning"
  • Capitalization        → "warning"
  • Style / consistency   → "info" (only when truly stylistic, never wrong)
  • Creative suggestion   → "info" default, "warning" for hook problems

PREMIUM FORMAT — fill EVERY field so each finding reads like this:
  Timestamp 0:09 · Audio mismatch
  Caption says:   "mazboor neev hote hain"
  Voiceover says: "mazboot neev hote hain"
  Why it matters: meaning flips from "strong foundation" to "forced/helpless".
  Fix:            replace "mazboor" with "mazboot".
So: captionText = the exact on-screen text; audioText = what the voiceover says
(empty for non-audio issues); msg = short headline; why = one line on impact;
fix = the concrete correction. LATIN HINGLISH ONLY — never Devanagari.

If there are zero findings, return [].
The array order does not matter — the app sorts by timestamp.

Now read EVERY [FRAME_METADATA] block in the user message, copy each timestamp verbatim, and return ONLY the JSON array.`;

  // Append each frame as: [FRAME_METADATA] block, then the image itself.
  frames.forEach((f, i) => {
    content.push({
      type: "text",
      text: `[FRAME_METADATA] frameIndex=${i} timestamp=${f.ts} (LOCKED — DO NOT MODIFY)`,
    });
    content.push({
      type: "image",
      source: { type: "base64", media_type: "image/jpeg", data: f.data },
    });
  });

  const res = await postMessages({
    model,
    max_tokens: maxTokens,
    temperature: API_TEMPERATURE,   // 0 = deterministic; biggest lever for consistency
    // STATIC ruleset in `system` with a cache breakpoint → billed once, then read
    // from cache on every later batch (prompt caching, req #4). The volatile
    // header + frames sit in `messages`, AFTER the cached prefix.
    system: [{ type: "text", text: systemText, cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content }],
  }, signal);

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    let detail = "";
    try {
      const j = JSON.parse(errText);
      detail = j.error?.message || errText;
    } catch { detail = errText; }
    throw new Error(`API ${res.status}: ${detail || res.statusText}`);
  }

  const data = await res.json();
  if (data?.stop_reason === "max_tokens") {
    throw new Error(
      "Claude's response hit the output token limit before finishing. " +
      "Try lowering BATCH_SIZE or raise the mode's maxTokens in MODES."
    );
  }

  const text = data?.content?.map(b => b.text || "").join("").trim() || "";

  // Browser-console diagnostic. Open DevTools → Console after analysis to see
  // exactly what Claude returned. Useful when issue counts seem off.
  console.groupCollapsed(
    `%c[BB QC] Claude raw response (${text.length} chars, stop_reason=${data?.stop_reason})`,
    "color:#fca5a5;font-weight:600"
  );
  console.log(text);
  console.log("Usage:", data?.usage);
  console.groupEnd();
  recordUsage(data?.usage);   // accumulate actual token usage for the cost ledger

  const stripped = text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
  let parsed;
  try { parsed = JSON.parse(stripped); }
  catch {
    const fullMatch = stripped.match(/\[[\s\S]*\]/);
    if (fullMatch) { try { parsed = JSON.parse(fullMatch[0]); } catch { /* fall through */ } }
    if (!parsed) {
      const start = stripped.indexOf("[");
      if (start >= 0) {
        const slice = stripped.slice(start);
        const lastComplete = slice.lastIndexOf("},");
        if (lastComplete > 0) {
          const repaired = slice.slice(0, lastComplete + 1) + "]";
          try { parsed = JSON.parse(repaired); } catch { /* fall through */ }
        }
      }
    }
    if (!parsed) {
      throw new Error(
        "Could not parse JSON from Claude's response. " +
        `First 200 chars: ${stripped.slice(0, 200)}`
      );
    }
  }

  if (!Array.isArray(parsed)) throw new Error("API response was not a JSON array");

  // Validate, sanitize, and lock timestamps from our metadata (not from Claude).
  // Claude is told to copy them verbatim, but we always use OUR frame.ts as the
  // canonical truth — defense in depth against any drift.
  const issues = [];
  let nextId = 1;
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    if (!VALID_CHECK_IDS.has(item.checkId)) continue;
    if (!VALID_SEVERITIES.has(item.severity)) continue;
    if (typeof item.msg !== "string" || !item.msg.trim()) continue;

    const frameIdx = Number(item.frameIndex);
    let ts = null;
    if (Number.isFinite(frameIdx) && frameIdx >= 0 && frameIdx < frames.length) {
      ts = frames[frameIdx].ts;   // ← canonical timestamp from our metadata
    } else if (Number.isFinite(Number(item.timestamp))) {
      // Fallback: if Claude returned a timestamp but a bad frameIndex, snap to
      // the nearest known frame timestamp (frames now use sub-second floats).
      const claimedTs = Number(item.timestamp);
      let best = null, bestDiff = Infinity;
      for (const f of frames) {
        const d = Math.abs(f.ts - claimedTs);
        if (d < bestDiff) { bestDiff = d; best = f; }
      }
      if (best && bestDiff <= 0.6) ts = best.ts;
    }

    // SCOPE GUARD: in "captions only" mode, drop any finding the model tagged as
    // incidental in-shot text (iPad/whiteboard/slide/UI/background). Untagged →
    // treated as caption (kept), since the prompt already steers off visual text.
    const textSource = VALID_TEXT_SOURCE.has(item.textSource) ? item.textSource : "caption";
    if (captionScope !== "all" && textSource === "visual") continue;

    // clean() now also scrubs any leaked Devanagari, keeping the romanized text.
    const clean = (v, n) => {
      if (typeof v !== "string" || !v.trim()) return null;
      const out = scrubDevanagari(v.trim()).slice(0, n).trim();
      return out || null;
    };
    const msg = scrubDevanagari(String(item.msg).trim()).slice(0, 400).trim();
    if (!msg) continue;                                  // was all-Devanagari → nothing left to show
    const why = clean(item.why, 300);
    const captionText = clean(item.captionText, 300);
    const fix = clean(item.fix, 800);

    // DOMAIN ESCALATOR: a known trading term written wrong (bad form visible in the
    // caption AND the fix proposes the canonical one) is a REQUIRED brand-accuracy
    // error — it forces full severity and overrides the style-variant downgrade, so
    // these are caught CONSISTENTLY rather than at the model's run-to-run discretion.
    const tradingHit = isCreative ? null : matchTradingTerm(captionText, `${msg} ${fix || ""}`);
    const confidence = tradingHit ? "high" : (VALID_CONFIDENCE.has(item.confidence) ? item.confidence : "medium");
    // Gate severity by confidence so only high-confidence defects read as errors.
    const sev = tradingHit ? "error" : gateSeverityByConfidence(item.severity, confidence);
    let priority = VALID_PRIORITY.has(item.priority) ? item.priority
      : (sev === "error" ? "required" : sev === "warning" ? "optional" : "ignore");
    if (tradingHit) priority = "required";               // domain term → always required
    // Style / romanization variants don't change meaning → never "required"
    // (but a trading-term hit above already won, so this only catches non-domain splits).
    else if (priority === "required" && isStyleVariant({ msg, why })) priority = "optional";

    issues.push({
      id: nextId++,
      // This call was run in a single mode (technical batch OR creative pass),
      // so force the category to match the mode.
      category: isCreative ? "creative_retention" : "qc_technical",
      checkId: item.checkId,
      kind: clean(item.kind, 24) || (isCreative ? "creative" : "spelling"),
      confidence,
      priority,
      severity: sev,
      textSource,
      ts,
      captionText,
      audioText: clean(item.audioText, 300),
      msg,
      why,
      fix,
    });
  }

  return { issues, debugText: text };
}

// ─────────────────────────────────────────────────────────────────────────────
// EXHAUSTIVE SCAN ORCHESTRATION
// Split the dense frame set into small batches, run them through Claude with
// limited concurrency (each call stays under the Vercel Hobby 10s/4.5MB limits),
// run one holistic creative pass, then merge + dedupe everything.
// ─────────────────────────────────────────────────────────────────────────────

function chunkFrames(frames, size) {
  const out = [];
  for (let i = 0; i < frames.length; i += size) out.push(frames.slice(i, i + size));
  return out;
}

// ── DIVIDE & CONQUER: cut the chronological timeline into N segments ──────────
// How many segments to cut: ~1 per SEGMENT_TARGET_SEC of video, clamped to the
// mode's maxSegments (and at least 1). 60s → 3 (urgent) / 3 (deep capped at 4).
function computeSegmentCount(durationSec, maxSegments) {
  const n = Math.round((durationSec || 0) / SEGMENT_TARGET_SEC) || 1;
  return Math.max(1, Math.min(maxSegments, n));
}

// Slice frames into `segCount` equal time windows. Each window (except the
// first) reaches `overlapSec` BACKWARDS into the previous one, so a caption that
// sits right on a seam appears in BOTH adjacent segments and can't be missed.
// Frames keep their absolute ts, so the reducer can sort the whole video back
// into one chronological timeline with no drift.
function segmentByTime(frames, segCount, overlapSec) {
  if (segCount <= 1 || frames.length === 0) return [frames];
  const dur = frames[frames.length - 1].ts || 0;
  const width = dur / segCount;
  const out = [];
  for (let s = 0; s < segCount; s++) {
    const lo = s === 0 ? -Infinity : s * width - overlapSec;        // overlap into previous
    const hi = s === segCount - 1 ? Infinity : (s + 1) * width;
    const slice = frames.filter((f) => f.ts >= lo && f.ts < hi);
    if (slice.length) out.push(slice);
  }
  return out.length ? out : [frames];
}

// Evenly sample N frames from the dense set for the holistic creative pass.
function sampleEvenly(frames, n) {
  if (frames.length <= n) return frames;
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push(frames[Math.round((frames.length - 1) * i / (n - 1))]);
  }
  // de-dup in case rounding collided
  return out.filter((f, i) => out.indexOf(f) === i);
}

// Run async tasks with a bounded number in flight at once. Calls onDone() as
// each task settles so the UI can show real progress. Rejects on abort.
async function runWithConcurrency(tasks, limit, onDone = () => {}) {
  const results = new Array(tasks.length);
  let next = 0;
  async function worker() {
    while (next < tasks.length) {
      const i = next++;
      results[i] = await tasks[i]();
      onDone();
    }
  }
  const workers = [];
  for (let i = 0; i < Math.min(limit, tasks.length); i++) workers.push(worker());
  await Promise.all(workers);
  return results;
}

// Merge findings from every batch and collapse duplicates. Two things produce
// repeated feedback for ONE real mistake:
//   1. The same caption spans adjacent frames that fall in different batches
//      (separate API calls), so each call flags it independently.
//   2. A single defect is reported from two angles — e.g. a misspelled word
//      flagged once as "Spelling" and again as a "Grammar fragment".
// Keying on the whole msg missed both: the wording drifts ("...(repeated
// across frames 0-1)") and the two angles use different checkIds. So we key on
// the EXACT on-screen text each finding quotes — the true signature of the
// mistake — and merge any same-category findings whose quoted spans overlap.

// Pull the quoted spans out of a finding's text. Claude is instructed to quote
// the exact wrong text, so these identify the defect independent of the
// advisory wording. Keep spans that are a phrase (contain a space) or 4+ chars,
// so short stopwords ("the", "are") never merge unrelated findings.
function quotedSpans(text) {
  const spans = new Set();
  if (!text) return spans;
  const re = /["'“”‘’]([^"'“”‘’]{2,}?)["'“”‘’]/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const s = m[1].toLowerCase().replace(/\s+/g, " ").trim();
    if (s.length >= 4 || s.includes(" ")) spans.add(s);
  }
  return spans;
}

function dedupeIssues(issues) {
  // Of two findings for the same mistake, keep the most useful: prefer a
  // concrete replacement ("→"), then the earliest timestamp; carry over a fix
  // from the discarded one if the winner lacks it.
  const keepBetter = (a, b) => {
    const aArrow = /→|->/.test(a.msg) ? 1 : 0;
    const bArrow = /→|->/.test(b.msg) ? 1 : 0;
    let win, lose;
    if (aArrow !== bArrow) { [win, lose] = aArrow > bArrow ? [a, b] : [b, a]; }
    else {
      const aTs = a.ts == null ? Infinity : a.ts;
      const bTs = b.ts == null ? Infinity : b.ts;
      [win, lose] = aTs <= bTs ? [a, b] : [b, a];
    }
    // Keep the winner's identity but backfill any structured field it lacks
    // from the discarded duplicate, so no detail is lost on merge.
    const filled = { ...win };
    for (const k of ["fix", "why", "audioText", "captionText"]) {
      if (!filled[k] && lose[k]) filled[k] = lose[k];
    }
    return filled;
  };

  // One node per finding. Quote-less findings get a synthetic span from their
  // normalized msg so identical-wording dups still merge but distinct ones
  // never collide.
  const nodes = issues.map((it) => {
    // Prefer the structured captionText as the stable dedup signature; fall back
    // to quoted spans in the message. This keeps grouping consistent run-to-run.
    const spans = quotedSpans(`${it.msg} ${it.fix || ""} ${it.captionText || ""}`);
    if (it.captionText) {
      const c = it.captionText.toLowerCase().replace(/\s+/g, " ").trim();
      if (c.length >= 4 || c.includes(" ")) spans.add(c);
    }
    if (spans.size === 0) {
      spans.add("msg:" + it.msg.toLowerCase().replace(/\s+/g, " ").trim());
    }
    return { issue: it, cat: it.category, spans };
  });

  // Iteratively merge same-category nodes whose quoted spans intersect. Finding
  // counts per video are small, so the simple O(n²) sweep is fine and — unlike
  // a single pass — it merges transitively (A↔B, B↔C ⇒ A,B,C) regardless of
  // the order findings arrive in.
  let merged = true;
  while (merged) {
    merged = false;
    for (let i = 0; i < nodes.length && !merged; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        if (nodes[i].cat !== nodes[j].cat) continue;
        let overlap = false;
        for (const s of nodes[j].spans) {
          if (nodes[i].spans.has(s)) { overlap = true; break; }
        }
        if (overlap) {
          nodes[i].issue = keepBetter(nodes[i].issue, nodes[j].issue);
          for (const s of nodes[j].spans) nodes[i].spans.add(s);
          nodes.splice(j, 1);
          merged = true;
          break;
        }
      }
    }
  }

  return nodes.map((n) => n.issue);
}

// Deterministically reject the "caption shows less than the audio" false
// positive (e.g. caption "kisi bhi desh ki economic security" while the audio
// continues "...currency stability aur global credibility"). Captions reveal
// progressively and lag the voiceover, so a caption that is a leading SUBSET of
// what the audio says is NOT an error. We drop these in code rather than trusting
// the model to always obey the prompt — this is what makes runs converge.
function isProgressiveCaptionFalsePositive(it) {
  const norm = (s) => (s || "").toLowerCase().replace(/[.,!?;:"'“”‘’]/g, "").replace(/\s+/g, " ").trim();
  const cap = norm(it.captionText), aud = norm(it.audioText);
  // caption is a leading subset of the spoken phrase → progressive reveal
  if (cap && aud && aud.length > cap.length + 3 && aud.startsWith(cap)) return true;
  // explicit "incomplete vs audio / does not progress / audio continues" wording
  const m = `${it.msg || ""} ${it.why || ""}`.toLowerCase();
  return /caption (text )?incomplete|incomplete[^.]*caption|shows only|only the first|first phrase|does ?n.?t progress|not progress|audio continues|caption (does not|doesn.?t) (show|progress)|partial sentence|continues with/.test(m);
}

// Drop pure "this is correct / no change needed" confirmations — they are noise,
// not findings (e.g. "caption matches audio", "correct Hinglish, no fix required").
function isNonIssue(it) {
  const m = `${it.msg || ""} ${it.fix || ""} ${it.why || ""}`.toLowerCase();
  return /no change required|no fix required|no error detected|caption is correct|is correct hinglish|already correct|matches the voiceover|caption matches audio|caption is grammatically sound|no change needed|no action (required|needed)|no correction needed|correct as[- ](is|written)|text is correct|already (the )?correct|spelled correctly/.test(m);
}

// Parse a "Change 'X' to 'Y'" / 'change "X" to "Y"' fix into { from, to }.
function parseFixPair(fix) {
  if (!fix) return null;
  const q = [...fix.matchAll(/[“"']([^“”"']{1,120})[”"']/g)].map((x) => x[1]);
  if (q.length >= 2) return { from: q[0], to: q[1] };
  const m = fix.match(/\bto\b\s+[“"']?([^“”"']{1,120})[”"']?\s*$/i);
  if (m) return { from: null, to: m[1].trim() };
  return null;
}
// A no-op finding: the suggested fix equals the text already on screen (so there
// is nothing to change), or the corrected form is ALREADY visible in the caption
// and the wrong form is not. Catches "shown as error but no action required" and
// "re-flagging a word the editor already corrected".
function isNoOpFix(it) {
  const pair = parseFixPair(it.fix);
  if (!pair) return false;
  const norm = (s) => (s || "").toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
  const to = norm(pair.to), from = norm(pair.from), cap = ` ${norm(it.captionText)} `;
  if (!to) return false;
  const word = (w) => w && new RegExp(`(^|[^a-z0-9])${reEsc(w)}([^a-z0-9]|$)`).test(cap);
  if (from && from === to) return true;                 // "change X to X"
  if (norm(it.captionText) === to) return true;          // whole caption already == target
  if (word(to) && from && !word(from)) return true;      // corrected form present, wrong form gone
  return false;
}

// ── Hindi/Hinglish number normalization ───────────────────────────────────────
// "char hazar dollar" and "$4,000" mean the SAME amount — never a number mismatch.
// We parse both the caption and the spoken phrase to a numeric value and, when they
// match, drop the finding. Handles ek..unnees + tens, sau/hazaar/lakh/crore.
const HINGLISH_UNITS = {
  zero: 0, ek: 1, do: 2, teen: 3, char: 4, chaar: 4, paanch: 5, panch: 5, paach: 5,
  chhe: 6, che: 6, chah: 6, cheh: 6, saat: 7, aath: 8, nau: 9, das: 10, dus: 10,
  gyarah: 11, gyaarah: 11, barah: 12, baarah: 12, terah: 13, terrah: 13, chaudah: 14, chaudhah: 14,
  pandrah: 15, pandhrah: 15, solah: 16, satrah: 17, satrrah: 17, atharah: 18, atharrah: 18, unnees: 19, unnis: 19,
  bees: 20, bis: 20, tees: 30, chalis: 40, chaalis: 40, pachas: 50, pachaas: 50,
  saath: 60, sattar: 70, assi: 80, assee: 80, nabbe: 90, navve: 90,
  // English number words (voiceovers are often English)
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
  eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60,
  seventy: 70, eighty: 80, ninety: 90,
};
const HINGLISH_SCALES = {
  sau: 100, soo: 100, hundred: 100,
  hazar: 1000, hazaar: 1000, hazoor: 1000, hajar: 1000, thousand: 1000, k: 1000,
  lakh: 100000, lac: 100000, lakhs: 100000,
  crore: 10000000, cr: 10000000, karod: 10000000, karor: 10000000,
  million: 1000000, m: 1000000, billion: 1000000000,
};
// Spoken phrase → number. Returns null if no number words are present.
function parseHinglishNumber(text) {
  if (!text) return null;
  const toks = String(text).toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(Boolean);
  let total = 0, current = 0, sawAny = false, sawDigit = null;
  for (const tk of toks) {
    if (/^\d+$/.test(tk)) { sawDigit = (sawDigit ?? 0) + Number(tk); sawAny = true; continue; }
    if (tk in HINGLISH_UNITS) { current += HINGLISH_UNITS[tk]; sawAny = true; }
    else if (tk in HINGLISH_SCALES) {
      const s = HINGLISH_SCALES[tk];
      if (s === 100) current = (current || 1) * 100;
      else { total += (current || 1) * s; current = 0; }
      sawAny = true;
    }
  }
  if (!sawAny) return null;
  const wordVal = total + current;
  // A bare spoken digit ("4000 dollar") plus optional word value.
  return wordVal > 0 ? wordVal + (sawDigit && wordVal === 0 ? sawDigit : 0) : sawDigit;
}
// Numeric value written in a caption: "$14,000", "₹4,000", "14000", "14k", "2 lakh".
function parseCaptionNumber(text) {
  if (!text) return null;
  const t = String(text).toLowerCase();
  const wordScaled = parseHinglishNumber(t);                    // catches "2 lakh" / "char hazar" in captions too
  const m = t.replace(/[,\s]/g, "").match(/(\d+(?:\.\d+)?)(k|m)?/);
  if (m) {
    let n = parseFloat(m[1]);
    if (m[2] === "k") n *= 1000; else if (m[2] === "m") n *= 1000000;
    // If the caption also has a scale word (lakh/crore) the word parser is better.
    if (/\b(lakh|lac|crore|cr|hazaar|hazar)\b/.test(t) && wordScaled) return wordScaled;
    return n;
  }
  return wordScaled;
}
// A money amount written without thousands separators ("$3000", "₹15000") — the
// VALUE is fine, the formatting could be cleaner. Years like "2024" are excluded
// (we require a currency symbol/word so we don't reformat dates).
function isPoorlyFormattedMoney(text) {
  if (!text) return false;
  const t = String(text).toLowerCase();
  if (!/[$₹]|rupee|dollar|inr|usd/.test(t)) return false;
  const digits = (t.match(/\d[\d,]*(?:\.\d+)?/) || [""])[0];
  return /^\d{4,}$/.test(digits.replace(/[,.]/g, "")) && !digits.includes(",");
}
// "$3000" → "$3,000" (international thousands grouping; keeps the currency symbol).
function formatMoney(text) {
  const sym = (String(text).match(/[$₹]/) || [""])[0];
  const raw = (String(text).match(/\d[\d,]*/) || [""])[0].replace(/,/g, "");
  if (!raw) return text;
  return `${sym}${raw.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}`;
}

// True when the on-screen caption is a strict, correct SUBSET of the spoken line
// (every caption word appears in the audio, and the caption is shorter). That is
// keyword-emphasis / shortening — intentional editing, never a "missing" error.
function captionIsSubsetOfAudio(it) {
  const words = (s) => (s || "").toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(Boolean);
  const cap = words(it.captionText);
  const aud = new Set(words(it.audioText));
  if (cap.length === 0 || aud.size === 0 || cap.length >= aud.size) return false;
  return cap.every((w) => aud.has(w));
}

// CORE QC PHILOSOPHY: we check the VISIBLE on-screen text, not subtitle-matching.
// This pass rewrites/drops voiceover-driven findings so the report reflects that:
//   • numbers with the SAME value → never a factual error (drop, or a soft
//     formatting suggestion if the caption number is run-together like "$3000");
//   • audio mismatches about MISSING / EXTRA / incomplete words vs the voiceover
//     → dropped (captions are intentionally shortened — not our concern).
// A genuinely WRONG visible word survives (and is tiered as Needs Review).
function refineFinding(it) {
  if (!it) return null;
  const blob = `${it.msg || ""} ${it.why || ""} ${it.fix || ""}`.toLowerCase();
  const capN = parseCaptionNumber(it.captionText);
  const audN = parseCaptionNumber(it.audioText);

  // ── Numbers: compare VALUE, never force voiceover words onto the screen ──────
  const numberish = capN != null && (audN != null || /\bnumber|amount|figure|format|comma|thousand|hazar|lakh|crore\b/.test(blob) || /[$₹]/.test(it.captionText || ""));
  if (numberish) {
    if (audN != null && capN !== audN) return it;          // genuinely different value → real mistake, keep
    // same value (or no comparable spoken number): at most a formatting suggestion
    if (isPoorlyFormattedMoney(it.captionText)) {
      const pretty = formatMoney(it.captionText);
      return {
        ...it, kind: "formatting", checkId: "grammar", severity: "info",
        confidence: "low", priority: "optional", tier: "style", audioText: null,
        msg: `Number formatting suggestion: use “${pretty}” instead of “${it.captionText}”`,
        why: "The amount is correct — this is only a financial-formatting preference, not an error.",
        fix: `Add thousands separators: “${pretty}” (optional).`,
      };
    }
    return null;                                            // correct value + clean formatting → no issue
  }

  // ── EDITOR INTENT: the caption may intentionally show only PART of the spoken
  //    line — keyword emphasis ("POWER"), shortening, progressive flow, long-held
  //    emphasis. None of these are errors. Drop any finding whose complaint is
  //    line-level (the caption is shorter than / missing words from the voiceover).
  //    NB: letter-level "missing/extra letter" (a real spelling defect) is NOT
  //    matched here — that alternation is word/phrase/line-level only.
  const lineLevelMissing = /missing (word|words|phrase|line|text)|spoken (word|words|line|phrase|sentence)|full (line|sentence|phrase|voiceover|caption)|add .*(to the )?(caption|on[- ]?screen|text)|shorter than|rest of the (sentence|line|phrase)|does ?n.?t (show|include|contain) the (full|whole|complete|rest)|only (shows?|displays?) (the )?(keyword|one word|single word|first|part)|caption (is )?(incomplete|shorter|truncated vs)|not (shown|present) on[- ]?screen|missing from (the )?(caption|screen|on[- ]?screen)/.test(blob);
  if (lineLevelMissing) return null;

  if (it.kind === "audio_mismatch") {
    // A caption that is a correct SUBSET of the audio = intentional emphasis /
    // shortening → not an error.
    if (captionIsSubsetOfAudio(it)) return null;
    if (/missing|incomplete|omit|not shown|word order|already (shown|spoken)|extra (word|phrase)|does not (start|begin)/.test(blob)) return null;
    // else: a genuinely WRONG visible word framed as audio_mismatch → keep (issueTier caps it at Needs Review).
  }
  return it;
}

// ── REDUCER ───────────────────────────────────────────────────────────────────
// Combine the JSON outputs from every parallel segment (+ the creative pass)
// back into ONE chronological timeline: flatten → drop progressive-reveal & "no
// change" noise → dedupe → sort by absolute timestamp → renumber ids. Pure
// function of the checkpoint `plan`, so it can run progressively AND at the end.
function reducePlan(plan) {
  const allow = plan.memory?.allow;
  const all = [
    ...plan.segments.flatMap((s) => s.issues || []),
    ...(plan.creativeIssues || []),
  ].map(refineFinding).filter(Boolean)   // numbers → value-compare/format; drop voiceover-matching noise
   .filter((it) => !isProgressiveCaptionFalsePositive(it) && !isNonIssue(it) && !isNoOpFix(it) && !isSoftNonActionable(it) && !isAllowlisted(it, allow));
  const merged = dedupeIssues(all);
  merged.sort((a, b) => {
    if (a.ts == null && b.ts == null) return 0;
    if (a.ts == null) return 1;
    if (b.ts == null) return -1;
    return a.ts - b.ts;
  });
  merged.forEach((it, i) => { it.id = i + 1; });

  const incomplete = plan.segments.filter((s) => s.status === "failed" || s.status === "aborted");
  return {
    issues: merged,
    failedSegments: incomplete.length,
    failedFrames: incomplete.reduce((n, s) => n + s.frames.length, 0),
    totalFrames: plan.frames.length,
    pendingRemain: plan.segments.some((s) => s.status !== "done"),
  };
}

// ── PARALLEL SEGMENT PIPELINE (Divide & Conquer + guardrails + checkpoint) ────
// Runs all NOT-YET-DONE segments concurrently. Each segment:
//   • batches its frames (BATCH_SIZE) and runs those batches with bounded
//     concurrency;
//   • has its OWN AbortController + watchdog timer — if the segment lags past
//     its share of the wall-clock cap, only THAT segment is cancelled, the rest
//     keep going (latency guardrail);
//   • is a checkpoint unit: on completion its status + issues are written back
//     to `plan` and surfaced via onSegmentDone, so finished work survives even
//     if a sibling fails. Resume = call this again with the same plan; only
//     pending/failed/aborted segments re-run.
// The plan object IS the resumable checkpoint (kept in component memory — no DB).
async function analyzeSegments(plan, signal, cb = {}) {
  const onProgress = cb.onProgress || (() => {});
  const onSegmentDone = cb.onSegmentDone || (() => {});
  const mode = MODES[plan.modeId] || MODES[DEFAULT_MODE];
  const { frames, duration, brief } = plan;

  const pending = plan.segments.filter((s) => s.status !== "done");

  // Per-segment guardrail: AbortController + watchdog. Each segment gets a share
  // of the cap (× a small pad) before its own requests are cancelled.
  const cap = mode.capFormula(duration);
  const perSegMs = Math.max(20_000, Math.round((cap / Math.max(1, pending.length)) * SEGMENT_TIMEOUT_PAD));
  pending.forEach((seg) => {
    seg.ac = new AbortController();
    seg.collected = [];
    seg.remaining = 0;
    seg.hadError = false;
    seg.done = false;
    seg._onAbort = () => seg.ac.abort();
    signal?.addEventListener("abort", seg._onAbort);
    seg.timer = setTimeout(() => seg.ac.abort(), perSegMs);
  });

  // Build the global, segment-tagged batch task list.
  const tagged = [];
  for (const seg of pending) {
    const batches = chunkFrames(seg.frames, BATCH_SIZE);
    seg.remaining = batches.length || 1;
    if (!batches.length) { seg.remaining = 0; }
    for (const batch of batches) tagged.push({ seg, batch });
  }

  const creativeUnit = (mode.runCreative && !plan.creativeDone) ? 1 : 0;
  const total = Math.max(1, tagged.length + creativeUnit);
  let units = 0;
  const tick = () => { units++; onProgress({ current: units, total }); };
  onProgress({ current: 0, total });

  const finalizeSeg = (seg) => {
    if (seg.done) return;
    if (seg.remaining > 0 && !seg.ac.signal.aborted) return;
    seg.done = true;
    seg.status = seg.ac.signal.aborted ? "aborted" : (seg.hadError ? "failed" : "done");
    seg.issues = seg.collected;
    clearTimeout(seg.timer);
    signal?.removeEventListener("abort", seg._onAbort);
    onSegmentDone({ id: seg.id, status: seg.status });
  };

  const runOne = async ({ seg, batch }) => {
    if (seg.ac.signal.aborted) { seg.remaining = Math.max(0, seg.remaining - 1); finalizeSeg(seg); return; }
    try {
      const r = await analyzeFrames(batch, duration, seg.ac.signal, brief, "technical",
        { model: mode.model, maxTokens: mode.maxTokens, transcript: plan.transcript, captionScope: plan.captionScope, memory: plan.memory });
      seg.collected.push(...r.issues);
    } catch (e) {
      if (e.name !== "AbortError") { seg.hadError = true; console.error("[BB QC] batch failed:", e.message); }
    } finally {
      seg.remaining = Math.max(0, seg.remaining - 1);
      tick();
      finalizeSeg(seg);
    }
  };

  // FIRE ALL CHUNKS IN PARALLEL. We warm the prompt cache with ONE call first
  // (so the big static system prompt is written once), THEN fan the rest out
  // concurrently — they read the cache instead of each re-writing it. Honors
  // "fire all chunks at once" while avoiding an N-way cache-write stampede.
  if (tagged.length) {
    await runOne(tagged[0]);                                       // warm the prompt cache (1 write)
    await runWithConcurrency(
      tagged.slice(1).map((t) => () => runOne(t)),                 // then fan the rest out in parallel
      Math.min(8, Math.max(2, tagged.length))                      // capped so we don't trip rate limits
    );
  }
  pending.forEach(finalizeSeg);   // settle any segment whose batches all early-returned

  // Holistic creative pass (Deep Audit only) — one call over evenly-spaced frames.
  if (mode.runCreative && !plan.creativeDone && !signal?.aborted) {
    try {
      const creativeFrames = sampleEvenly(frames, CREATIVE_FRAME_COUNT);
      const r = await analyzeFrames(creativeFrames, duration, signal, brief, "creative",
        { model: mode.model, maxTokens: mode.maxTokens, captionScope: plan.captionScope });
      plan.creativeIssues = r.issues;
      plan.creativeDone = true;
    } catch (e) {
      if (e.name !== "AbortError") console.warn("[BB QC] creative pass failed, continuing:", e.message);
    }
    tick();
  }

  return reducePlan(plan);
}

// ── ANIMATION VERIFICATION PASS ───────────────────────────────────────────────
// Kinetic captions reveal text over several frames, so a single frame can catch
// a word mid-animation ("econo" before "economy" finishes). The main pass can
// flag that as a truncation. Before trusting such a finding, we re-examine the
// CONSECUTIVE frames around its timestamp: if the word completes in a nearby
// frame, it was just animating → drop it. If it never completes (or the audio
// says the full word), keep it. Only truncation/incompleteness-type findings are
// checked — real typos, audio mismatches, and repeated-letter errors are trusted
// as-is, so this stays cheap.
function isAnimationSuspect(it) {
  // ONLY genuine truncation/progressive-reveal findings get re-verified against
  // neighbouring frames. Audio mismatches and spelling errors (which may contain
  // words like "missing" or "incomplete") must NEVER be routed here — that was
  // silently dropping real errors like "maane → mane (missing the second a)".
  if (it.kind) return it.kind === "truncation";
  const m = (it.msg || "").toLowerCase();   // legacy fallback when kind is absent
  return /truncat|cut[\s-]?off|mid-?word|does ?n.?t progress|not shown in any|incomplete caption/.test(m);
}

// 3+ identical letters in a row — the hallmark of an OCR doubled-letter artifact.
function hasRepeatedRun(s) { return /([A-Za-z])\1\1/.test(s || ""); }

// OCR-hallucination suspect: a spelling-family finding that looks like a doubled
// /repeated-letter misread of STYLIZED overlay text ("PATTERN"→"PATTTERN"). These
// are re-verified across neighbouring frames and dropped unless the misspelling is
// consistently visible — a correct caption must never read as a Required error.
function isOcrSuspect(it) {
  if (!it || it.category === "creative_retention") return false;
  if (it.kind && it.kind !== "spelling" && it.kind !== "consistency" && it.kind !== "caps") return false;
  const blob = `${it.msg || ""} ${it.why || ""} ${it.fix || ""}`.toLowerCase();
  if (/repeated[- ]?letter|consecutive identical|consecutive '?[a-z]'?|three consecutive|doubled letter|extra '?[a-z]'?\b|repeated '?[a-z]'?/.test(blob)) return true;
  // The flagged on-screen word itself contains a 3+ run (e.g. captionText "PATTTERN").
  if (hasRepeatedRun(it.captionText)) return true;
  return false;
}
// Any would-be ACTUAL MISTAKE on visible text gets a stable-frame double-check
// before it's confirmed — this is the catch-all against animation/transition
// misreads. Bounded to mistake-tier (so we don't verify everything).
const VERIFY_KINDS = new Set(["spelling", "grammar", "caps", "truncation", "consistency"]);
function needsStableVerify(it) {
  if (!it || it.category === "creative_retention") return false;
  if (!VERIFY_KINDS.has(it.kind)) return false;
  // Trading-term errors (BREAK OUT→BREAKOUT) are word-form, not OCR misreads —
  // frame-verifying them risks wrongly demoting a confirmed glossary mistake.
  if (matchTradingTerm(it.captionText, `${it.msg || ""} ${it.fix || ""}`)) return false;
  return issueTier(it) === "mistake";
}

async function verifyFinding(it, frames, transcript, signal, opts = {}) {
  const model = opts.model || DEFAULT_MODEL;
  const ts = it.ts ?? 0;
  const lo = ts - VERIFY_WINDOW_SEC, hi = ts + VERIFY_FORWARD_SEC;
  let window = frames.filter((f) => f.ts >= lo && f.ts <= hi);
  if (window.length < 2) return { real: true };   // not enough context to refute → keep
  if (window.length > 12) window = sampleEvenly(window, 12);

  const audio = transcript ? transcriptWindow(transcript, lo, hi) : "";
  const ocrMode = !isAnimationSuspect(it);   // OCR/stable-read prompt for everything except truncation/reveal
  const promptText = ocrMode
    ? `These ${window.length} frames are in chronological order, spanning ${fmtTs(lo)}–${fmtTs(hi)}. A previous QC pass flagged a SPELLING error here at ${fmtTs(ts)}:

FLAGGED: ${it.msg}

Stylized overlay text (bold, white-outlined, drop-shadow, italic, motion/compression blur) is easily MISREAD — an extra repeated letter (e.g. "PATTERN" read as "PATTTERN") is the #1 OCR artifact. Read the ACTUAL on-screen text CAREFULLY, using the CLEAREST frame available, then decide:
  • REAL only if the misspelling is CLEARLY and CONSISTENTLY visible — the wrong form genuinely appears on screen.
  • NOT real if the text actually reads as a normal, correctly-spelled word and the flagged typo was just a misread of stylized/blurry glyphs.
  • When uncertain, answer NOT real. A correct caption must never be flagged.
Output Latin-script Hinglish only (never Devanagari).

Return ONLY this JSON, nothing else:
{"real": true or false, "msg": "<refined finding if real, else empty>", "fix": "<fix if real, else empty>"}`
    : `These ${window.length} frames are in chronological order, spanning ${fmtTs(lo)}–${fmtTs(hi)} of a video whose captions animate IN progressively — one word/phrase at a time — and LAG behind the voiceover. A previous QC pass flagged this at ${fmtTs(ts)}:

FLAGGED: ${it.msg}

Judge against the caption's MOST COMPLETE state across ALL of these frames:
  • A word cut short early but that COMPLETES in a later frame ("econo"→"economy") is an animation reveal → NOT real.
  • Text the caption seems to be MISSING early but that APPEARS in a later frame (the sentence continuing, e.g. "currency stability aur global credibility") is progressive reveal → NOT real.
  • A caption showing a correct SUBSET of what the audio says is fine → NOT real.
  • REAL only if a clearly VISIBLE word is wrong/misspelled, OR the "missing" text NEVER appears in any of these frames.
Output Latin-script Hinglish only (never Devanagari).${audio ? `\n\nAUDIO (voiceover) for this window:\n${audio}` : ""}

Return ONLY this JSON, nothing else:
{"real": true or false, "msg": "<refined finding if real, else empty>", "fix": "<fix if real, else empty>"}`;
  const content = [{ type: "text", text: promptText }];
  window.forEach((f, i) => {
    content.push({ type: "text", text: `[FRAME ${i}] timestamp=${f.ts}` });
    content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: f.data } });
  });

  try {
    const res = await postMessages({ model, max_tokens: 400, temperature: 0, messages: [{ role: "user", content }] }, signal);
    if (!res.ok) return { real: true };
    const data = await res.json();
    recordUsage(data?.usage);   // verification calls count toward the cost ledger too
    const text = (data?.content?.map((b) => b.text || "").join("") || "").trim();
    const m = text.match(/\{[\s\S]*\}/);
    if (!m) return { real: true };
    const v = JSON.parse(m[0]);
    return { real: !!v.real, msg: v.msg, fix: v.fix };
  } catch (e) {
    if (e.name === "AbortError") throw e;
    return { real: true };   // verification failed → keep (never silently lose a real error)
  }
}

// Verify every animation-suspect finding (in parallel), drop the ones that turn
// out to be mid-animation reveals, refine the ones that are real, renumber ids.
async function verifyAnimationSuspects(issues, plan, signal, onProgress = () => {}) {
  const model = (MODES[plan.modeId] || MODES[DEFAULT_MODE]).model;
  // Stable-frame double-check, three classes against neighbouring frames:
  //   • animation/truncation reveals,
  //   • OCR doubled-letter misreads of stylized captions ("PATTERN"→"PATTTERN"),
  //   • every other would-be ACTUAL MISTAKE on visible text (catch-all).
  const suspects = issues.filter((it) => isAnimationSuspect(it) || isOcrSuspect(it) || needsStableVerify(it));
  if (suspects.length === 0) return issues;

  const verdicts = new Map();
  let done = 0;
  const tasks = suspects.map((it) => async () => {
    if (signal?.aborted) return;
    const v = await verifyFinding(it, plan.frames, plan.transcript, signal, { model }).catch(() => ({ real: true }));
    verdicts.set(it.id, v);
    onProgress({ current: ++done, total: suspects.length });
  });
  await runWithConcurrency(tasks, 6);

  const out = [];
  for (const it of issues) {
    const v = verdicts.get(it.id);
    if (!v) { out.push(it); continue; }          // not a suspect → keep as-is
    if (!v.real) {
      // Animation/OCR misreads are high-precision false positives → drop.
      if (isAnimationSuspect(it) || isOcrSuspect(it)) continue;
      // A broader spelling/grammar "mistake" the stable frames don't confirm →
      // never an Actual Mistake; demote to Needs Review so a human can verify.
      out.push({ ...it, forcedTier: "review", confidence: "low", why: `${it.why ? it.why + " " : ""}(Checked against nearby frames — the stable on-screen text may already be correct; please verify.)` });
      continue;
    }
    // CONFIRMED real & stably visible. Mark spelling/OCR suspects as verified so
    // issueTier promotes them to Actual Mistake instead of leaving them in Review.
    const confirmed = v.msg ? { ...it, msg: v.msg, fix: v.fix || it.fix } : { ...it };
    if (isOcrSuspect(it) || needsStableVerify(it)) confirmed.verified = true;
    out.push(confirmed);
  }
  out.forEach((x, i) => { x.id = i + 1; });
  return out;
}

// Estimate frames, API calls, tokens, and dollars for THIS mode's scan — shown
// on the confirm screen BEFORE scanning. Vision tokens ≈ (w × h) / 750 per
// image. Prompt caching means only the FIRST call pays full instruction tokens;
// the rest read the cached prefix at ~0.1×, so we discount accordingly.
function estimateScanCost(durationSec, frameW, frameH, mode) {
  const cfg = mode || MODES[DEFAULT_MODE];
  const duration = durationSec > 0 ? durationSec : 60;
  const w = frameW > 0 ? frameW : 1280;
  const h = frameH > 0 ? frameH : 720;

  const frames = Math.max(8, Math.min(MAX_TOTAL_FRAMES, Math.ceil(duration * cfg.coverageFps)));
  const scaledW = Math.min(w, MAX_FRAME_WIDTH);
  const ratio = w > 0 ? scaledW / w : 1;
  const scaledH = Math.round(h * ratio);
  const tokensPerImage = Math.round((scaledW * scaledH) / 750);

  const techBatches = Math.ceil(frames / BATCH_SIZE);
  const creativeFrames = cfg.runCreative ? Math.min(frames, CREATIVE_FRAME_COUNT) : 0;
  const totalCalls = techBatches + (cfg.runCreative ? 1 : 0);

  // Instruction tokens: 1 full write + the rest at ~0.1× (cache reads).
  const promptTokens = PROMPT_TOKENS_PER_CALL * (1 + 0.1 * Math.max(0, totalCalls - 1));
  const inputTokens = promptTokens + (frames + creativeFrames) * tokensPerImage;
  const outputTokens = totalCalls * OUTPUT_TOKENS_PER_CALL;

  const cost =
    (inputTokens / 1e6) * cfg.priceIn +
    (outputTokens / 1e6) * cfg.priceOut;

  return { frames, calls: totalCalls, inputTokens, outputTokens, tokensPerImage, cost, model: cfg.model };
}

// Status dot. Asks our own server whether the AI key is set up — a FREE check
// (it used to send a small paid AI request on every page open).
async function probeApi() {
  try {
    const res = await fetch("/api/status");
    if (res.status === 404 && import.meta.env.DEV) return { ok: true };   // local dev server
    const j = await res.json().catch(() => ({}));
    if (res.ok && j.ok) return { ok: true };
    return { ok: false, status: res.status, detail: j.detail || "The server is not ready." };
  } catch (e) {
    return { ok: false, detail: e.message };
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// 4. UI COMPONENTS
// ═════════════════════════════════════════════════════════════════════════════

// Live countdown shown DURING analysis. Counts down from the mode's hard
// wall-clock cap (`capMs`) toward the `deadline` (epoch ms). The guardrail
// aborts lagging segments around this same cap, so the timer is a real promise
// to the user, not decoration.
function Countdown({ deadline, capMs }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!deadline) return;
    const id = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(id);
  }, [deadline]);
  if (!deadline) return null;
  const remMs = Math.max(0, deadline - now);
  const pct = capMs > 0 ? Math.max(0, Math.min(100, (remMs / capMs) * 100)) : 0;
  const danger = remMs <= capMs * 0.2;
  const over = remMs <= 0;
  const color = over ? T.redDeep : danger ? T.redBright : "#10b981";
  return (
    <div style={{ marginBottom: 22 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 8, marginBottom: 8 }}>
        <span style={{ fontSize: 12, color: T.textDim }}>{over ? "Time cap reached" : "Max time remaining"}</span>
        <span style={{ fontSize: 22, fontWeight: 800, fontFamily: "DM Mono, monospace", color, letterSpacing: "0.02em" }}>
          {fmtTs(Math.ceil(remMs / 1000))}
        </span>
      </div>
      <div style={{ height: 4, background: "rgba(255,255,255,0.07)", borderRadius: 4, overflow: "hidden", maxWidth: 320, margin: "0 auto" }}>
        <div style={{ height: "100%", width: `${pct}%`, background: color, borderRadius: 4, transition: "width 0.25s linear" }} />
      </div>
    </div>
  );
}

// Speed-mode picker shown on the confirm screen. Two mutually-exclusive cards.
// Clean line icons (premium feel, not chunky unicode symbols).
function CheckIcon({ color = "currentColor", size = 13 }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><path d="M20 6 9 17l-5-5" /></svg>;
}
function XIcon({ color = "currentColor", size = 12 }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><path d="M18 6 6 18M6 6l12 12" /></svg>;
}
function ChatIcon({ color = "currentColor", size = 12 }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /></svg>;
}

// Small hover/tap info bubble — keeps explanatory text off the main UI.
function InfoDot({ text }) {
  const [show, setShow] = useState(false);
  return (
    <span
      style={{ position: "relative", display: "inline-flex", alignItems: "center" }}
      onMouseEnter={() => setShow(true)}
      onMouseLeave={() => setShow(false)}
      onClick={(e) => { e.preventDefault(); e.stopPropagation(); setShow((s) => !s); }}
    >
      <span style={{ width: 15, height: 15, borderRadius: "50%", border: `1px solid ${T.border}`, color: T.textDim, fontSize: 9.5, fontStyle: "italic", fontWeight: 700, fontFamily: "Georgia, serif", display: "inline-flex", alignItems: "center", justifyContent: "center", cursor: "help", lineHeight: 1 }}>i</span>
      {show && (
        <span style={{ position: "absolute", bottom: "135%", left: "50%", transform: "translateX(-50%)", width: 210, padding: "8px 11px", borderRadius: 9, background: "#221a1e", border: `1px solid ${T.border}`, color: T.textMute, fontSize: 11, lineHeight: 1.5, fontWeight: 500, textTransform: "none", letterSpacing: 0, zIndex: 70, boxShadow: "0 10px 28px rgba(0,0,0,0.55)", pointerEvents: "none", textAlign: "left" }}>{text}</span>
      )}
    </span>
  );
}

// Compact, premium pick-cards: icon + label + info dot only. Details on hover.
function PickCards({ icon, title, options, value, onChange, cols = 2 }) {
  return (
    <div style={{ width: "100%", maxWidth: 540, marginBottom: 18 }}>
      <div style={{ fontSize: 10.5, color: T.textDim, fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase", marginBottom: 9 }}>
        {icon} {title}
      </div>
      <div style={{ display: "grid", gridTemplateColumns: `repeat(${cols}, 1fr)`, gap: 10 }}>
        {options.map((o) => {
          const active = value === o.id;
          return (
            <button
              key={o.id}
              type="button"
              onClick={() => onChange(o.id)}
              style={{
                display: "flex", alignItems: "center", gap: 9, padding: "13px 14px", borderRadius: 12, cursor: "pointer",
                background: active ? T.redTint : "rgba(255,255,255,0.025)",
                border: `1px solid ${active ? T.borderHot : T.border}`,
                boxShadow: active ? "0 4px 16px rgba(220,38,38,0.15)" : "none",
                transition: "all 0.15s",
              }}
            >
              <span style={{ fontSize: 16 }}>{o.icon}</span>
              <span style={{ fontSize: 13, fontWeight: 700, color: active ? "white" : T.textMute }}>{o.label}</span>
              <span style={{ marginLeft: "auto", display: "inline-flex", alignItems: "center", gap: 7 }}>
                {active && <span style={{ fontSize: 11, color: T.redLight }}>✓</span>}
                <InfoDot text={o.tip} />
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function ModeSelector({ mode, setMode }) {
  const options = Object.values(MODES).map((m) => ({
    id: m.id, icon: m.icon, label: m.label,
    tip: `${m.blurb} (${m.model.replace("claude-", "")} · ${m.coverageFps} fps).`,
  }));
  return <PickCards icon="⚙️" title="Speed mode" options={options} value={mode} onChange={setMode} />;
}

// Text-scope toggle: QC only the caption/subtitle layer (default) or every piece
// of on-screen text. Default avoids false errors from incidental in-shot text.
function ScopeSelector({ scopeMode, setScopeMode }) {
  const options = [
    { id: "captions", icon: "💬", label: "Only captions", tip: "Subtitles & title overlays only — ignores iPad notes, whiteboards, slides, app UI and background text." },
    { id: "all", icon: "🔍", label: "All on-screen text", tip: "Also QCs handwriting, whiteboards, documents and every other visible word in the frame." },
  ];
  return <PickCards icon="🎯" title="Text scope" options={options} value={scopeMode} onChange={setScopeMode} />;
}

// Collapsible help — keeps detailed explanations off the main screen.
const FAQ_ITEMS = [
  { q: "How does BB QC Labs work?", a: "Upload a video, choose a scan type, and start. We check every frame's on-screen text for spelling, grammar, trading terms, numbers and brand mistakes, then give you a clean report to review." },
  { q: "What is Urgent Pass?", a: "A fast, low-cost scan for objective visible-text errors — spelling, grammar and safe-zones." },
  { q: "What is Deep Audit?", a: "Everything in Urgent Pass plus creative & retention feedback (hooks, pacing, branding). Slower and slightly pricier." },
  { q: "“Only captions” vs “All on-screen text”?", a: "“Only captions” reviews just the subtitle/title overlays the editor added and ignores iPad notes, whiteboards, slides and background text. “All on-screen text” reviews every visible word." },
  { q: "What is the Magic Prompt?", a: "An optional brief — paste your script, brand terms or specific checks and QC cross-references the video against them." },
  { q: "What does Retention Mode do?", a: "A preset that focuses the audit on hooks, pacing and watch-time retention." },
  { q: "How does QC feedback improve results?", a: "When you mark something “Not an issue” or add a missed one, QC remembers it and applies it on future scans — like a custom dictionary." },
];
function HelpFAQ() {
  const [open, setOpen] = useState(false);
  return (
    <div style={{ width: "100%", maxWidth: 540, marginTop: 26 }}>
      <button onClick={() => setOpen((v) => !v)} style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer", color: T.textDim, fontSize: 12, fontWeight: 600, background: "none", padding: "6px 0" }}>
        <span style={{ transform: open ? "rotate(90deg)" : "none", transition: "transform 0.15s", display: "inline-block" }}>▸</span>
        Help &amp; FAQ
      </button>
      {open && (
        <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 6 }}>
          {FAQ_ITEMS.map((f, i) => (
            <details key={i} style={{ background: "rgba(255,255,255,0.02)", border: `1px solid ${T.border}`, borderRadius: 10, padding: "10px 13px" }}>
              <summary style={{ cursor: "pointer", fontSize: 12.5, fontWeight: 600, color: "white", listStyle: "none" }}>{f.q}</summary>
              <p style={{ fontSize: 12, color: T.textMute, lineHeight: 1.55, marginTop: 7 }}>{f.a}</p>
            </details>
          ))}
        </div>
      )}
    </div>
  );
}

function ScoreRing({ score, size = 64 }) {
  const r = size * 0.4, circ = 2 * Math.PI * r;
  const color = score >= 80 ? "#10b981" : score >= 60 ? "#f59e0b" : T.redBright;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
      <circle cx={size/2} cy={size/2} r={r} fill="none" stroke="rgba(255,255,255,0.06)" strokeWidth={size*0.08}/>
      <circle cx={size/2} cy={size/2} r={r} fill="none" stroke={color} strokeWidth={size*0.08}
        strokeDasharray={`${(score/100)*circ} ${circ}`} strokeLinecap="round"
        style={{transform:"rotate(-90deg)",transformOrigin:"50% 50%",transition:"stroke-dasharray 1s ease"}}/>
      <text x="50%" y="54%" textAnchor="middle" fill={color} fontSize={size*0.22} fontWeight="700" fontFamily="DM Mono, monospace">{score}</text>
    </svg>
  );
}

function Timeline({ issues, currentTs, duration, doneIds, onSeek }) {
  const D = duration || 60;
  const done = doneIds || new Set();
  const timedIssues = issues.filter(i => i.ts != null && i.ts <= D);
  const step = D > 30 ? 10 : Math.max(1, Math.round(D / 9));
  const ticks = [];
  for (let t = 0; t <= D; t += step) ticks.push(t);

  return (
    <div style={{ userSelect: "none" }}>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}>
        <span style={{ fontSize: 11, color: T.textDim, fontFamily: "DM Mono, monospace" }}>0:00</span>
        <span style={{ fontSize: 11, color: T.textDim, fontFamily: "DM Mono, monospace" }}>{fmtTs(Math.round(D))}</span>
      </div>
      <div
        onClick={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const ratio = (e.clientX - rect.left) / rect.width;
          onSeek(Math.round(ratio * D));
        }}
        style={{ position: "relative", height: 44, background: "rgba(255,255,255,0.03)", borderRadius: 10, cursor: "crosshair", border: `1px solid ${T.border}` }}
      >
        {ticks.map(t => (
          <div key={t} style={{ position: "absolute", left: `${(t/D)*100}%`, top: 0, bottom: 0, width: 1, background: "rgba(255,255,255,0.05)" }}>
            <span style={{ position: "absolute", bottom: -16, left: "50%", transform: "translateX(-50%)", fontSize: 9, color: "rgba(255,255,255,0.2)", fontFamily: "DM Mono, monospace", whiteSpace: "nowrap" }}>{fmtTs(t)}</span>
          </div>
        ))}
        {timedIssues.map(issue => {
          const left = `${(issue.ts / D) * 100}%`;
          const s = SEV[issue.severity];
          const isActive = currentTs != null && Math.abs(currentTs - issue.ts) < 0.5;
          const isCreative = issue.category === "creative_retention";
          const isDone = done.has(issue.id);
          // Technical = solid dot (red/amber/green by severity); creative = hollow
          // purple ring; DONE = dimmed green dot. Spot the populations at a glance.
          return (
            <div
              key={issue.id}
              onClick={(e) => { e.stopPropagation(); onSeek(issue.ts); }}
              title={`${isDone ? "✓ done · " : ""}${fmtTs(issue.ts)} · ${isCreative ? "💡 " : ""}${issue.msg}`}
              style={{
                position: "absolute", left, top: "50%", transform: "translate(-50%,-50%)",
                width: isActive ? 16 : 11, height: isActive ? 16 : 11,
                borderRadius: "50%",
                background: isDone ? "#10b981" : (isCreative ? "transparent" : s.dot),
                opacity: isDone ? 0.45 : 1,
                cursor: "pointer",
                border: (isCreative && !isDone)
                  ? `2px solid ${T.purpleBright}`
                  : (isActive ? `2px solid white` : `2px solid rgba(0,0,0,0.5)`),
                boxShadow: isActive
                  ? `0 0 0 4px ${(isDone ? "#10b981" : isCreative ? T.purpleBright : s.dot)}55`
                  : "none",
                transition: "all 0.15s ease", zIndex: isActive ? 10 : 5,
              }}
            />
          );
        })}
        {currentTs != null && (
          <div style={{
            position: "absolute", left: `${(currentTs / D) * 100}%`, top: -4, bottom: -4,
            width: 2, background: "white", borderRadius: 2, pointerEvents: "none", zIndex: 20,
            boxShadow: "0 0 8px rgba(255,255,255,0.6)",
          }}>
            <div style={{ position: "absolute", top: -5, left: "50%", transform: "translateX(-50%)", width: 10, height: 10, borderRadius: "50%", background: "white" }} />
          </div>
        )}
      </div>
    </div>
  );
}

function IssueCard({ issue, isSelected, onClick, isDone, onToggleDone, onLearnCorrect, onFeedback }) {
  const [learning, setLearning] = useState(false);
  const [term, setTerm] = useState("");
  const [fbOpen, setFbOpen] = useState(false);
  const [fbType, setFbType] = useState(null);
  const [fbNote, setFbNote] = useState("");
  const [fbSent, setFbSent] = useState(false);
  const [showWhy, setShowWhy] = useState(false);
  const s = SEV[issue.severity];
  const check = CHECKS.find(c => c.id === issue.checkId);
  const isCreative = issue.category === "creative_retention";
  const tier = issueTier(issue);
  const tr = TIER[tier] || TIER.review;
  // Creative cards get a purple left-stripe; completed items go green + dimmed.
  const stripeColor = isDone ? "#10b981" : isCreative ? T.purpleBright : s.dot;
  const selectedBorder = isCreative ? T.purpleBright + "60" : s.dot + "60";
  const selectedBg = isCreative ? T.purpleTint : s.bg;
  return (
    <div
      onClick={() => onClick(issue)}
      style={{
        position: "relative",
        padding: "12px 14px 12px 18px",
        borderRadius: 10,
        background: isSelected ? selectedBg : "rgba(255,255,255,0.02)",
        border: `1px solid ${isSelected ? selectedBorder : T.border}`,
        cursor: "pointer",
        transition: "all 0.15s",
        opacity: isDone ? 0.55 : 1,
        boxShadow: isSelected && isCreative ? "0 0 24px rgba(168,85,247,0.15)" : "none",
      }}
    >
      <div style={{ position: "absolute", left: 0, top: 12, bottom: 12, width: 3, background: stripeColor, borderRadius: 2 }} />
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6, flexWrap: "wrap" }}>
        {issue.ts != null && (
          <span style={{
            fontSize: 11,
            fontFamily: "DM Mono, monospace",
            color: isCreative ? T.purpleLight : T.redLight,
            fontWeight: 600,
          }}>
            ▶ {fmtTs(issue.ts)}
          </span>
        )}
        {isCreative ? (
          <span style={{
            fontSize: 9,
            padding: "2px 7px",
            borderRadius: 4,
            background: T.purpleTint,
            color: T.purpleLight,
            fontWeight: 800,
            letterSpacing: "0.06em",
            border: `1px solid ${T.borderPurple}`,
          }}>
            💡 IDEA
          </span>
        ) : (
          <span style={{ fontSize: 9, padding: "2px 7px", borderRadius: 4, background: s.badge, color: s.badgeText, fontWeight: 800, letterSpacing: "0.06em" }}>
            {s.label}
          </span>
        )}
        {!isCreative && issue.confidence && (
          <span title={`${issue.confidence} confidence`} style={{
            fontSize: 8.5, padding: "2px 6px", borderRadius: 4, fontWeight: 800,
            letterSpacing: "0.06em", textTransform: "uppercase",
            background: issue.confidence === "high" ? T.red : issue.confidence === "medium" ? "rgba(245,158,11,0.12)" : "rgba(255,255,255,0.06)",
            color: issue.confidence === "high" ? "white" : issue.confidence === "medium" ? "#fcd34d" : T.textDim,
            border: `1px solid ${issue.confidence === "high" ? T.red : issue.confidence === "medium" ? "rgba(245,158,11,0.3)" : T.border}`,
            boxShadow: issue.confidence === "high" ? "0 1px 6px rgba(220,38,38,0.4)" : "none",
          }}>
            {issue.confidence}
          </span>
        )}
        {!isCreative && (
          <span title={tr.label} style={{ fontSize: 8.5, padding: "2px 6px", borderRadius: 4, fontWeight: 800, letterSpacing: "0.06em", textTransform: "uppercase", color: tr.color, background: `${tr.color}1a`, border: `1px solid ${tr.color}55` }}>
            {tr.short}
          </span>
        )}
        {!isCreative && issue.textSource === "visual" && (
          <span title="From incidental in-shot text (iPad / whiteboard / slide / UI), not the caption layer" style={{ fontSize: 8.5, padding: "2px 6px", borderRadius: 4, fontWeight: 800, letterSpacing: "0.06em", textTransform: "uppercase", color: "#7dd3fc", background: "rgba(125,211,252,0.10)", border: "1px solid rgba(125,211,252,0.4)" }}>
            📺 Visual text
          </span>
        )}
        <span style={{ fontSize: 11, color: T.textDim, marginLeft: "auto" }}>
          {check?.icon} {check?.label}
        </span>
      </div>
      <p style={{ fontSize: 13, color: "white", lineHeight: 1.45, fontWeight: 600, textDecoration: isDone ? "line-through" : "none" }}>{issue.msg}</p>
      <div style={{ display: "flex", flexDirection: "column", gap: 3, marginTop: 6 }}>
        {issue.captionText && (
          <p style={{ fontSize: 11.5, lineHeight: 1.5, margin: 0 }}>
            <span style={{ color: T.textDim }}>Caption: </span>
            <span style={{ color: "rgba(255,255,255,0.85)" }}>“{issue.captionText}”</span>
          </p>
        )}
        {issue.audioText && (
          <p style={{ fontSize: 11.5, lineHeight: 1.5, margin: 0 }}>
            <span style={{ color: T.textDim }}>🎙 Voiceover: </span>
            <span style={{ color: "rgba(255,255,255,0.85)" }}>“{issue.audioText}”</span>
          </p>
        )}
        {issue.fix && (
          <p style={{ fontSize: 11, lineHeight: 1.5, margin: 0, color: T.redLight }}>
            <span style={{ color: T.textDim }}>Fix: </span>{issue.fix}
          </p>
        )}
        {issue.why && (
          <div style={{ marginTop: 1 }}>
            <button
              onClick={(e) => { e.stopPropagation(); setShowWhy((v) => !v); }}
              style={{ fontSize: 10.5, color: T.textDim, cursor: "pointer", background: "none", fontWeight: 600, padding: 0, display: "inline-flex", alignItems: "center", gap: 4 }}
            >
              <span style={{ transform: showWhy ? "rotate(90deg)" : "none", transition: "transform 0.15s", display: "inline-block" }}>▸</span>
              Why?
            </button>
            {showWhy && (
              <p style={{ fontSize: 11, lineHeight: 1.5, margin: "4px 0 0", color: T.textMute }}>{issue.why}</p>
            )}
          </div>
        )}
      </div>
      {onToggleDone && (
        <div style={{ display: "flex", gap: 7, flexWrap: "wrap", marginTop: 11, alignItems: "center" }}>
          <button
            onClick={(e) => { e.stopPropagation(); onToggleDone(issue.id); }}
            style={{
              padding: "6px 13px", borderRadius: 20, cursor: "pointer",
              border: `1px solid ${isDone ? "rgba(16,185,129,0.5)" : T.border}`,
              background: isDone ? "rgba(16,185,129,0.12)" : "rgba(255,255,255,0.03)",
              color: isDone ? "#34d399" : T.textMute, fontSize: 11.5, fontWeight: 600,
              display: "inline-flex", alignItems: "center", gap: 6, transition: "all 0.15s",
            }}
          >
            {isDone
              ? <><CheckIcon color="#34d399" /> Fixed · undo</>
              : <><CheckIcon color={T.textDim} /> Mark as fixed</>}
          </button>
          {onLearnCorrect && !isCreative && !learning && (
            <button
              onClick={(e) => { e.stopPropagation(); setTerm(issue.captionText || ""); setLearning(true); }}
              title="Tell QC this is actually correct — it won't flag this word again on any video"
              style={{
                padding: "6px 13px", borderRadius: 20, cursor: "pointer",
                border: `1px solid ${T.border}`, background: "rgba(255,255,255,0.03)",
                color: T.textMute, fontSize: 11.5, fontWeight: 600,
                display: "inline-flex", alignItems: "center", gap: 6, transition: "all 0.15s",
              }}
            >
              <XIcon color={T.textDim} /> Not an issue
            </button>
          )}
        </div>
      )}
      {learning && (
        <div onClick={(e) => e.stopPropagation()} style={{ marginTop: 10, padding: 10, borderRadius: 8, background: "rgba(125,211,252,0.06)", border: "1px solid rgba(125,211,252,0.3)" }}>
          <p style={{ fontSize: 10.5, color: T.textDim, marginBottom: 6, lineHeight: 1.4 }}>
            Mark as correct — the AI will never flag this word again (on any video). Trim to just the correct word for best reuse.
          </p>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            <input
              value={term}
              autoFocus
              onChange={(e) => setTerm(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && term.trim()) { onLearnCorrect(issue, term.trim()); } if (e.key === "Escape") setLearning(false); }}
              placeholder="correct word or phrase"
              style={{ flex: 1, minWidth: 150, padding: "6px 10px", borderRadius: 8, background: "rgba(255,255,255,0.06)", border: `1px solid ${T.border}`, color: "white", fontSize: 11.5, outline: "none" }}
            />
            <button
              onClick={() => { const t = term.trim(); if (t) onLearnCorrect(issue, t); }}
              style={{ padding: "6px 12px", borderRadius: 8, cursor: "pointer", border: "1px solid rgba(125,211,252,0.5)", background: "rgba(125,211,252,0.14)", color: "#7dd3fc", fontSize: 11, fontWeight: 800 }}
            >
              ✓ Learn word
            </button>
            <button
              onClick={() => setLearning(false)}
              style={{ padding: "6px 12px", borderRadius: 8, cursor: "pointer", border: `1px solid ${T.border}`, background: "rgba(255,255,255,0.04)", color: T.textDim, fontSize: 11, fontWeight: 700 }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      {onFeedback && !isCreative && (
        fbSent ? (
          <p style={{ marginTop: 8, fontSize: 10.5, color: "#34d399", fontWeight: 600, display: "inline-flex", alignItems: "center", gap: 5 }}><CheckIcon color="#34d399" size={12} /> Feedback sent for QC review</p>
        ) : !fbOpen ? (
          <button
            onClick={(e) => { e.stopPropagation(); setFbOpen(true); }}
            title="Admin: rate this finding to improve QC"
            style={{ marginTop: 8, padding: "5px 12px", borderRadius: 20, cursor: "pointer", border: `1px solid ${T.border}`, background: "rgba(255,255,255,0.03)", color: T.textDim, fontSize: 11, fontWeight: 600, display: "inline-flex", alignItems: "center", gap: 6 }}
          >
            <ChatIcon color={T.textDim} /> Send feedback
          </button>
        ) : (
          <div onClick={(e) => e.stopPropagation()} style={{ marginTop: 8, padding: 10, borderRadius: 8, background: "rgba(168,85,247,0.06)", border: "1px solid rgba(168,85,247,0.3)" }}>
            <p style={{ fontSize: 10.5, color: T.textDim, marginBottom: 6 }}>Admin feedback — how did QC do on this finding?</p>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 8 }}>
              {FEEDBACK_TYPES.filter((t) => t.id !== "missed").map((t) => (
                <button key={t.id} onClick={() => setFbType(t.id)}
                  style={{ padding: "4px 9px", borderRadius: 7, cursor: "pointer", fontSize: 10.5, fontWeight: 700,
                    color: fbType === t.id ? "#fff" : t.color, background: fbType === t.id ? t.color : `${t.color}1a`,
                    border: `1px solid ${t.color}66` }}>{t.label}</button>
              ))}
            </div>
            <input value={fbNote} onChange={(e) => setFbNote(e.target.value)} placeholder="Note (optional)"
              style={{ width: "100%", padding: "6px 10px", borderRadius: 8, background: "rgba(255,255,255,0.06)", border: `1px solid ${T.border}`, color: "white", fontSize: 11, outline: "none", marginBottom: 8 }} />
            <div style={{ display: "flex", gap: 6 }}>
              <button
                onClick={() => { if (fbType) { onFeedback({ type: fbType, issueId: issue.id, caption: issue.captionText, msg: issue.msg, note: fbNote.trim() || null }); setFbSent(true); } }}
                disabled={!fbType}
                style={{ padding: "6px 12px", borderRadius: 8, cursor: fbType ? "pointer" : "not-allowed", border: "none", background: fbType ? T.gradientPurple : "rgba(255,255,255,0.06)", color: fbType ? "white" : T.textDim, fontSize: 11, fontWeight: 800 }}
              >
                Log feedback
              </button>
              <button onClick={() => { setFbOpen(false); setFbType(null); setFbNote(""); }} style={{ padding: "6px 12px", borderRadius: 8, cursor: "pointer", border: `1px solid ${T.border}`, background: "rgba(255,255,255,0.04)", color: T.textDim, fontSize: 11, fontWeight: 700 }}>Cancel</button>
            </div>
          </div>
        )
      )}
    </div>
  );
}

// Shown instead of QC Check until this browser has been unlocked with the team code.
function TeamCodeGate({ checking, notice, onUnlock }) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const submit = async (e) => {
    e?.preventDefault?.();
    if (!code.trim() || busy) return;
    setBusy(true); setErr("");
    const r = await onUnlock(code.trim());
    setBusy(false);
    if (!r.ok) setErr(r.message || "That code is not right. Check it and try again.");
  };
  return (
    <div className="fade-in" style={{ maxWidth: 440, margin: "60px auto", padding: 28, borderRadius: 18, background: "rgba(255,255,255,0.03)", border: `1px solid ${T.border}`, textAlign: "center" }}>
      <div style={{ fontSize: 40, marginBottom: 10 }}>🔒</div>
      <h2 style={{ fontSize: 22, fontWeight: 800, marginBottom: 8 }}>QC Check is for the BB team</h2>
      {checking ? (
        <p style={{ fontSize: 14, color: T.textMute }}>Checking your saved code…</p>
      ) : (
        <form onSubmit={submit}>
          <p style={{ fontSize: 14, color: T.textMute, lineHeight: 1.5, marginBottom: 18 }}>
            Type the team code once. This browser will remember it.
          </p>
          {notice && !err && <p style={{ fontSize: 13, color: T.redLight, marginBottom: 12 }}>{notice}</p>}
          <input type="password" value={code} onChange={(e) => setCode(e.target.value)} placeholder="Team code" autoFocus autoComplete="off"
            style={{ width: "100%", padding: "13px 14px", borderRadius: 11, border: `1px solid ${err ? T.borderHot : T.border}`, background: "rgba(0,0,0,0.35)", color: "white", fontSize: 16, fontFamily: "inherit", outline: "none", textAlign: "center", marginBottom: 12 }} />
          {err && <p style={{ fontSize: 13, color: T.redLight, marginBottom: 12 }}>{err}</p>}
          <button type="submit" disabled={busy || !code.trim()}
            style={{ width: "100%", padding: "13px 14px", borderRadius: 11, background: T.gradient, color: "white", fontSize: 15, fontWeight: 800, cursor: busy || !code.trim() ? "default" : "pointer", opacity: busy || !code.trim() ? 0.6 : 1 }}>
            {busy ? "Checking…" : "Unlock QC Check"}
          </button>
          <p style={{ fontSize: 12, color: T.textDim, marginTop: 14 }}>Don't have the code? Ask the BB team.</p>
        </form>
      )}
    </div>
  );
}

function Nav({ apiStatus, user, isAdminUser, onAdmin, onHome, onQc, section, showApi, onLock }) {
  const tab = (id, label, onClick) => (
    <button onClick={onClick} style={{ fontSize: 13, fontWeight: 800, color: section === id ? "white" : T.textMute, background: section === id ? "rgba(255,255,255,0.07)" : "transparent", border: `1px solid ${section === id ? T.border : "transparent"}`, borderRadius: 9, padding: "7px 14px", cursor: "pointer" }}>{label}</button>
  );
  const dotColor = !apiStatus.probed ? "#94a3b8" : apiStatus.ok ? "#10b981" : T.redBright;
  const dotLabel = !apiStatus.probed ? "Checking API…" : apiStatus.ok ? "API connected" : "API unavailable";
  return (
    <nav style={{ borderBottom: `1px solid ${T.border}`, background: "rgba(10,6,8,0.97)", backdropFilter: "blur(20px)", position: "sticky", top: 0, zIndex: 50 }}>
      <div style={{ maxWidth: 1480, margin: "0 auto", padding: "0 24px", height: 60, display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <div onClick={onHome} title="BB Studio home" style={{ display: "flex", alignItems: "center", gap: 12, cursor: "pointer" }}>
          <div style={{ width: 36, height: 36, borderRadius: 9, background: T.gradient, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 14, fontWeight: 800, letterSpacing: "-0.02em", boxShadow: "0 4px 12px rgba(220,38,38,0.3)" }}>BB</div>
          <div style={{ display: "flex", flexDirection: "column", lineHeight: 1.1 }}>
            <span style={{ fontWeight: 800, fontSize: 16, letterSpacing: "-0.01em" }}>BB Studio</span>
            <span style={{ fontSize: 10, color: T.textDim, letterSpacing: "0.04em" }}>Tools for editors</span>
          </div>
          <div onClick={(e) => e.stopPropagation()} style={{ display: "flex", gap: 4, marginLeft: 18 }}>
            {tab("tools", "▦ Tools", onHome)}
            {tab("qc", "🎬 QC Check", onQc)}
          </div>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          {showApi && <div style={{ display: "flex", gap: 8, alignItems: "center", padding: "5px 12px", borderRadius: 20, background: "rgba(255,255,255,0.04)", border: `1px solid ${T.border}` }} title={apiStatus.detail || ""}>
            <div style={{ width: 7, height: 7, borderRadius: "50%", background: dotColor, boxShadow: `0 0 8px ${dotColor}` }} />
            <span style={{ fontSize: 12, color: T.textMute }}>{dotLabel}</span>
          </div>}
          {showApi && onLock && (
            <button onClick={onLock} title="Lock QC Check on this browser, or switch to another code" style={{ fontSize: 11, fontWeight: 700, color: T.textMute, background: "rgba(255,255,255,0.04)", border: `1px solid ${T.border}`, borderRadius: 8, padding: "6px 12px", cursor: "pointer" }}>🔑 Change code</button>
          )}
          {user && isAdminUser && onAdmin && (
            <button onClick={onAdmin} title="Admin · QC monitor (all scans on this device)" style={{ fontSize: 11, fontWeight: 800, color: T.redLight, background: T.redTint, border: `1px solid ${T.borderHot}`, borderRadius: 8, padding: "6px 12px", cursor: "pointer" }}>🛡 Admin</button>
          )}
        </div>
      </div>
    </nav>
  );
}

function MagicPresetChips({ activeId, onPick }) {
  return (
    <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 10 }}>
      {PRESETS.map((p) => {
        const isActive = activeId === p.id;
        return (
          <button
            key={p.id}
            type="button"
            onClick={() => onPick(p)}
            title={p.text}
            style={{
              padding: "7px 14px",
              borderRadius: 22,
              background: isActive ? T.gradientPurple : "rgba(255,255,255,0.025)",
              border: `1px solid ${isActive ? T.borderPurple : T.border}`,
              color: isActive ? "white" : T.textMute,
              fontSize: 12,
              fontWeight: 600,
              cursor: "pointer",
              display: "inline-flex",
              alignItems: "center",
              gap: 7,
              transition: "all 0.15s",
              boxShadow: isActive ? "0 4px 14px rgba(168,85,247,0.3)" : "none",
              whiteSpace: "nowrap",
            }}
            onMouseEnter={(e) => { if (!isActive) e.currentTarget.style.borderColor = T.borderPurple; }}
            onMouseLeave={(e) => { if (!isActive) e.currentTarget.style.borderColor = T.border; }}
          >
            <span style={{ fontSize: 13 }}>{p.icon}</span>
            <span>{p.label}</span>
          </button>
        );
      })}
    </div>
  );
}

function UploadStage({ dragOver, setDragOver, handleDrop, handleFile, fileRef, apiStatus, onDashboard }) {
  return (
    <div className="fade-in" style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", minHeight: "calc(100vh - 108px)", paddingTop: 40, paddingBottom: 40 }}>
      {onDashboard && (
        <button onClick={onDashboard} style={{ alignSelf: "flex-start", marginBottom: 12, padding: "8px 14px", borderRadius: 9, background: "rgba(255,255,255,0.05)", color: T.textMute, fontSize: 12, fontWeight: 600, cursor: "pointer", border: `1px solid ${T.border}` }}>
          ← Dashboard
        </button>
      )}
      <div style={{ textAlign: "center", marginBottom: 36 }}>
        <h1 style={{ fontSize: 44, fontWeight: 800, letterSpacing: "-0.02em", lineHeight: 1.05 }}>
          Catch every QC mistake.<br />
          <span style={{ background: T.gradientText, WebkitBackgroundClip: "text", WebkitTextFillColor: "transparent" }}>
            Before delivery.
          </span>
        </h1>
        <p style={{ color: T.textDim, marginTop: 14, fontSize: 15, maxWidth: 540 }}>
          Drop a video. Claude reads every on-screen frame, spell-checks captions and titles, and flags safe-zone violations — with timestamps.
        </p>
      </div>

      <div
        onDragOver={e => { e.preventDefault(); setDragOver(true); }}
        onDragLeave={() => setDragOver(false)}
        onDrop={handleDrop}
        onClick={() => fileRef.current?.click()}
        style={{
          width: "100%", maxWidth: 540,
          border: `2px dashed ${dragOver ? T.red : "rgba(255,255,255,0.12)"}`,
          borderRadius: 20, padding: "60px 40px", textAlign: "center", cursor: "pointer",
          background: dragOver ? T.redTint : "rgba(255,255,255,0.02)",
          transition: "all 0.2s",
        }}
      >
        <div style={{ fontSize: 46, marginBottom: 16 }}>🎥</div>
        <p style={{ fontWeight: 700, fontSize: 18, marginBottom: 8 }}>Drop your video here</p>
        <p style={{ color: T.textDim, fontSize: 13, marginBottom: 24 }}>MP4, MOV, WebM, AVI — up to ~500 MB recommended</p>
        <span style={{ background: T.gradient, padding: "11px 32px", borderRadius: 10, fontSize: 13, fontWeight: 700, display: "inline-block", boxShadow: "0 4px 14px rgba(220,38,38,0.35)" }}>
          Select Video File
        </span>
        <input ref={fileRef} type="file" accept="video/*" style={{ display: "none" }} onChange={e => handleFile(e.target.files[0])} />
      </div>

      <p style={{ color: T.textMute, fontSize: 12, marginTop: 16 }}>
        After you pick a file you'll get a review step — add a brief / magic preset, then start the scan.
      </p>

      <div style={{ display: "flex", gap: 20, marginTop: 28, flexWrap: "wrap", justifyContent: "center", maxWidth: 700 }}>
        {CHECKS.filter(c => c.id !== "audio" && c.id !== "metadata").map(c => (
          <div key={c.id} style={{ display: "flex", alignItems: "center", gap: 6, color: T.textDim, fontSize: 13 }}>
            <span>{c.icon}</span><span>{c.label}</span>
          </div>
        ))}
      </div>

      {apiStatus.probed && !apiStatus.ok && (
        <div style={{ marginTop: 32, maxWidth: 540, padding: "12px 16px", borderRadius: 10, background: "rgba(239,68,68,0.07)", border: "1px solid rgba(239,68,68,0.3)", display: "flex", gap: 12, alignItems: "flex-start" }}>
          <span style={{ fontSize: 16 }}>⚠️</span>
          <div style={{ flex: 1 }}>
            <p style={{ fontSize: 13, fontWeight: 700, color: T.redLight, marginBottom: 4 }}>API not reachable</p>
            <p style={{ fontSize: 12, color: T.textMute, lineHeight: 1.5 }}>
              {apiStatus.detail || "The Anthropic API isn't responding."} Make sure <code style={{ background: "rgba(255,255,255,0.06)", padding: "1px 5px", borderRadius: 3 }}>ANTHROPIC_API_KEY</code> is set in <code style={{ background: "rgba(255,255,255,0.06)", padding: "1px 5px", borderRadius: 3 }}>.env</code> and restart the dev server (<code style={{ background: "rgba(255,255,255,0.06)", padding: "1px 5px", borderRadius: 3 }}>Ctrl+C</code> → <code style={{ background: "rgba(255,255,255,0.06)", padding: "1px 5px", borderRadius: 3 }}>npm run dev</code>).
            </p>
          </div>
        </div>
      )}
    </div>
  );
}

// Review step shown after a file is picked and BEFORE scanning starts. Lets the
// user preview the video, set the magic-prompt brief, then explicitly start.
// Small stat cell used by the cost calculator.
function Stat({ label, value, highlight }) {
  return (
    <div style={{ textAlign: "center" }}>
      <div style={{ fontSize: 18, fontWeight: 800, color: highlight ? "#34d399" : "white", fontFamily: "DM Mono, monospace" }}>{value}</div>
      <div style={{ fontSize: 10, color: T.textDim, marginTop: 2 }}>{label}</div>
    </div>
  );
}

function ConfirmStage({ file, videoUrl, onStart, onBack, referenceBrief, setReferenceBrief, activePresetId, setActivePresetId, mode, setMode, scopeMode, setScopeMode, admin }) {
  const briefChars = referenceBrief.length;
  const briefLimit = 4000;
  const sizeMb = file ? (file.size / (1024 * 1024)).toFixed(1) : "0";
  const [showCostDetail, setShowCostDetail] = useState(false);

  // Video metadata (read from the preview element) → live cost estimate.
  const [meta, setMeta] = useState({ duration: 0, w: 0, h: 0 });
  const est = useMemo(
    () => (meta.duration > 0 ? estimateScanCost(meta.duration, meta.w, meta.h, MODES[mode]) : null),
    [meta, mode]
  );

  return (
    <div className="fade-in" style={{ display: "flex", flexDirection: "column", alignItems: "center", minHeight: "calc(100vh - 108px)", paddingTop: 32, paddingBottom: 48 }}>
      <div style={{ textAlign: "center", marginBottom: 20 }}>
        <h1 style={{ fontSize: 30, fontWeight: 800, letterSpacing: "-0.02em" }}>Review &amp; start scan</h1>
        <p style={{ color: T.textDim, marginTop: 8, fontSize: 14, maxWidth: 540 }}>
          Add an optional brief or pick a magic preset, then start. Nothing runs until you click <strong>Start QC Scan</strong>.
        </p>
      </div>

      {/* Video preview + file meta */}
      <div style={{ width: "100%", maxWidth: 540, marginBottom: 20 }}>
        <div style={{ borderRadius: 14, overflow: "hidden", border: `1px solid ${T.border}`, background: "#000" }}>
          {videoUrl ? (
            <video
              src={videoUrl}
              controls
              muted
              playsInline
              onLoadedMetadata={e => {
                const v = e.currentTarget;
                setMeta({
                  duration: isFinite(v.duration) ? v.duration : 0,
                  w: v.videoWidth || 0,
                  h: v.videoHeight || 0,
                });
              }}
              style={{ width: "100%", display: "block", maxHeight: 300, background: "#000" }}
            />
          ) : (
            <div style={{ padding: 40, textAlign: "center", color: T.textDim }}>Loading preview…</div>
          )}
        </div>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: 10, gap: 12 }}>
          <span style={{ fontSize: 13, color: "white", fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>🎬 {file?.name}</span>
          <span style={{ fontSize: 12, color: T.textDim, fontFamily: "DM Mono, monospace", flexShrink: 0 }}>
            {meta.w > 0 ? `${meta.w}×${meta.h} · ` : ""}{meta.duration > 0 ? fmtTs(meta.duration) + " · " : ""}{sizeMb} MB
          </span>
        </div>
      </div>

      {/* ── Speed-mode selector ──────────────────────────────────────────── */}
      <ModeSelector mode={mode} setMode={setMode} />

      {/* ── Text-scope selector (captions only vs all on-screen text) ──────── */}
      <ScopeSelector scopeMode={scopeMode} setScopeMode={setScopeMode} />

      {/* ── Estimated cost — one clean line (technical detail behind admin) ── */}
      <div style={{ width: "100%", maxWidth: 540, marginBottom: 18, padding: "13px 16px", borderRadius: 12, background: "rgba(16,185,129,0.06)", border: "1px solid rgba(16,185,129,0.25)" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <span style={{ fontSize: 13, color: T.textMute, fontWeight: 600 }}>Estimated scan cost</span>
          <InfoDot text="Cost depends on video length and scan mode. Charged to your Anthropic credit." />
          <span style={{ marginLeft: "auto", fontSize: 18, fontWeight: 800, color: "#34d399", fontFamily: "DM Mono, monospace" }}>
            {est ? `$${est.cost.toFixed(2)}` : "…"}
          </span>
        </div>
        {admin && est && (
          <div style={{ marginTop: 8, borderTop: `1px solid ${T.border}`, paddingTop: 8 }}>
            <button onClick={() => setShowCostDetail((v) => !v)} style={{ fontSize: 10.5, color: T.textDim, cursor: "pointer", background: "none", fontWeight: 600 }}>
              {showCostDetail ? "▾" : "▸"} admin · debug breakdown
            </button>
            {showCostDetail && (
              <p style={{ fontSize: 10.5, color: T.textDim, lineHeight: 1.5, marginTop: 6, fontFamily: "DM Mono, monospace" }}>
                {MODES[mode].model.replace("claude-", "")} · {est.frames} frames @ {est.tokensPerImage} tok · {est.calls} calls · ~{(est.inputTokens / 1000).toFixed(0)}K in · ${MODES[mode].priceIn}/M in · ${MODES[mode].priceOut}/M out
              </p>
            )}
          </div>
        )}
      </div>

      {/* ── Magic prompt (optional brief) ──────────────────────────────────── */}
      <div style={{ width: "100%", maxWidth: 540 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 7, marginBottom: 8 }}>
          <label htmlFor="ref-brief" style={{ fontSize: 10.5, color: T.textDim, fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase" }}>
            ✨ Magic Prompt
          </label>
          <span style={{ fontSize: 10.5, color: T.textDim, textTransform: "none", letterSpacing: 0 }}>· optional</span>
          <InfoDot text="Paste your script, brand terms or specific checks and QC will cross-reference the video against them. Or tap a preset." />
          <span style={{ marginLeft: "auto", fontSize: 10, color: briefChars > briefLimit ? T.redBright : T.textDim, fontFamily: "DM Mono, monospace" }}>
            {briefChars}/{briefLimit}
          </span>
        </div>

        {/* One-click magic-prompt preset chips. Click → fills the textarea. */}
        <MagicPresetChips
          activeId={activePresetId}
          onPick={(p) => { setReferenceBrief(p.text); setActivePresetId(p.id); }}
        />

        <textarea
          id="ref-brief"
          value={referenceBrief}
          onChange={(e) => {
            setReferenceBrief(e.target.value);
            const match = PRESETS.find(p => p.text === e.target.value);
            setActivePresetId(match ? match.id : null);
          }}
          rows={4}
          placeholder={`Script, brand terms, or specific checks (optional)…`}
          style={{
            width: "100%", padding: "12px 14px", borderRadius: 10,
            background: "rgba(255,255,255,0.025)",
            border: `1px solid ${referenceBrief ? T.borderHot : T.border}`,
            color: "white", fontSize: 12, fontFamily: "DM Sans, sans-serif",
            lineHeight: 1.55, resize: "vertical", minHeight: 92, outline: "none",
            transition: "border-color 0.2s", boxSizing: "border-box",
          }}
          onFocus={(e) => { e.target.style.borderColor = T.red; }}
          onBlur={(e) => { e.target.style.borderColor = referenceBrief ? T.borderHot : T.border; }}
        />
      </div>

      {/* Actions */}
      <div style={{ display: "flex", gap: 12, marginTop: 24, width: "100%", maxWidth: 540 }}>
        <button
          onClick={onBack}
          style={{
            flexShrink: 0, padding: "13px 20px", borderRadius: 10, cursor: "pointer",
            background: "rgba(255,255,255,0.04)", border: `1px solid ${T.border}`,
            color: T.textDim, fontSize: 13, fontWeight: 600,
          }}
        >
          ← Different video
        </button>
        <button
          onClick={onStart}
          style={{
            flex: 1, padding: "13px 20px", borderRadius: 10, cursor: "pointer",
            background: T.gradient, border: "none", color: "white",
            fontSize: 14, fontWeight: 800, letterSpacing: "0.01em",
            boxShadow: "0 4px 14px rgba(220,38,38,0.35)",
          }}
        >
          ▶ Start QC Scan
        </button>
      </div>

      <HelpFAQ />
    </div>
  );
}

function PhaseRow({ done, active, label }) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 12, padding: "10px 16px", borderRadius: 10, background: active ? T.redTint : "rgba(255,255,255,0.02)", border: `1px solid ${active ? T.borderHot : T.border}` }}>
      {done && <span style={{ color: "#10b981", fontSize: 14 }}>✓</span>}
      {active && <div style={{ width: 14, height: 14, borderRadius: "50%", border: `2px solid ${T.red}`, borderTopColor: "transparent", animation: "spin 1s linear infinite" }} />}
      {!done && !active && <div style={{ width: 8, height: 8, borderRadius: "50%", background: "rgba(255,255,255,0.15)" }} />}
      <span style={{ fontSize: 13, color: active ? "white" : T.textMute }}>{label}</span>
    </div>
  );
}

function AnalyzingStage({ file, phase, progress, error, onCancel, deadline, capMs }) {
  const phaseLabels = {
    extracting: { title: "Preparing your video…", subtitle: "Getting your video ready for review" },
    analyzing:  { title: "Checking your video quality…", subtitle: "Reviewing captions and visible text — this can take a moment" },
    finalizing: { title: "Finalizing your QC report…",  subtitle: "Almost done — tidying up the results" },
  };
  const current = phaseLabels[phase] || phaseLabels.extracting;
  const pct = progress.total > 0 ? Math.round((progress.current / progress.total) * 100) : 0;

  return (
    <div className="fade-in" style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", minHeight: "calc(100vh - 108px)" }}>
      <div style={{ width: "100%", maxWidth: 540 }}>
        {error ? (
          <div style={{ textAlign: "center" }}>
            <div style={{ fontSize: 48, marginBottom: 16 }}>⚠️</div>
            <h2 style={{ fontSize: 24, fontWeight: 700, marginBottom: 8 }}>Analysis failed</h2>
            <p style={{ color: T.textDim, fontSize: 13, marginBottom: 24 }}>{file?.name}</p>
            <div style={{ padding: "14px 18px", borderRadius: 10, background: "rgba(239,68,68,0.07)", border: "1px solid rgba(239,68,68,0.3)", marginBottom: 24, textAlign: "left" }}>
              <p style={{ fontSize: 12, color: T.redLight, fontWeight: 700, marginBottom: 6, letterSpacing: "0.04em" }}>ERROR</p>
              <p style={{ fontSize: 13, color: "white", lineHeight: 1.5, fontFamily: "DM Mono, monospace" }}>{error}</p>
              <p style={{ fontSize: 11, color: T.textDim, lineHeight: 1.6, marginTop: 12 }}>
                Check the terminal where you ran <code style={{ background: "rgba(255,255,255,0.06)", padding: "1px 4px", borderRadius: 3 }}>npm run dev</code> for proxy errors. Most common causes: missing <code style={{ background: "rgba(255,255,255,0.06)", padding: "1px 4px", borderRadius: 3 }}>ANTHROPIC_API_KEY</code> (restart the dev server after setting it), unsupported video codec, no API credit.
              </p>
            </div>
            <button onClick={onCancel} style={{ padding: "10px 28px", borderRadius: 10, background: T.gradient, color: "white", fontSize: 13, fontWeight: 700, cursor: "pointer" }}>
              ↩ Try another file
            </button>
          </div>
        ) : (
          <div style={{ textAlign: "center" }}>
            <div style={{ fontSize: 48, marginBottom: 20, animation: "pulse 2s ease-in-out infinite" }}>🔍</div>
            <h2 style={{ fontSize: 26, fontWeight: 700, marginBottom: 6 }}>{current.title}</h2>
            <p style={{ color: T.textDim, fontSize: 13, marginBottom: 8 }}>{current.subtitle}</p>
            <p style={{ color: T.textMute, fontSize: 12, marginBottom: 24, fontFamily: "DM Mono, monospace" }}>{file?.name}</p>

            <Countdown deadline={deadline} capMs={capMs} />

            <div style={{ height: 6, background: "rgba(255,255,255,0.06)", borderRadius: 6, marginBottom: 12, overflow: "hidden" }}>
              <div style={{
                height: "100%",
                width: `${pct}%`,
                background: T.gradient,
                borderRadius: 6,
                transition: "width 0.4s ease",
                boxShadow: "0 0 12px rgba(220,38,38,0.5)",
              }} />
            </div>
            <p style={{ fontSize: 12, color: T.textDim, fontFamily: "DM Mono, monospace", marginBottom: 32 }}>
              {progress.current} / {progress.total}
              {phase === "extracting" && " frames captured"}
              {phase === "analyzing" && " (Claude is reading the frames…)"}
            </p>

            <div style={{ display: "flex", flexDirection: "column", gap: 8, textAlign: "left" }}>
              <PhaseRow done={phase !== "extracting" || progress.current === progress.total} active={phase === "extracting"} label="Extract frames from video" />
              <PhaseRow done={phase === "finalizing"} active={phase === "analyzing"} label="Send frames to Claude vision API" />
              <PhaseRow done={false} active={phase === "finalizing"} label="Compile QC report" />
            </div>

            <button onClick={onCancel} style={{ marginTop: 32, padding: "8px 20px", borderRadius: 8, background: "rgba(255,255,255,0.04)", color: T.textMute, fontSize: 12, fontWeight: 500, cursor: "pointer", border: `1px solid ${T.border}` }}>
              Cancel
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function StatCard({ ring, score, value, label, color }) {
  return (
    <div style={{ background: T.bgPanel, border: `1px solid ${T.border}`, borderRadius: 14, padding: "14px 18px", display: "flex", flexDirection: "column", alignItems: ring ? "center" : "flex-start", gap: 6 }}>
      {ring ? (
        <>
          <ScoreRing score={score} size={58} />
          <p style={{ fontSize: 11, color: T.textDim }}>{label}</p>
        </>
      ) : (
        <>
          <p style={{ fontSize: 11, color: T.textDim, fontWeight: 500 }}>{label}</p>
          <p style={{ fontSize: 28, fontWeight: 800, color, fontFamily: "DM Mono, monospace", lineHeight: 1 }}>{value}</p>
        </>
      )}
    </div>
  );
}

function FilterChip({ label, count, active, onClick, color }) {
  const c = color || T.redLight;
  return (
    <button
      onClick={onClick}
      style={{
        padding: "4px 10px",
        borderRadius: 20,
        background: active ? T.redTint : "rgba(255,255,255,0.03)",
        border: `1px solid ${active ? T.borderHot : T.border}`,
        color: active ? c : T.textMute,
        fontSize: 11,
        fontWeight: 600,
        cursor: "pointer",
        display: "flex",
        alignItems: "center",
        gap: 6,
        transition: "all 0.15s",
      }}
    >
      {label}
      <span style={{ fontSize: 10, color: active ? c : T.textDim, fontFamily: "DM Mono, monospace" }}>{count}</span>
    </button>
  );
}

// "Learned corrections" manager — review/remove what the AI has been taught.
function MemoryPanel({ memory, onUnlearn, onClose }) {
  const allow = memory?.allow || [], typos = memory?.typos || [];
  const chip = (children, key, onX) => (
    <span key={key} style={{ display: "inline-flex", alignItems: "center", gap: 6, padding: "5px 10px", borderRadius: 20, background: "rgba(255,255,255,0.05)", border: `1px solid ${T.border}`, fontSize: 11.5, color: "white" }}>
      {children}
      <button onClick={onX} title="Forget this" style={{ cursor: "pointer", color: T.textDim, fontSize: 13, lineHeight: 1, padding: 0 }}>×</button>
    </span>
  );
  return (
    <div style={{ marginBottom: 20, padding: 18, borderRadius: 14, background: T.bgPanel, border: `1px solid ${T.border}` }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 12 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <span style={{ fontSize: 15 }}>🧠</span>
          <span style={{ fontSize: 14, fontWeight: 800 }}>Learned corrections</span>
          <span style={{ fontSize: 11, color: T.textDim }}>· applies to all your future scans</span>
        </div>
        <button onClick={onClose} style={{ cursor: "pointer", color: T.textDim, fontSize: 12, fontWeight: 700, padding: "4px 10px", borderRadius: 8, border: `1px solid ${T.border}`, background: "rgba(255,255,255,0.04)" }}>Close</button>
      </div>

      <div style={{ fontSize: 11, color: T.textMute, fontWeight: 700, letterSpacing: "0.05em", textTransform: "uppercase", marginBottom: 8 }}>
        ✓ Always correct · never flag ({allow.length})
      </div>
      {allow.length === 0 ? (
        <p style={{ fontSize: 11.5, color: T.textDim, marginBottom: 14 }}>Nothing yet. On a wrong finding, click <strong>“✗ Not an error — learn”</strong> to teach the AI a word is correct.</p>
      ) : (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 14 }}>
          {allow.map((a, i) => chip(<span>“{a.term}”</span>, `a${i}`, () => onUnlearn("allow", i)))}
        </div>
      )}

      <div style={{ fontSize: 11, color: T.textMute, fontWeight: 700, letterSpacing: "0.05em", textTransform: "uppercase", marginBottom: 8 }}>
        🔎 Known mistakes · always catch ({typos.length})
      </div>
      {typos.length === 0 ? (
        <p style={{ fontSize: 11.5, color: T.textDim }}>Nothing yet. Use <strong>“+ Add missed issue”</strong> to record a typo the AI should always catch.</p>
      ) : (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          {typos.map((t, i) => chip(<span style={{ fontFamily: "DM Mono, monospace" }}>“{t.wrong}” → “{t.right}”</span>, `t${i}`, () => onUnlearn("typos", i)))}
        </div>
      )}
    </div>
  );
}

// Inline form to add a finding the AI missed (and remember it for next time).
function AddMissedForm({ defaultTs, onAdd, onClose }) {
  const [wrong, setWrong] = useState("");
  const [right, setRight] = useState("");
  const [note, setNote] = useState("");
  const fld = { padding: "7px 10px", borderRadius: 8, background: "rgba(255,255,255,0.06)", border: `1px solid ${T.border}`, color: "white", fontSize: 12, outline: "none", width: "100%" };
  const save = () => { if (wrong.trim() || right.trim() || note.trim()) { onAdd({ ts: defaultTs, wrong, right, note }); onClose(); } };
  return (
    <div style={{ padding: 12, borderRadius: 10, background: "rgba(239,68,68,0.05)", border: "1px solid rgba(239,68,68,0.3)", marginBottom: 8 }}>
      <p style={{ fontSize: 11, color: T.textDim, marginBottom: 8, lineHeight: 1.45 }}>
        Add an issue the AI missed at <strong style={{ color: "white" }}>{fmtTs(defaultTs ?? 0)}</strong>. If you fill both fields, the AI will watch for this typo on every future scan.
      </p>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginBottom: 8 }}>
        <input value={wrong} autoFocus onChange={(e) => setWrong(e.target.value)} placeholder="Wrong text on screen (e.g. Bedrtoom)" style={fld} />
        <input value={right} onChange={(e) => setRight(e.target.value)} placeholder="Should be (e.g. Bedroom)" style={fld} />
      </div>
      <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (optional)" style={{ ...fld, marginBottom: 8 }} />
      <div style={{ display: "flex", gap: 6 }}>
        <button onClick={save} style={{ padding: "7px 14px", borderRadius: 8, cursor: "pointer", border: "none", background: T.gradient, color: "white", fontSize: 11.5, fontWeight: 800 }}>＋ Add to report</button>
        <button onClick={onClose} style={{ padding: "7px 14px", borderRadius: 8, cursor: "pointer", border: `1px solid ${T.border}`, background: "rgba(255,255,255,0.04)", color: T.textDim, fontSize: 11.5, fontWeight: 700 }}>Cancel</button>
      </div>
    </div>
  );
}

// Pre-upload music copyright risk — shown in the QC report (ACRCloud pre-check).
// Collapsible wrapper so Audio + Copyright checks don't push the Issue Timeline
// down. Default collapsed → just a one-row bar with status pills; expands to the
// full Audio Levels + Copyright/Music Risk cards.
function AudioCopyrightSection({ audio, music, admin }) {
  const [open, setOpen] = useState(false);
  if (!audio && !music) return null;

  const aStatus = audio ? deriveAudioFindings(audio, LOUDNESS_PRESETS.youtube).status : null;
  const audioPill = audio
    ? { label: ({ good: "Good", issues: "Check", review: "Review" })[aStatus] || "—", color: (AUDIO_STATUS[aStatus] || AUDIO_STATUS.review).color }
    : null;
  const musicPill = !music ? null
    : music.configured === false ? { label: "Off", color: T.textDim }
    : { label: ({ clear: "No match", unknown_license: "Detected", possible: "Possible", high: "High risk", unverified: "—" })[music.status] || "—", color: (MUSIC_STATUS[music.status] || MUSIC_STATUS.unverified).color };

  const pill = (icon, label, color) => (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 11, fontWeight: 700, padding: "3px 9px", borderRadius: 20, color, background: `${color}1a`, border: `1px solid ${color}55` }}>
      <span style={{ fontSize: 11 }}>{icon}</span>{label}
    </span>
  );

  return (
    <div style={{ background: T.bgPanel, border: `1px solid ${T.border}`, borderRadius: 16 }}>
      <button onClick={() => setOpen((v) => !v)} style={{ width: "100%", display: "flex", alignItems: "center", gap: 10, padding: "13px 16px", cursor: "pointer", background: "none", textAlign: "left" }}>
        <span style={{ fontSize: 13, fontWeight: 700 }}>Audio &amp; Copyright</span>
        <span style={{ display: "inline-flex", gap: 6, flexWrap: "wrap", marginLeft: 6 }}>
          {audioPill && pill("🔊", `Audio: ${audioPill.label}`, audioPill.color)}
          {musicPill && pill("🎵", `Music: ${musicPill.label}`, musicPill.color)}
        </span>
        <span style={{ marginLeft: "auto", color: T.textDim, fontSize: 12, fontWeight: 700, display: "inline-flex", alignItems: "center", gap: 6 }}>
          {open ? "Hide" : "Details"}
          <span style={{ transform: open ? "rotate(90deg)" : "none", transition: "transform 0.15s", display: "inline-block" }}>▸</span>
        </span>
      </button>
      {open && (
        <div style={{ borderTop: `1px solid ${T.border}`, padding: 12, display: "flex", flexDirection: "column", gap: 12 }}>
          <AudioLevelsPanel audio={audio} admin={admin} />
          <MusicRiskPanel music={music} />
        </div>
      )}
    </div>
  );
}

// Audio level QC — loudness / peak / voice-vs-music balance, in plain language.
function AudioLevelsPanel({ audio, admin }) {
  const [preset, setPreset] = useState("youtube");
  const [showTech, setShowTech] = useState(false);
  if (!audio) return null;
  const target = LOUDNESS_PRESETS[preset];
  const { status, findings } = deriveAudioFindings(audio, target);
  const st = AUDIO_STATUS[status] || AUDIO_STATUS.review;
  const fmtRange = (f) => f.at != null ? fmtTs(f.at) : (f.from != null ? `${fmtTs(f.from)}–${fmtTs(f.to)}` : "");
  // Loudness bar: 1s windows, green under target, amber when loud.
  const maxBars = 80;
  const wins = audio.windows && audio.windows.length > maxBars
    ? audio.windows.filter((_, i) => i % Math.ceil(audio.windows.length / maxBars) === 0)
    : (audio.windows || []);
  return (
    <div style={{ background: T.bgPanel, border: `1px solid ${T.border}`, borderLeft: `3px solid ${st.color}`, borderRadius: 14, padding: 16 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8, flexWrap: "wrap" }}>
        <span style={{ fontSize: 14 }}>🔊</span>
        <span style={{ fontSize: 13, fontWeight: 800 }}>Audio Levels</span>
        <span style={{ marginLeft: "auto", fontSize: 10, fontWeight: 800, letterSpacing: "0.04em", textTransform: "uppercase", padding: "3px 10px", borderRadius: 20, color: st.color, background: `${st.color}1a`, border: `1px solid ${st.color}55` }}>
          {st.label}
        </span>
      </div>

      {/* Loudness mini-timeline */}
      {wins.length > 0 && (
        <div style={{ display: "flex", alignItems: "flex-end", gap: 1.5, height: 36, margin: "6px 0 10px", padding: "0 1px" }}>
          {wins.map((w, i) => {
            const h = Math.max(2, Math.min(36, ((w.lufs + 50) / 50) * 36));
            const loud = w.lufs > target.lufs + 1.5;
            return <div key={i} title={`${fmtTs(w.t)} · ${w.lufs.toFixed(0)} LUFS`} style={{ flex: 1, height: h, borderRadius: 1, background: loud ? "#f59e0b" : (w.speech ? "#34d399" : "rgba(255,255,255,0.22)") }} />;
          })}
        </div>
      )}

      {findings.length === 0 ? (
        <p style={{ fontSize: 12, color: T.textMute, lineHeight: 1.5, margin: 0 }}>
          {status === "good" ? "Levels look balanced for upload — voice sits above the music and nothing peaks too hard." : "Couldn't confidently assess the balance — give it a quick manual listen."}
        </p>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {findings.map((f, i) => (
            <div key={i} style={{ padding: "8px 10px", borderRadius: 9, background: "rgba(255,255,255,0.03)", border: `1px solid ${T.border}` }}>
              <div style={{ fontSize: 12.5, fontWeight: 700, color: f.level === "warn" ? "#fcd34d" : T.textMute }}>
                {f.title}{fmtRange(f) ? <span style={{ color: T.textDim, fontWeight: 500 }}> · {fmtRange(f)}</span> : null}
              </div>
              <div style={{ fontSize: 11.5, color: "rgba(255,255,255,0.82)", lineHeight: 1.5, marginTop: 2 }}>{f.msg}</div>
              <div style={{ fontSize: 11.5, color: T.redLight, lineHeight: 1.5, marginTop: 1 }}>{f.suggestion}</div>
            </div>
          ))}
        </div>
      )}

      <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 10, paddingTop: 8, borderTop: `1px solid ${T.border}`, flexWrap: "wrap" }}>
        <span style={{ fontSize: 10.5, color: T.textDim }}>Target:</span>
        {Object.entries(LOUDNESS_PRESETS).map(([k, v]) => (
          <button key={k} onClick={() => setPreset(k)} style={{ fontSize: 10.5, fontWeight: 700, padding: "3px 9px", borderRadius: 7, cursor: "pointer", color: preset === k ? "white" : T.textMute, background: preset === k ? T.redTint : "rgba(255,255,255,0.04)", border: `1px solid ${preset === k ? T.borderHot : T.border}` }}>{v.label}</button>
        ))}
        {admin && (
          <button onClick={() => setShowTech((v) => !v)} style={{ marginLeft: "auto", fontSize: 10.5, color: T.textDim, cursor: "pointer", background: "none", fontWeight: 600 }}>
            {showTech ? "▾" : "▸"} technical
          </button>
        )}
      </div>
      {admin && showTech && (
        <p style={{ fontSize: 10.5, color: T.textDim, fontFamily: "DM Mono, monospace", lineHeight: 1.6, marginTop: 6 }}>
          Integrated: {isFinite(audio.integratedLufs) ? audio.integratedLufs.toFixed(1) : "—"} LUFS · True peak: {isFinite(audio.truePeakDb) ? audio.truePeakDb.toFixed(1) : "—"} dBTP · Voice med: {audio.speechMedian != null ? audio.speechMedian.toFixed(1) : "—"} · Music med: {audio.musicMedian != null ? audio.musicMedian.toFixed(1) : "—"} LUFS · target {target.lufs} LUFS / {target.peak} dBTP
        </p>
      )}
      <p style={{ fontSize: 10, color: T.textDim, lineHeight: 1.5, marginTop: 8 }}>
        Approximate loudness analysis to guide your mix — give the final cut a listen before publishing.
      </p>
    </div>
  );
}

function MusicRiskPanel({ music }) {
  if (!music) return null;
  if (music.configured === false) {
    return (
      <div style={{ background: T.bgPanel, border: `1px solid ${T.border}`, borderRadius: 14, padding: "12px 16px", display: "flex", alignItems: "center", gap: 8 }}>
        <span style={{ fontSize: 14 }}>🎵</span>
        <span style={{ fontSize: 12.5, color: T.textDim }}>Music copyright check not enabled</span>
        <InfoDot text="Add ACRCloud keys (ACRCLOUD_HOST / ACCESS_KEY / ACCESS_SECRET) in Vercel to turn on the pre-upload music copyright risk check." />
      </div>
    );
  }
  const st = MUSIC_STATUS[music.status] || MUSIC_STATUS.unverified;
  const flagged = music.status === "high" || music.status === "possible" || music.status === "unknown_license";
  return (
    <div style={{ background: T.bgPanel, border: `1px solid ${T.border}`, borderLeft: `3px solid ${st.color}`, borderRadius: 14, padding: 16 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6, flexWrap: "wrap" }}>
        <span style={{ fontSize: 14 }}>🎵</span>
        <span style={{ fontSize: 13, fontWeight: 800 }}>Copyright / Music Risk</span>
        <span style={{ marginLeft: "auto", fontSize: 10, fontWeight: 800, letterSpacing: "0.04em", textTransform: "uppercase", padding: "3px 10px", borderRadius: 20, color: st.color, background: `${st.color}1a`, border: `1px solid ${st.color}55` }}>
          {st.label}
        </span>
      </div>
      {music.matches && music.matches.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6, margin: "8px 0" }}>
          {music.matches.map((m, i) => (
            <div key={i} style={{ fontSize: 12, lineHeight: 1.5, padding: "8px 10px", borderRadius: 9, background: "rgba(255,255,255,0.03)", border: `1px solid ${T.border}` }}>
              <div><span style={{ color: T.textDim }}>♪ Music detected: </span><strong style={{ color: "white" }}>{m.title}</strong> — {m.artists}</div>
              <div style={{ color: T.textDim, fontSize: 11, marginTop: 2 }}>
                {m.album ? `${m.album} · ` : ""}{m.label ? `${m.label} · ` : ""}{m.window}{m.score != null ? ` · confidence ${m.score}%` : ""}
              </div>
            </div>
          ))}
        </div>
      )}
      {flagged && (
        <p style={{ fontSize: 11.5, color: T.redLight, lineHeight: 1.5, margin: "4px 0 0" }}>
          Suggestion: replace the music or confirm a commercial/YouTube license before uploading.
        </p>
      )}
      {music.status === "clear" && (
        <p style={{ fontSize: 11.5, color: T.textMute, lineHeight: 1.5, margin: "2px 0 0" }}>
          No commercial track was matched in the sampled audio.
        </p>
      )}
      <p style={{ fontSize: 10, color: T.textDim, lineHeight: 1.5, marginTop: 10, paddingTop: 8, borderTop: `1px solid ${T.border}` }}>
        {MUSIC_DISCLAIMER}
      </p>
    </div>
  );
}

function ResultsStage(props) {
  const {
    file, videoUrl, videoRef, seekFromExternal, videoDuration, setVideoDuration,
    issues, filteredIssues, activeFilter, setActiveFilter,
    activeTab, setActiveTab,
    currentTs, setCurrentTs, selectedIssue, seekToIssue, navigateIssue,
    mistakeCount, reviewCount, styleCount, doneCount,
    overallScore, onNewUpload, onExport, onRecheck, doneIds, toggleDone, briefWasUsed,
    memory, onLearnCorrect, onAddMissed, onUnlearn, onFeedback, musicRisk, audioLevels, admin,
  } = props;
  const [showMemory, setShowMemory] = useState(false);
  const [adding, setAdding] = useState(false);
  const learnedCount = (memory?.allow?.length || 0) + (memory?.typos?.length || 0);

  const timedIssues = issues.filter(i => i.ts != null);
  const checkCounts = useMemo(() => {
    const c = {};
    for (const i of issues) c[i.checkId] = (c[i.checkId] || 0) + 1;
    return c;
  }, [issues]);

  return (
    <div className="fade-in">
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 16, flexWrap: "wrap", gap: 12 }}>
        <div>
          <h2 style={{ fontSize: 24, fontWeight: 800, letterSpacing: "-0.01em" }}>QC Report</h2>
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 4, flexWrap: "wrap" }}>
            <p style={{ color: T.textDim, fontSize: 13 }}>
              {file?.name} · {issues.length} issues · {fmtTs(Math.round(videoDuration))}
            </p>
            {briefWasUsed && (
              <span style={{ fontSize: 10, padding: "2px 8px", borderRadius: 4, background: T.redTint, color: T.redLight, fontWeight: 700, letterSpacing: "0.04em", border: `1px solid ${T.borderHot}` }}>
                BRIEF APPLIED ✓
              </span>
            )}
          </div>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <button onClick={onNewUpload} style={{ padding: "9px 18px", borderRadius: 9, background: "rgba(255,255,255,0.05)", color: T.textMute, fontSize: 12, fontWeight: 600, cursor: "pointer", border: `1px solid ${T.border}` }}>
            ← Dashboard
          </button>
          {onRecheck && file && (
            <button onClick={onRecheck} title="Re-run QC on this same video — no re-upload needed" style={{ padding: "9px 16px", borderRadius: 9, background: "rgba(255,255,255,0.05)", color: T.textMute, fontSize: 12, fontWeight: 700, cursor: "pointer", border: `1px solid ${T.border}` }}>
              ↻ Re-check
            </button>
          )}
          {onUnlearn && (
            <button onClick={() => setShowMemory((v) => !v)} title="Review what the AI has learned" style={{ padding: "9px 16px", borderRadius: 9, background: showMemory ? T.redTint : "rgba(255,255,255,0.05)", color: showMemory ? T.redLight : T.textMute, fontSize: 12, fontWeight: 700, cursor: "pointer", border: `1px solid ${showMemory ? T.borderHot : T.border}` }}>
              🧠 Learned {learnedCount > 0 ? `(${learnedCount})` : ""}
            </button>
          )}
          <button onClick={onExport} style={{ padding: "9px 18px", borderRadius: 9, background: T.gradient, color: "white", fontSize: 12, fontWeight: 700, cursor: "pointer", boxShadow: "0 2px 8px rgba(220,38,38,0.3)" }}>
            ⬇ Export PDF
          </button>
        </div>
      </div>

      {showMemory && onUnlearn && (
        <MemoryPanel memory={memory} onUnlearn={onUnlearn} onClose={() => setShowMemory(false)} />
      )}

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(140px,1fr))", gap: 12, marginBottom: 24 }}>
        <StatCard ring score={overallScore} label="Overall Score" />
        <StatCard value={mistakeCount} label="Actual Mistakes" color={T.redBright} />
        <StatCard value={reviewCount} label="Needs Review" color="#f59e0b" />
        <StatCard value={styleCount} label="Optional Style" color="#94a3b8" />
        <StatCard value={doneCount} label="Done" color="#10b981" />
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1.6fr) minmax(340px, 1fr)", gap: 20, alignItems: "start" }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <div style={{ background: T.bgPanel, border: `1px solid ${T.border}`, borderRadius: 16, overflow: "hidden" }}>
            <div style={{ position: "relative", background: "#000", aspectRatio: "16/9" }}>
              {videoUrl ? (
                <video
                  ref={videoRef}
                  src={videoUrl}
                  onLoadedMetadata={e => { const d = e.currentTarget.duration; if (isFinite(d) && d > 0) setVideoDuration(d); }}
                  onTimeUpdate={e => {
                    if (seekFromExternal.current) { seekFromExternal.current = false; return; }
                    setCurrentTs(e.currentTarget.currentTime);
                  }}
                  style={{ width: "100%", height: "100%", objectFit: "contain", display: "block", background: "#000" }}
                  controls
                />
              ) : (
                <div style={{ display: "flex", alignItems: "center", justifyContent: "center", height: "100%", color: T.textDim, fontSize: 14 }}>
                  No video loaded
                </div>
              )}
              <div style={{ position: "absolute", bottom: 12, right: 12, background: "rgba(0,0,0,0.75)", borderRadius: 6, padding: "4px 10px", fontSize: 12, fontFamily: "DM Mono, monospace", color: "white", pointerEvents: "none", backdropFilter: "blur(6px)" }}>
                {fmtTs(currentTs ?? 0)} / {fmtTs(videoDuration)}
              </div>
            </div>
          </div>

          <AudioCopyrightSection audio={audioLevels} music={musicRisk} admin={admin} />

          <div style={{ background: T.bgPanel, border: `1px solid ${T.border}`, borderRadius: 16, padding: 18 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span style={{ fontSize: 14 }}>⏱</span>
                <span style={{ fontSize: 13, fontWeight: 700, letterSpacing: "0.02em" }}>Issue Timeline</span>
                <span style={{ fontSize: 11, color: T.textDim }}>· {timedIssues.length} timed issues</span>
              </div>
              {currentTs != null && (
                <span style={{ fontSize: 11, fontFamily: "DM Mono, monospace", color: T.redLight, background: T.redTint, padding: "3px 10px", borderRadius: 20, fontWeight: 700 }}>
                  ▶ {fmtTs(currentTs)}
                </span>
              )}
            </div>
            <Timeline
              issues={issues}
              currentTs={currentTs}
              duration={videoDuration}
              doneIds={doneIds}
              onSeek={(ts) => {
                setCurrentTs(ts);
                if (timedIssues.length === 0) return;
                const closest = timedIssues.reduce((p, c) => Math.abs(c.ts - ts) < Math.abs(p.ts - ts) ? c : p, timedIssues[0]);
                const snapWindow = Math.max(2, videoDuration * 0.03);
                if (closest && Math.abs(closest.ts - ts) < snapWindow) seekToIssue(closest);
              }}
            />
            <div style={{ display: "flex", gap: 16, marginTop: 24, flexWrap: "wrap" }}>
              {Object.entries(SEV).map(([key, s]) => (
                <div key={key} style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <div style={{ width: 8, height: 8, borderRadius: "50%", background: s.dot }} />
                  <span style={{ fontSize: 11, color: T.textDim, textTransform: "capitalize" }}>{key}</span>
                </div>
              ))}
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <div style={{ width: 8, height: 8, borderRadius: "50%", background: "transparent", border: `2px solid ${T.purpleBright}` }} />
                <span style={{ fontSize: 11, color: T.textDim }}>creative idea</span>
              </div>
            </div>
          </div>

          {selectedIssue && (
            <div style={{ background: T.bgPanel, border: `1px solid ${SEV[selectedIssue.severity].dot}50`, borderRadius: 16, padding: 18 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 12, flexWrap: "wrap" }}>
                <span style={{ fontSize: 10, padding: "3px 9px", borderRadius: 4, background: SEV[selectedIssue.severity].badge, color: SEV[selectedIssue.severity].badgeText, fontWeight: 800, letterSpacing: "0.06em" }}>
                  {SEV[selectedIssue.severity].label}
                </span>
                {selectedIssue.ts != null && (
                  <span style={{ fontSize: 12, fontFamily: "DM Mono, monospace", color: T.redLight, fontWeight: 600 }}>
                    ▶ {fmtTs(selectedIssue.ts)}
                  </span>
                )}
                <span style={{ fontSize: 12, color: T.textDim }}>
                  {CHECKS.find(c => c.id === selectedIssue.checkId)?.icon} {CHECKS.find(c => c.id === selectedIssue.checkId)?.label}
                </span>
                <div style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
                  <button onClick={() => navigateIssue("prev")} style={{ padding: "5px 12px", borderRadius: 7, background: "rgba(255,255,255,0.05)", color: T.textMute, fontSize: 11, cursor: "pointer", border: `1px solid ${T.border}` }}>← Prev</button>
                  <button onClick={() => navigateIssue("next")} style={{ padding: "5px 12px", borderRadius: 7, background: "rgba(255,255,255,0.05)", color: T.textMute, fontSize: 11, cursor: "pointer", border: `1px solid ${T.border}` }}>Next →</button>
                </div>
              </div>
              <p style={{ fontSize: 16, fontWeight: 600, color: "white", lineHeight: 1.4, marginBottom: 12 }}>{selectedIssue.msg}</p>
              {selectedIssue.fix && (
                <div style={{ background: T.redTint, border: `1px solid ${T.borderHot}`, borderRadius: 10, padding: 14 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
                    <div style={{ width: 20, height: 20, borderRadius: 5, background: T.gradient, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 11 }}>✦</div>
                    <span style={{ fontSize: 11, fontWeight: 800, color: T.redLight, letterSpacing: "0.06em" }}>HOW TO FIX</span>
                  </div>
                  <p style={{ fontSize: 13, color: "rgba(255,255,255,0.8)", lineHeight: 1.6 }}>{selectedIssue.fix}</p>
                </div>
              )}
            </div>
          )}
        </div>

        <div style={{ background: T.bgPanel, border: `1px solid ${T.border}`, borderRadius: 16, overflow: "hidden", position: "sticky", top: 80, maxHeight: "calc(100vh - 100px)", display: "flex", flexDirection: "column" }}>
          {/* ── Two-tab header: QC Baseline / Creative & Retention ────────── */}
          <div style={{ display: "flex", borderBottom: `1px solid ${T.border}` }}>
            {Object.entries(CATEGORIES).map(([catId, cat]) => {
              const count = issues.filter(i => i.category === catId).length;
              const isActive = activeTab === catId;
              return (
                <button
                  key={catId}
                  onClick={() => { setActiveTab(catId); setActiveFilter(catId === "qc_technical" ? "mistake" : "all"); }}
                  style={{
                    flex: 1,
                    padding: "14px 16px",
                    background: isActive ? cat.accentTint : "transparent",
                    borderBottom: isActive ? `2px solid ${cat.accent}` : "2px solid transparent",
                    color: isActive ? cat.accent : T.textMute,
                    cursor: "pointer",
                    transition: "all 0.15s",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 8,
                    fontSize: 13,
                    fontWeight: 700,
                  }}
                >
                  <span style={{ fontSize: 15 }}>{cat.icon}</span>
                  <span>{cat.label}</span>
                  <span style={{
                    fontSize: 10,
                    padding: "2px 7px",
                    borderRadius: 20,
                    background: isActive ? cat.accent + "33" : "rgba(255,255,255,0.06)",
                    color: isActive ? cat.accent : T.textDim,
                    fontFamily: "DM Mono, monospace",
                    fontWeight: 800,
                  }}>{count}</span>
                </button>
              );
            })}
          </div>

          {/* Tab-specific subhead + secondary filters */}
          <div style={{ padding: "12px 18px 12px", borderBottom: `1px solid ${T.border}` }}>
            <p style={{ fontSize: 11, color: T.textDim, lineHeight: 1.5, marginBottom: 10 }}>
              {CATEGORIES[activeTab].desc}
            </p>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {(() => {
                // Tier counts within the active tab (pending = not done).
                const inTab = issues.filter(i => i.category === activeTab);
                const pend = inTab.filter(i => !doneIds.has(i.id));
                const mis = pend.filter(i => issueTier(i) === "mistake").length;
                const rev = pend.filter(i => issueTier(i) === "review").length;
                const sty = pend.filter(i => issueTier(i) === "style").length;
                const dn = inTab.filter(i => doneIds.has(i.id)).length;
                return (
                  <>
                    <FilterChip label="Actual Mistakes" count={mis} active={activeFilter === "mistake"} onClick={() => setActiveFilter("mistake")} color={T.redBright} />
                    <FilterChip label="Needs Review" count={rev} active={activeFilter === "review"} onClick={() => setActiveFilter("review")} color="#f59e0b" />
                    <FilterChip label="Optional Style" count={sty} active={activeFilter === "style"} onClick={() => setActiveFilter("style")} color="#94a3b8" />
                    <FilterChip label="Done" count={dn} active={activeFilter === "done"} onClick={() => setActiveFilter("done")} color="#10b981" />
                    <FilterChip label="All pending" count={pend.length} active={activeFilter === "all"} onClick={() => setActiveFilter("all")} color={CATEGORIES[activeTab].accent} />
                  </>
                );
              })()}
            </div>
          </div>

          {/* Findings list — filtered by tab + secondary filter */}
          <div style={{ flex: 1, overflowY: "auto", padding: 14, display: "flex", flexDirection: "column", gap: 8 }}>
            {onAddMissed && activeTab === "qc_technical" && (
              adding ? (
                <AddMissedForm defaultTs={currentTs} onAdd={onAddMissed} onClose={() => setAdding(false)} />
              ) : (
                <button
                  onClick={() => setAdding(true)}
                  title="The AI missed something? Add it here — and it'll watch for it next time"
                  style={{ alignSelf: "flex-start", padding: "7px 12px", borderRadius: 8, cursor: "pointer", border: `1px dashed ${T.border}`, background: "rgba(255,255,255,0.03)", color: T.textMute, fontSize: 11.5, fontWeight: 700 }}
                >
                  ＋ Add missed issue
                </button>
              )
            )}
            {filteredIssues.length === 0 ? (
              <div style={{ padding: "32px 16px", textAlign: "center", color: T.textDim }}>
                <div style={{ fontSize: 32, marginBottom: 8 }}>
                  {activeTab === "qc_technical" ? "🎉" : "💭"}
                </div>
                <p style={{ fontSize: 13 }}>
                  {activeTab === "qc_technical"
                    ? "No technical issues in this filter"
                    : "No creative suggestions yet — try a different brief or the Retention preset"}
                </p>
              </div>
            ) : (
              filteredIssues.map(issue => (
                <IssueCard
                  key={issue.id}
                  issue={issue}
                  isSelected={selectedIssue?.id === issue.id}
                  onClick={seekToIssue}
                  isDone={doneIds.has(issue.id)}
                  onToggleDone={toggleDone}
                  onLearnCorrect={onLearnCorrect}
                  onFeedback={onFeedback}
                />
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

// ═════════════════════════════════════════════════════════════════════════════
// 4b. WORKSPACE UI — QC dashboard
// ═════════════════════════════════════════════════════════════════════════════

function StatusPill({ errors, incomplete }) {
  const label = incomplete ? "Incomplete" : errors > 0 ? "Needs fixes" : "Clean";
  const color = incomplete ? "#f59e0b" : errors > 0 ? T.redBright : "#10b981";
  return <span style={{ fontSize: 10, fontWeight: 800, letterSpacing: "0.04em", padding: "3px 9px", borderRadius: 20, color, background: `${color}1a`, border: `1px solid ${color}55` }}>{label.toUpperCase()}</span>;
}

function ScanCard({ rec, onOpen }) {
  return (
    <div
      onClick={() => onOpen(rec.id)}
      onMouseEnter={(e) => { e.currentTarget.style.borderColor = T.borderHot; }}
      onMouseLeave={(e) => { e.currentTarget.style.borderColor = T.border; }}
      style={{ cursor: "pointer", background: T.bgPanel, border: `1px solid ${T.border}`, borderRadius: 14, padding: 16, display: "flex", flexDirection: "column", gap: 10, transition: "all 0.15s" }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
        <ScoreRing score={rec.score} size={46} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <p style={{ fontSize: 13, fontWeight: 700, color: "white", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>🎬 {rec.fileName}</p>
          <p style={{ fontSize: 11, color: T.textDim, marginTop: 2, fontFamily: "DM Mono, monospace" }}>{fmtDate(rec.createdAt)} · {fmtClock(rec.createdAt)}</p>
        </div>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <span style={{ fontSize: 11, color: T.redLight, fontWeight: 700 }}>{rec.errors} err</span>
        <span style={{ fontSize: 11, color: "#fcd34d", fontWeight: 700 }}>{rec.warnings} warn</span>
        <StatusPill errors={rec.errors} />
        {typeof rec.costUsd === "number" && <span style={{ marginLeft: "auto", fontSize: 10, color: T.textDim, fontFamily: "DM Mono, monospace" }}>${rec.costUsd.toFixed(3)}</span>}
      </div>
    </div>
  );
}

function DashboardStage({ user, scans, loading, onNewScan, onOpen, onDelete }) {
  const recent = scans.slice(0, 6);
  return (
    <div className="fade-in" style={{ paddingTop: 8, paddingBottom: 48 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 16, marginBottom: 28 }}>
        <div>
          <h1 style={{ fontSize: 28, fontWeight: 800, letterSpacing: "-0.02em" }}>QC Check</h1>
          <p style={{ color: T.textDim, fontSize: 14, marginTop: 4 }}>Upload a video and AI checks spelling, safe zones, audio and music risk · reports stay in this browser for 7 days</p>
        </div>
        <button onClick={onNewScan} style={{ padding: "13px 24px", borderRadius: 12, border: "none", cursor: "pointer", background: T.gradient, color: "white", fontSize: 14, fontWeight: 800, boxShadow: "0 4px 14px rgba(220,38,38,0.35)" }}>＋ New QC Scan</button>
      </div>

      {loading ? (
        <p style={{ color: T.textDim }}>Loading your workspace…</p>
      ) : scans.length === 0 ? (
        <div style={{ textAlign: "center", padding: "64px 20px", border: `1px dashed ${T.border}`, borderRadius: 16, background: "rgba(255,255,255,0.015)" }}>
          <div style={{ fontSize: 42, marginBottom: 12 }}>🎬</div>
          <p style={{ fontSize: 16, fontWeight: 700 }}>No scans yet</p>
          <p style={{ color: T.textDim, fontSize: 13, marginTop: 6 }}>Upload your first video to start your QC history.</p>
          <button onClick={onNewScan} style={{ marginTop: 18, padding: "11px 22px", borderRadius: 10, border: "none", cursor: "pointer", background: T.gradient, color: "white", fontWeight: 700, fontSize: 13 }}>Start a scan</button>
        </div>
      ) : (
        <>
          <div style={{ marginBottom: 32 }}>
            <h2 style={{ fontSize: 14, fontWeight: 800, letterSpacing: "0.04em", textTransform: "uppercase", color: T.textMute, marginBottom: 14 }}>Recent Activity</h2>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(280px, 1fr))", gap: 14 }}>
              {recent.map((r) => <ScanCard key={r.id} rec={r} onOpen={onOpen} />)}
            </div>
          </div>

          <div>
            <h2 style={{ fontSize: 14, fontWeight: 800, letterSpacing: "0.04em", textTransform: "uppercase", color: T.textMute, marginBottom: 14 }}>History</h2>
            <div style={{ background: T.bgPanel, border: `1px solid ${T.border}`, borderRadius: 14, overflow: "hidden" }}>
              <div style={{ overflowX: "auto" }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13, minWidth: 720 }}>
                  <thead>
                    <tr style={{ color: T.textDim, fontSize: 11, textTransform: "uppercase", letterSpacing: "0.04em" }}>
                      {["Video", "Date", "Time", "Score", "Errors", "Warnings", "Status", ""].map((h, i) => (
                        <th key={i} style={{ textAlign: i === 0 ? "left" : "center", padding: "12px 14px", borderBottom: `1px solid ${T.border}`, fontWeight: 700, whiteSpace: "nowrap" }}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {scans.map((r) => (
                      <tr key={r.id} style={{ borderBottom: `1px solid ${T.border}` }}>
                        <td style={{ padding: "12px 14px", maxWidth: 260, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontWeight: 600 }}>🎬 {r.fileName}</td>
                        <td style={{ padding: "12px 14px", textAlign: "center", color: T.textMute, fontFamily: "DM Mono, monospace", whiteSpace: "nowrap" }}>{fmtDate(r.createdAt)}</td>
                        <td style={{ padding: "12px 14px", textAlign: "center", color: T.textMute, fontFamily: "DM Mono, monospace", whiteSpace: "nowrap" }}>{fmtClock(r.createdAt)}</td>
                        <td style={{ padding: "12px 14px", textAlign: "center", fontWeight: 800, fontFamily: "DM Mono, monospace", color: r.score >= 80 ? "#10b981" : r.score >= 60 ? "#f59e0b" : T.redBright }}>{r.score}</td>
                        <td style={{ padding: "12px 14px", textAlign: "center", color: T.redLight, fontWeight: 700 }}>{r.errors}</td>
                        <td style={{ padding: "12px 14px", textAlign: "center", color: "#fcd34d", fontWeight: 700 }}>{r.warnings}</td>
                        <td style={{ padding: "12px 14px", textAlign: "center" }}><StatusPill errors={r.errors} /></td>
                        <td style={{ padding: "12px 14px", textAlign: "center", whiteSpace: "nowrap" }}>
                          <button onClick={() => onOpen(r.id)} style={{ padding: "6px 14px", borderRadius: 8, border: "none", cursor: "pointer", background: T.gradient, color: "white", fontSize: 11, fontWeight: 700 }}>Open</button>
                          <button onClick={() => onDelete(r.id)} title="Delete" style={{ marginLeft: 6, padding: "6px 10px", borderRadius: 8, cursor: "pointer", background: "rgba(255,255,255,0.05)", color: T.textDim, fontSize: 11, border: `1px solid ${T.border}` }}>✕</button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

// ── ADMIN PANEL (same-device) ─────────────────────────────────────────────────
// Gated to admin users. Reviews every scan stored in THIS browser across all
// users, and shows the QC-feedback log. Does NOT touch the normal user dashboard.
function AdminFilterChip({ label, count, active, onClick, color }) {
  return (
    <button onClick={onClick} style={{ padding: "7px 13px", borderRadius: 9, cursor: "pointer", fontSize: 12, fontWeight: 700,
      background: active ? `${color}22` : "rgba(255,255,255,0.04)", color: active ? color : T.textMute,
      border: `1px solid ${active ? color + "88" : T.border}` }}>
      {label}{count != null ? ` ${count}` : ""}
    </button>
  );
}

// Admin-editable usage caps (Phase-1 safety). 0 = no limit. Saved to localStorage.
function CapsEditor() {
  const [caps, setCaps] = useState(loadCaps);
  const [saved, setSaved] = useState(false);
  const set = (k, v) => { setCaps((c) => ({ ...c, [k]: v })); setSaved(false); };
  const save = () => {
    const clean = Object.fromEntries(Object.entries(caps).map(([k, v]) => [k, Math.max(0, Number(v) || 0)]));
    saveCaps(clean); setCaps(clean); setSaved(true);
  };
  const fields = [
    ["maxScansPerDay", "Max scans / user / day"],
    ["maxVideosPerDay", "Max videos / user / day"],
    ["maxDurationSec", "Max video length (sec)"],
    ["maxFileMb", "Max file size (MB)"],
    ["maxCostPerScan", "Max cost / scan ($)"],
  ];
  const fld = { width: "100%", padding: "8px 10px", borderRadius: 8, background: "rgba(255,255,255,0.05)", border: `1px solid ${T.border}`, color: "white", fontSize: 12.5, outline: "none", fontFamily: "DM Mono, monospace" };
  const lbl = { fontSize: 10, color: T.textDim, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.04em", display: "block", marginBottom: 5 };
  return (
    <div style={{ marginTop: 18, paddingTop: 14, borderTop: `1px solid ${T.border}` }}>
      <div style={{ fontSize: 12, fontWeight: 800, marginBottom: 4 }}>🛡 Usage caps</div>
      <p style={{ fontSize: 10.5, color: T.textDim, marginBottom: 10 }}>Safety limits for internal beta. <strong>0 = no limit.</strong> Admin (you) is exempt. Users see a clean message when a cap is hit.</p>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: 10 }}>
        {fields.map(([k, label]) => (
          <div key={k}><label style={lbl}>{label}</label><input style={fld} value={caps[k]} onChange={(e) => set(k, e.target.value)} /></div>
        ))}
      </div>
      <button onClick={save} style={{ marginTop: 12, padding: "8px 16px", borderRadius: 9, cursor: "pointer", border: "none", background: saved ? "rgba(16,185,129,0.15)" : T.gradient, color: saved ? "#34d399" : "white", fontSize: 12, fontWeight: 800 }}>
        {saved ? "✓ Saved" : "Save caps"}
      </button>
    </div>
  );
}

// Admin-only API usage / cost dashboard — aggregates the ACTUAL token-usage ledger
// (recorded per scan from real Anthropic responses). Same-device, from when
// tracking was enabled; the authoritative org total lives in the Anthropic Console.
function UsageDashboard({ ledger, onClear }) {
  const rows = ledger || [];
  const sum = (f) => rows.reduce((a, r) => a + (f(r) || 0), 0);
  const totalCost = sum((r) => r.costUsd);
  const totalDur = sum((r) => r.durationSec);
  const totalIn = sum((r) => (r.usage?.in || 0) + (r.usage?.cacheRead || 0) + (r.usage?.cacheCreate || 0));
  const totalOut = sum((r) => r.usage?.out || 0);
  const perMin = totalDur > 0 ? totalCost / (totalDur / 60) : 0;
  const group = (key) => {
    const m = new Map();
    for (const r of rows) { const k = key(r) || "—"; const g = m.get(k) || { count: 0, cost: 0, dur: 0 }; g.count++; g.cost += r.costUsd || 0; g.dur += r.durationSec || 0; m.set(k, g); }
    return [...m.entries()].sort((a, b) => b[1].cost - a[1].cost);
  };
  const byMode = group((r) => (MODES[r.modeId]?.label || r.modeId || "—"));
  const byUser = group((r) => r.user || "—");
  const byDay = group((r) => fmtDate(r.ts));
  const BUDGET = 20;
  const pctUsed = Math.min(100, (totalCost / BUDGET) * 100);
  const avgPerScan = rows.length ? totalCost / rows.length : 0;
  const scansLeft = avgPerScan > 0 ? Math.max(0, Math.floor((BUDGET - totalCost) / avgPerScan)) : null;
  const cell = { padding: "9px 12px", borderBottom: `1px solid ${T.border}`, fontSize: 12.5 };
  const card = (n, l, c) => (
    <div style={{ background: "rgba(255,255,255,0.03)", border: `1px solid ${T.border}`, borderRadius: 10, padding: "12px 14px" }}>
      <div style={{ fontSize: 19, fontWeight: 800, fontFamily: "DM Mono, monospace", color: c || "white" }}>{n}</div>
      <div style={{ fontSize: 10.5, color: T.textDim, marginTop: 2 }}>{l}</div>
    </div>
  );
  const miniTable = (title, data, fmtKey = (k) => k) => (
    <div style={{ marginTop: 14 }}>
      <div style={{ fontSize: 10.5, color: T.textDim, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.05em", marginBottom: 6 }}>{title}</div>
      <div style={{ border: `1px solid ${T.border}`, borderRadius: 10, overflow: "hidden" }}>
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <tbody>
            {data.length === 0 ? <tr><td style={{ ...cell, color: T.textDim }}>No data yet</td></tr> : data.map(([k, g], i) => (
              <tr key={i}>
                <td style={{ ...cell, fontWeight: 600 }}>{fmtKey(k)}</td>
                <td style={{ ...cell, textAlign: "right", color: T.textMute, fontFamily: "DM Mono, monospace" }}>{g.count} scan{g.count !== 1 ? "s" : ""}</td>
                <td style={{ ...cell, textAlign: "right", fontWeight: 800, fontFamily: "DM Mono, monospace", color: "#34d399" }}>${g.cost.toFixed(3)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
  return (
    <div style={{ padding: 18 }}>
      <p style={{ fontSize: 11.5, color: T.textDim, marginBottom: 14 }}>
        Actual API cost recorded per scan (real tokens from each response), on this device, since usage tracking was enabled.
        For your authoritative all-time total, see <strong style={{ color: "white" }}>console.anthropic.com → Usage</strong>.
      </p>

      {/* $20 budget bar */}
      <div style={{ background: "rgba(255,255,255,0.03)", border: `1px solid ${T.border}`, borderRadius: 12, padding: "12px 14px", marginBottom: 14 }}>
        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, marginBottom: 6 }}>
          <span style={{ color: T.textMute }}>Recorded spend</span>
          <span style={{ fontFamily: "DM Mono, monospace", fontWeight: 800 }}><span style={{ color: "#34d399" }}>${totalCost.toFixed(2)}</span> <span style={{ color: T.textDim }}>/ ${BUDGET} credit</span></span>
        </div>
        <div style={{ height: 8, borderRadius: 6, background: "rgba(255,255,255,0.06)", overflow: "hidden" }}>
          <div style={{ width: `${pctUsed}%`, height: "100%", background: pctUsed > 80 ? T.redBright : "#34d399" }} />
        </div>
        {scansLeft != null && <p style={{ fontSize: 10.5, color: T.textDim, marginTop: 6 }}>≈ {scansLeft} more scans left in ${BUDGET} at the current average of ${avgPerScan.toFixed(3)}/scan.</p>}
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(120px, 1fr))", gap: 10 }}>
        {card(rows.length, "Scans recorded")}
        {card(fmtTs(totalDur), "Total duration")}
        {card(`$${totalCost.toFixed(2)}`, "Total cost", "#34d399")}
        {card(`$${perMin.toFixed(3)}`, "Cost / minute", "#34d399")}
        {card(`${(totalIn / 1e6).toFixed(2)}M`, "Input tokens")}
        {card(`${(totalOut / 1000).toFixed(0)}K`, "Output tokens")}
      </div>

      {/* Per-user spending detail */}
      <div style={{ marginTop: 14 }}>
        <div style={{ fontSize: 10.5, color: T.textDim, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.05em", marginBottom: 6 }}>Per-user spending</div>
        <div style={{ border: `1px solid ${T.border}`, borderRadius: 10, overflow: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", minWidth: 520 }}>
            <thead><tr>{["User", "Scans", "Duration", "Total $", "$/scan", "$/min"].map((h, i) => <th key={i} style={{ ...cell, textAlign: i === 0 ? "left" : "right", color: T.textDim, fontSize: 10, textTransform: "uppercase", fontWeight: 700 }}>{h}</th>)}</tr></thead>
            <tbody>
              {byUser.length === 0 ? <tr><td style={{ ...cell, color: T.textDim }}>No data yet</td></tr> : byUser.map(([u, g], i) => (
                <tr key={i}>
                  <td style={{ ...cell, fontWeight: 600 }}>{u}</td>
                  <td style={{ ...cell, textAlign: "right", fontFamily: "DM Mono, monospace", color: T.textMute }}>{g.count}</td>
                  <td style={{ ...cell, textAlign: "right", fontFamily: "DM Mono, monospace", color: T.textMute }}>{fmtTs(g.dur)}</td>
                  <td style={{ ...cell, textAlign: "right", fontFamily: "DM Mono, monospace", fontWeight: 800, color: "#34d399" }}>${g.cost.toFixed(3)}</td>
                  <td style={{ ...cell, textAlign: "right", fontFamily: "DM Mono, monospace", color: T.textMute }}>${(g.count ? g.cost / g.count : 0).toFixed(3)}</td>
                  <td style={{ ...cell, textAlign: "right", fontFamily: "DM Mono, monospace", color: T.textMute }}>${(g.dur ? g.cost / (g.dur / 60) : 0).toFixed(3)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {miniTable("By scan mode", byMode)}
      {miniTable("By day", byDay)}

      {rows.length > 0 && (
        <button onClick={onClear} style={{ marginTop: 14, padding: "7px 13px", borderRadius: 8, cursor: "pointer", background: "rgba(255,255,255,0.04)", color: T.textDim, fontSize: 11, fontWeight: 700, border: `1px solid ${T.border}` }}>Clear usage ledger</button>
      )}

      <CapsEditor />
    </div>
  );
}

// Admin-only internal cost calculator. All fields editable; auto-estimates with
// the app's own estimateScanCost() formula. Not shown to normal users.
function CostCalc() {
  const [mins, setMins] = useState("1");
  const [modeId, setModeId] = useState("urgent");
  const [fps, setFps] = useState("");
  const [w, setW] = useState("1080");
  const [h, setH] = useState("1920");
  const [pin, setPin] = useState("");
  const [pout, setPout] = useState("");
  const num = (v, d) => (v !== "" && isFinite(Number(v)) ? Number(v) : d);
  const base = MODES[modeId];
  const mode = { ...base, coverageFps: num(fps, base.coverageFps), priceIn: num(pin, base.priceIn), priceOut: num(pout, base.priceOut) };
  const W = num(w, 1080), H = num(h, 1920);
  const est = estimateScanCost(num(mins, 1) * 60, W, H, mode);
  const perMin = num(mins, 1) > 0 ? est.cost / num(mins, 1) : est.cost;
  const scenarios = [
    { label: "1-min reel · Urgent", m: MODES.urgent, sec: 60 },
    { label: "1-min reel · Deep", m: MODES.deep, sec: 60 },
    { label: "5-min video · Urgent", m: MODES.urgent, sec: 300 },
    { label: "5-min video · Deep", m: MODES.deep, sec: 300 },
  ].map((s) => ({ ...s, est: estimateScanCost(s.sec, W, H, s.m) }));
  const fld = { width: "100%", padding: "8px 10px", borderRadius: 8, background: "rgba(255,255,255,0.05)", border: `1px solid ${T.border}`, color: "white", fontSize: 12.5, outline: "none", fontFamily: "DM Mono, monospace" };
  const lbl = { fontSize: 10.5, color: T.textDim, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.05em", display: "block", marginBottom: 5 };
  const cell = { padding: "10px 12px", borderBottom: `1px solid ${T.border}`, fontSize: 12.5 };
  return (
    <div style={{ padding: 18 }}>
      <p style={{ fontSize: 11.5, color: T.textDim, marginBottom: 16 }}>
        Internal cost estimate (admin only). All fields are editable — update model pricing as it changes. Uses the same formula as the live scan estimate.
      </p>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 12, marginBottom: 18 }}>
        <div><label style={lbl}>Video length (min)</label><input style={fld} value={mins} onChange={(e) => setMins(e.target.value)} /></div>
        <div><label style={lbl}>Scan mode</label>
          <select style={fld} value={modeId} onChange={(e) => setModeId(e.target.value)}>
            {Object.values(MODES).map((m) => <option key={m.id} value={m.id} style={{ background: "#140e11" }}>{m.label}</option>)}
          </select>
        </div>
        <div>
          <label style={{ ...lbl, display: "flex", alignItems: "center", gap: 6 }}>
            Frames sampled / sec
            <InfoDot text="How many still frames per second QC samples for analysis — NOT the video's frame rate. Urgent = 1, Deep = 2. Higher = denser coverage but more cost; total frames are capped at 600. Leave blank to use the mode default." />
          </label>
          <input style={fld} value={fps} onChange={(e) => setFps(e.target.value)} placeholder={`${base.coverageFps} (default)`} />
        </div>
        <div><label style={lbl}>Width px</label><input style={fld} value={w} onChange={(e) => setW(e.target.value)} /></div>
        <div><label style={lbl}>Height px</label><input style={fld} value={h} onChange={(e) => setH(e.target.value)} /></div>
        <div><label style={lbl}>$ / 1M input</label><input style={fld} value={pin} onChange={(e) => setPin(e.target.value)} placeholder={String(base.priceIn)} /></div>
        <div><label style={lbl}>$ / 1M output</label><input style={fld} value={pout} onChange={(e) => setPout(e.target.value)} placeholder={String(base.priceOut)} /></div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(120px, 1fr))", gap: 10, marginBottom: 20 }}>
        {[["Frames", est.frames], ["API calls", est.calls], ["Input tokens", `~${(est.inputTokens / 1000).toFixed(0)}K`], ["Est. cost", `$${est.cost.toFixed(3)}`], ["Per minute", `$${perMin.toFixed(3)}`]].map(([k, v], i) => (
          <div key={i} style={{ background: "rgba(255,255,255,0.03)", border: `1px solid ${T.border}`, borderRadius: 10, padding: "12px 14px" }}>
            <div style={{ fontSize: 20, fontWeight: 800, color: k === "Est. cost" || k === "Per minute" ? "#34d399" : "white", fontFamily: "DM Mono, monospace" }}>{v}</div>
            <div style={{ fontSize: 10.5, color: T.textDim, marginTop: 2 }}>{k}</div>
          </div>
        ))}
      </div>

      <div style={{ fontSize: 10.5, color: T.textDim, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.05em", marginBottom: 8 }}>Quick scenarios (at {W}×{H})</div>
      <div style={{ overflowX: "auto", border: `1px solid ${T.border}`, borderRadius: 10 }}>
        <table style={{ width: "100%", borderCollapse: "collapse", minWidth: 460 }}>
          <thead><tr>{["Scenario", "Frames", "Calls", "Cost"].map((x, i) => <th key={i} style={{ ...cell, textAlign: i === 0 ? "left" : "right", color: T.textDim, fontSize: 10.5, textTransform: "uppercase", fontWeight: 700 }}>{x}</th>)}</tr></thead>
          <tbody>
            {scenarios.map((s, i) => (
              <tr key={i}>
                <td style={{ ...cell, fontWeight: 600 }}>{s.label}</td>
                <td style={{ ...cell, textAlign: "right", fontFamily: "DM Mono, monospace", color: T.textMute }}>{s.est.frames}</td>
                <td style={{ ...cell, textAlign: "right", fontFamily: "DM Mono, monospace", color: T.textMute }}>{s.est.calls}</td>
                <td style={{ ...cell, textAlign: "right", fontFamily: "DM Mono, monospace", fontWeight: 800, color: "#34d399" }}>${s.est.cost.toFixed(3)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function AdminStage({ user, allScans, feedback, loading, onOpen, onBack, onRefresh, onClearFeedback, usage, onClearUsage, onSoftDelete, onRestore, onHardDelete }) {
  const [showDeleted, setShowDeleted] = useState(false);
  const [tab, setTab] = useState("overview");   // overview | videos | feedback
  const scans = allScans || [];
  const fb = feedback || [];

  const users = useMemo(() => {
    const mem = loadAllMemory();
    const map = new Map();
    for (const r of scans) {
      const key = normalizeUser(r.user);
      if (!map.has(key)) map.set(key, { key, name: r.user || "—", count: 0, lastAt: 0, mistakes: 0, errors: 0, scoreSum: 0 });
      const u = map.get(key);
      u.count++;
      u.lastAt = Math.max(u.lastAt, r.createdAt || 0);
      u.mistakes += scanTierCounts(r).mistake;
      u.errors += r.errors || 0;
      u.scoreSum += (typeof r.score === "number" ? r.score : 0);
    }
    return [...map.values()].map((u) => {
      const m = mem[u.key] || {};
      return { ...u, avgScore: u.count ? Math.round(u.scoreSum / u.count) : 0, learned: (m.allow?.length || 0) + (m.typos?.length || 0) };
    }).sort((a, b) => b.lastAt - a.lastAt);
  }, [scans]);

  const fbCounts = useMemo(() => { const c = {}; for (const f of fb) c[f.type] = (c[f.type] || 0) + 1; return c; }, [fb]);
  const fbSorted = useMemo(() => [...fb].sort((a, b) => (b.ts || 0) - (a.ts || 0)), [fb]);

  const th = { textAlign: "left", padding: "10px 12px", borderBottom: `1px solid ${T.border}`, fontWeight: 700, fontSize: 10.5, textTransform: "uppercase", letterSpacing: "0.04em", color: T.textDim, whiteSpace: "nowrap" };
  const td = { padding: "10px 12px", borderBottom: `1px solid ${T.border}`, fontSize: 12.5 };

  return (
    <div className="fade-in" style={{ paddingTop: 8, paddingBottom: 48 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 16, marginBottom: 22 }}>
        <div>
          <h1 style={{ fontSize: 26, fontWeight: 800, letterSpacing: "-0.02em" }}>🛡 Admin · QC Monitor</h1>
          <p style={{ color: T.textDim, fontSize: 13, marginTop: 4 }}>
            All scans on <strong style={{ color: "white" }}>this device</strong> · {scans.length} reports · {users.length} users · signed in as <strong style={{ color: "white" }}>{user}</strong>
          </p>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <button onClick={onRefresh} style={{ padding: "10px 16px", borderRadius: 10, background: "rgba(255,255,255,0.05)", color: T.textMute, fontSize: 12, fontWeight: 700, cursor: "pointer", border: `1px solid ${T.border}` }}>↻ Refresh</button>
          <button onClick={onBack} style={{ padding: "10px 16px", borderRadius: 10, background: "rgba(255,255,255,0.05)", color: T.textMute, fontSize: 12, fontWeight: 700, cursor: "pointer", border: `1px solid ${T.border}` }}>← My dashboard</button>
        </div>
      </div>

      <div style={{ display: "flex", gap: 8, marginBottom: 18, flexWrap: "wrap" }}>
        <AdminFilterChip label="👥 Users" count={users.length} active={tab === "overview"} onClick={() => setTab("overview")} color="#ef4444" />
        <AdminFilterChip label="🎬 Videos" count={scans.length} active={tab === "videos"} onClick={() => setTab("videos")} color="#ef4444" />
        <AdminFilterChip label="🧠 Feedback" count={fb.length} active={tab === "feedback"} onClick={() => setTab("feedback")} color="#ef4444" />
        <AdminFilterChip label="📊 Usage" active={tab === "usage"} onClick={() => setTab("usage")} color="#ef4444" />
        <AdminFilterChip label="💰 Cost" active={tab === "cost"} onClick={() => setTab("cost")} color="#ef4444" />
      </div>

      {tab === "usage" ? (
        <div style={{ background: T.bgPanel, border: `1px solid ${T.border}`, borderRadius: 14, overflow: "hidden" }}>
          <UsageDashboard ledger={usage} onClear={onClearUsage} />
        </div>
      ) : tab === "cost" ? (
        <div style={{ background: T.bgPanel, border: `1px solid ${T.border}`, borderRadius: 14, overflow: "hidden" }}>
          <CostCalc />
        </div>
      ) : loading ? (
        <p style={{ color: T.textDim }}>Loading all reports on this device…</p>
      ) : scans.length === 0 && fb.length === 0 ? (
        <div style={{ textAlign: "center", padding: "60px 20px", border: `1px dashed ${T.border}`, borderRadius: 16 }}>
          <div style={{ fontSize: 40, marginBottom: 10 }}>🗂️</div>
          <p style={{ fontWeight: 700 }}>No reports stored on this device yet</p>
          <p style={{ color: T.textDim, fontSize: 13, marginTop: 6 }}>Admin only sees scans run in this browser. Reports from other devices aren't visible without a backend.</p>
        </div>
      ) : (
        <div style={{ background: T.bgPanel, border: `1px solid ${T.border}`, borderRadius: 14, overflow: "hidden" }}>
          <div style={{ overflowX: "auto" }}>

            {tab === "overview" && (
              <table style={{ width: "100%", borderCollapse: "collapse", minWidth: 720 }}>
                <thead><tr>
                  {["User", "Videos", "Last activity", "Pending mistakes", "Total errors", "Avg score", "Learned"].map((h, i) => <th key={i} style={th}>{h}</th>)}
                </tr></thead>
                <tbody>
                  {users.map((u) => (
                    <tr key={u.key}>
                      <td style={{ ...td, fontWeight: 700 }}>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                          <span style={{ width: 24, height: 24, borderRadius: "50%", background: T.gradientPurple, display: "inline-flex", alignItems: "center", justifyContent: "center", fontSize: 11, fontWeight: 800, textTransform: "uppercase" }}>{(u.name || "?").slice(0, 1)}</span>
                          {u.name}
                        </span>
                      </td>
                      <td style={td}>{u.count}</td>
                      <td style={{ ...td, color: T.textMute, fontFamily: "DM Mono, monospace", whiteSpace: "nowrap" }}>{u.lastAt ? `${fmtDate(u.lastAt)} ${fmtClock(u.lastAt)}` : "—"}</td>
                      <td style={{ ...td, color: u.mistakes > 0 ? T.redLight : T.textMute, fontWeight: 700 }}>{u.mistakes}</td>
                      <td style={{ ...td, color: T.redLight, fontWeight: 700 }}>{u.errors}</td>
                      <td style={{ ...td, fontWeight: 800, fontFamily: "DM Mono, monospace", color: u.avgScore >= 80 ? "#10b981" : u.avgScore >= 60 ? "#f59e0b" : T.redBright }}>{u.avgScore}</td>
                      <td style={{ ...td, color: T.textMute }}>{u.learned}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            {tab === "videos" && (
              <>
                <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 12px", borderBottom: `1px solid ${T.border}` }}>
                  <span style={{ fontSize: 11, color: T.textDim }}>{scans.filter((r) => !r.deleted).length} active · {scans.filter((r) => r.deleted).length} deleted</span>
                  <label style={{ marginLeft: "auto", display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11, color: T.textMute, cursor: "pointer" }}>
                    <input type="checkbox" checked={showDeleted} onChange={(e) => setShowDeleted(e.target.checked)} /> Show deleted
                  </label>
                </div>
                <table style={{ width: "100%", borderCollapse: "collapse", minWidth: 860 }}>
                  <thead><tr>
                    {["Video", "User", "Uploaded", "Score", "Cost", "M", "R", "S", ""].map((h, i) => <th key={i} style={{ ...th, textAlign: i >= 3 && i <= 7 ? "center" : "left" }}>{h}</th>)}
                  </tr></thead>
                  <tbody>
                    {scans.filter((r) => showDeleted || !r.deleted).map((r) => {
                      const c = scanTierCounts(r);
                      return (
                        <tr key={r.id} style={{ opacity: r.deleted ? 0.5 : 1 }}>
                          <td style={{ ...td, maxWidth: 220, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontWeight: 600 }}>{r.deleted ? "🗑 " : "🎬 "}{r.fileName}</td>
                          <td style={{ ...td, color: T.textMute, fontWeight: 700 }}>{r.user || "—"}</td>
                          <td style={{ ...td, color: T.textMute, fontFamily: "DM Mono, monospace", whiteSpace: "nowrap" }}>{fmtDate(r.createdAt)} {fmtClock(r.createdAt)}</td>
                          <td style={{ ...td, textAlign: "center", fontWeight: 800, fontFamily: "DM Mono, monospace", color: r.score >= 80 ? "#10b981" : r.score >= 60 ? "#f59e0b" : T.redBright }}>{r.score}</td>
                          <td style={{ ...td, textAlign: "center", fontFamily: "DM Mono, monospace", color: "#34d399" }}>{typeof r.costUsd === "number" ? `$${r.costUsd.toFixed(3)}` : "—"}</td>
                          <td style={{ ...td, textAlign: "center", color: T.redLight, fontWeight: 700 }}>{c.mistake}</td>
                          <td style={{ ...td, textAlign: "center", color: "#fcd34d", fontWeight: 700 }}>{c.review}</td>
                          <td style={{ ...td, textAlign: "center", color: T.textMute }}>{c.style}</td>
                          <td style={{ ...td, textAlign: "right", whiteSpace: "nowrap" }}>
                            <button onClick={() => onOpen(r.id)} style={{ padding: "5px 11px", borderRadius: 8, border: "none", cursor: "pointer", background: T.gradient, color: "white", fontSize: 10.5, fontWeight: 700 }}>Open</button>
                            {r.deleted
                              ? <>
                                  <button onClick={() => onRestore(r.id)} title="Restore" style={{ marginLeft: 5, padding: "5px 9px", borderRadius: 8, cursor: "pointer", background: "rgba(255,255,255,0.05)", color: "#34d399", fontSize: 10.5, fontWeight: 700, border: `1px solid ${T.border}` }}>↩</button>
                                  <button onClick={() => { if (window.confirm("Permanently delete this video + report? This cannot be undone.")) onHardDelete(r.id); }} title="Delete permanently" style={{ marginLeft: 5, padding: "5px 9px", borderRadius: 8, cursor: "pointer", background: "rgba(239,68,68,0.1)", color: T.redLight, fontSize: 10.5, fontWeight: 700, border: `1px solid ${T.borderHot}` }}>✕</button>
                                </>
                              : <button onClick={() => onSoftDelete(r.id)} title="Delete (soft — kept for analytics)" style={{ marginLeft: 5, padding: "5px 9px", borderRadius: 8, cursor: "pointer", background: "rgba(255,255,255,0.05)", color: T.textDim, fontSize: 10.5, fontWeight: 700, border: `1px solid ${T.border}` }}>🗑</button>}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </>
            )}

            {tab === "feedback" && (
              <div style={{ padding: 14 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 14 }}>
                  {FEEDBACK_TYPES.map((t) => (
                    <span key={t.id} style={{ fontSize: 11, fontWeight: 700, padding: "4px 10px", borderRadius: 20, color: t.color, background: `${t.color}1a`, border: `1px solid ${t.color}55` }}>
                      {t.label}: {fbCounts[t.id] || 0}
                    </span>
                  ))}
                  {fb.length > 0 && (
                    <button onClick={onClearFeedback} style={{ marginLeft: "auto", padding: "6px 12px", borderRadius: 8, cursor: "pointer", background: "rgba(255,255,255,0.04)", color: T.textDim, fontSize: 11, fontWeight: 700, border: `1px solid ${T.border}` }}>Clear log</button>
                  )}
                </div>
                {fb.length === 0 ? (
                  <p style={{ color: T.textDim, fontSize: 13, padding: "20px 4px" }}>No feedback yet. Open any report and use the issue feedback buttons (Correct issue / False positive / Wrong severity / Wrong timestamp), or "✗ Not an error" and "＋ Add missed issue" — every correction is logged here as the model-improvement signal.</p>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    {fbSorted.map((f) => {
                      const t = FEEDBACK_LABEL[f.type] || { label: f.type, color: T.textMute };
                      return (
                        <div key={f.id} style={{ padding: "10px 12px", borderRadius: 10, background: "rgba(255,255,255,0.02)", border: `1px solid ${T.border}`, borderLeft: `3px solid ${t.color}` }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 4 }}>
                            <span style={{ fontSize: 10, fontWeight: 800, padding: "2px 8px", borderRadius: 4, color: t.color, background: `${t.color}1a`, border: `1px solid ${t.color}55` }}>{t.label.toUpperCase()}</span>
                            {f.ts != null && <span style={{ fontSize: 10, color: T.textDim, fontFamily: "DM Mono, monospace" }}>{fmtDate(f.ts)} {fmtClock(f.ts)}</span>}
                            <span style={{ fontSize: 11, color: T.textDim }}>by {f.admin || "admin"}{f.owner ? ` · video by ${f.owner}` : ""}</span>
                            {f.scanId && (
                              <button onClick={() => onOpen(f.scanId)} style={{ marginLeft: "auto", padding: "4px 10px", borderRadius: 7, cursor: "pointer", background: "rgba(255,255,255,0.05)", color: T.textMute, fontSize: 10.5, fontWeight: 700, border: `1px solid ${T.border}` }}>Open report</button>
                            )}
                          </div>
                          {f.caption && <p style={{ fontSize: 12, margin: "2px 0" }}><span style={{ color: T.textDim }}>Caption: </span>“{f.caption}”</p>}
                          {f.msg && <p style={{ fontSize: 12, margin: "2px 0", color: "rgba(255,255,255,0.85)" }}>{f.msg}</p>}
                          {f.note && <p style={{ fontSize: 11.5, margin: "2px 0", color: T.textMute }}><span style={{ color: T.textDim }}>Note: </span>{f.note}</p>}
                          {f.fileName && <p style={{ fontSize: 10.5, margin: "2px 0", color: T.textDim }}>🎬 {f.fileName}</p>}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

          </div>
        </div>
      )}
    </div>
  );
}

// ── Post-scan reminder + confetti ─────────────────────────────────────────────
function Confetti({ count = 90 }) {
  const palette = ["#ef4444", "#f59e0b", "#10b981", "#a855f7", "#3b82f6", "#fca5a5", "#fcd34d"];
  const pieces = useMemo(() => Array.from({ length: count }, (_, i) => ({
    left: Math.random() * 100,
    bg: palette[i % palette.length],
    delay: Math.random() * 0.5,
    dur: 2.6 + Math.random() * 2,
    w: 6 + Math.random() * 7,
    rot: Math.random() * 360,
  })), [count]);
  return (
    <div style={{ position: "fixed", inset: 0, pointerEvents: "none", overflow: "hidden", zIndex: 100 }}>
      {pieces.map((p, i) => (
        <div key={i} style={{
          position: "absolute", top: -24, left: `${p.left}%`, width: p.w, height: p.w * 0.55,
          background: p.bg, borderRadius: 2, opacity: 0.92, transform: `rotate(${p.rot}deg)`,
          animation: `confettiFall ${p.dur}s linear ${p.delay}s forwards`,
        }} />
      ))}
    </div>
  );
}

// Shown once when a scan FINISHES. Motivates on a clean result, but always reminds
// the editor that QC is fallible and a human should do the final review.
function ScanDoneModal({ clean, mistakes, review, onClose }) {
  return (
    <div onClick={onClose} className="fade-in" style={{ position: "fixed", inset: 0, background: "rgba(5,3,4,0.66)", backdropFilter: "blur(5px)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 90, padding: 20 }}>
      {clean && <Confetti />}
      <div onClick={(e) => e.stopPropagation()} className="pop-in" style={{ position: "relative", zIndex: 95, width: "100%", maxWidth: 440, background: "#140e11", border: `1px solid ${clean ? "rgba(16,185,129,0.4)" : T.borderHot}`, borderRadius: 18, padding: "28px 26px", textAlign: "center", boxShadow: "0 20px 60px rgba(0,0,0,0.5)" }}>
        <div style={{ fontSize: 46, marginBottom: 8 }}>{clean ? "🎉" : "🔍"}</div>
        <h2 style={{ fontSize: 20, fontWeight: 800, letterSpacing: "-0.01em", marginBottom: 8, color: clean ? "#34d399" : "white" }}>
          {clean ? "Great work! No major QC issues found." : "QC found some issues to review."}
        </h2>
        <p style={{ fontSize: 13.5, color: T.textMute, lineHeight: 1.55, marginBottom: 16 }}>
          {clean
            ? "Your video looks clean — but please review it once from your side before final upload."
            : <>{mistakes > 0 ? <><strong style={{ color: T.redLight }}>{mistakes}</strong> to fix</> : "Nothing must-fix"}{review > 0 ? <> · <strong style={{ color: "#fcd34d" }}>{review}</strong> to review</> : ""}. Please check each issue before the final upload.</>}
        </p>
        <div style={{ display: "flex", gap: 9, alignItems: "flex-start", textAlign: "left", padding: "11px 13px", borderRadius: 11, background: "rgba(255,255,255,0.04)", border: `1px solid ${T.border}`, marginBottom: 18 }}>
          <span style={{ fontSize: 16, lineHeight: 1.2 }}>🤖</span>
          <p style={{ fontSize: 11.5, color: T.textDim, lineHeight: 1.5, margin: 0 }}>
            I'm still learning, so I can also miss something or make a mistake. Please do the final approval yourself before uploading.
          </p>
        </div>
        <button onClick={onClose} style={{ width: "100%", padding: "12px 18px", borderRadius: 11, cursor: "pointer", border: "none", background: clean ? "linear-gradient(135deg,#10b981,#047857)" : T.gradient, color: "white", fontSize: 14, fontWeight: 800, boxShadow: clean ? "0 4px 14px rgba(16,185,129,0.35)" : "0 4px 14px rgba(220,38,38,0.35)" }}>
          Got it — I'll review it →
        </button>
      </div>
    </div>
  );
}

// ═════════════════════════════════════════════════════════════════════════════
// 5. MAIN APP
// ═════════════════════════════════════════════════════════════════════════════

export default function App() {
  const [user, setUser] = useState(loadUser);   // local workspace name ("Team" by default — no login)
  // home | tool:<id> | dashboard | upload | confirm | analyzing | results   (#hash links open a tool directly)
  const [stage, setStage] = useState(() => stageFromHash() || "home");
  const [scans, setScans] = useState([]);       // this user's saved reports (IndexedDB)
  const [dashLoading, setDashLoading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [file, setFile] = useState(null);
  const [analysisPhase, setAnalysisPhase] = useState("");
  const [analysisProgress, setAnalysisProgress] = useState({ current: 0, total: 0 });
  const [analysisError, setAnalysisError] = useState(null);
  const [analysisWarning, setAnalysisWarning] = useState(null);
  const [issues, setIssues] = useState([]);
  const [videoDuration, setVideoDuration] = useState(60);
  const [selectedIssue, setSelectedIssue] = useState(null);
  const [currentTs, setCurrentTs] = useState(null);
  const [activeFilter, setActiveFilter] = useState("mistake"); // mistake|review|style|done|all
  const [activeTab, setActiveTab] = useState("qc_technical"); // qc_technical | creative_retention
  const [apiStatus, setApiStatus] = useState({ probed: false, ok: false, detail: "" });
  const [referenceBrief, setReferenceBrief] = useState("");
  const [activePresetId, setActivePresetId] = useState(null);
  const [briefWasUsed, setBriefWasUsed] = useState(false);
  const [mode, setMode] = useState(DEFAULT_MODE);          // "urgent" | "deep"
  const [scopeMode, setScopeMode] = useState("captions");  // "captions" (default) | "all" — which on-screen text to QC
  const [scanDeadline, setScanDeadline] = useState(null);  // epoch ms for the live countdown
  const [scanCapMs, setScanCapMs] = useState(0);           // total cap (for the countdown bar)
  const [canResume, setCanResume] = useState(false);       // some segments still pending/failed
  const [doneIds, setDoneIds] = useState(() => new Set()); // issue ids the editor marked complete
  const [memory, setMemory] = useState(() => loadMemory(loadUser())); // learned corrections (allow + typos)
  const [allScans, setAllScans] = useState([]);            // ADMIN: every scan in this browser
  const [feedback, setFeedback] = useState(loadFeedback);  // ADMIN: QC-feedback log
  const [showScanDone, setShowScanDone] = useState(false); // post-scan reminder modal
  const [musicRisk, setMusicRisk] = useState(null);        // pre-upload music copyright check
  const [audioLevels, setAudioLevels] = useState(null);    // audio loudness / peak / balance QC
  const [usageLedger, setUsageLedger] = useState(loadUsageLedger); // ADMIN: actual API cost ledger
  // Team access: { checked, role, notice }. role "" = locked.
  const [access, setAccessState] = useState({ checked: !ACCESS.code && !import.meta.env.DEV, role: "", notice: "" });
  const admin = access.role === "admin";

  const fileRef = useRef(null);
  const manualIdRef = useRef(-1);                          // ids for editor-added findings (negative → no clash)
  const musicRiskRef = useRef(null);                       // latest music-check result (for persistScan)
  const audioLevelsRef = useRef(null);                     // latest audio-levels result (for persistScan)
  const scanMetaRef = useRef(null);                        // {modeId, usage, costUsd} of the latest run (for persistScan)
  const reviewCtxRef = useRef(null);                       // {scanId, owner, fileName} of the report being reviewed
  const wantPlayRef = useRef(false);                       // play from the pre-roll point after an issue click
  const videoRef = useRef(null);
  const abortRef = useRef(null);
  const seekFromExternal = useRef(false);
  const checkpointRef = useRef(null);                      // the resumable scan plan (in memory)
  const currentScanIdRef = useRef(null);                   // id of the report being written (so resume updates it)

  const videoUrl = useMemo(() => (file ? URL.createObjectURL(file) : null), [file]);
  useEffect(() => () => { if (videoUrl) URL.revokeObjectURL(videoUrl); }, [videoUrl]);

  useEffect(() => {
    let cancelled = false;
    probeApi().then(r => { if (!cancelled) setApiStatus({ probed: true, ok: r.ok, detail: r.detail || "" }); });
    return () => { cancelled = true; };
  }, []);

  // ── Team code: re-check the remembered code on load; re-lock if the server refuses it
  const unlock = useCallback(async (code) => {
    const r = await verifyCode(code);
    if (r.ok) { setAccess(code, r.role); setAccessState({ checked: true, role: r.role, notice: "" }); }
    return r;
  }, []);
  const lock = useCallback((notice = "") => {
    abortRef.current?.abort();
    setAccess("", "");
    setAccessState({ checked: true, role: "", notice: typeof notice === "string" ? notice : "" });
  }, []);
  useEffect(() => {
    let cancelled = false;
    if (ACCESS.code || import.meta.env.DEV) {
      verifyCode(ACCESS.code).then((r) => {
        if (cancelled) return;
        if (r.ok) { ACCESS.role = r.role; setAccessState({ checked: true, role: r.role, notice: "" }); }
        else {
          if (r.status === 401) setAccess("", "");          // code was changed → forget it
          setAccessState({ checked: true, role: "", notice: r.status === 401 ? "The team code was changed. Please type the new one." : r.message });
        }
      });
    }
    const onLocked = () => lock("The team code was changed. Please type the new one.");
    window.addEventListener("bbqc-locked", onLocked);
    return () => { cancelled = true; window.removeEventListener("bbqc-locked", onLocked); };
  }, [lock]);

  useEffect(() => {
    const v = videoRef.current;
    if (!v || currentTs == null) return;
    if (Math.abs(v.currentTime - currentTs) > 0.3) {
      seekFromExternal.current = true;
      v.currentTime = currentTs;
    }
    // After an issue click we pre-rolled the playhead — now start playback so the
    // reviewer gets moving context into the error (user-gesture initiated → allowed).
    if (wantPlayRef.current) {
      wantPlayRef.current = false;
      v.play?.().catch(() => { /* autoplay blocked — playhead is still pre-rolled */ });
    }
  }, [currentTs]);

  useEffect(() => () => { abortRef.current?.abort(); }, []);

  // ── Workspace: login + per-user scan history ────────────────────────────────
  const refreshScans = useCallback(async (who) => {
    const u = who ?? user;
    if (!u) { setScans([]); return; }
    setDashLoading(true);
    try { setScans(await listUserScans(u)); } finally { setDashLoading(false); }
  }, [user]);

  useEffect(() => { if (user) refreshScans(user); /* load history on mount */ }, []); // eslint-disable-line


  const goDashboard = useCallback(() => {
    abortRef.current?.abort();
    setFile(null); setIssues([]); setSelectedIssue(null); setCurrentTs(null);
    setAnalysisError(null); setAnalysisWarning(null); setCanResume(false);
    setScanDeadline(null); checkpointRef.current = null; currentScanIdRef.current = null;
    setShowScanDone(false); setMusicRisk(null); musicRiskRef.current = null;
    setAudioLevels(null); audioLevelsRef.current = null;
    setStage("dashboard"); setHash("qc");
    if (user) refreshScans(user);
  }, [user, refreshScans]);

  // ── BB Studio: tools home + desktop-tool pages ─────────────────────────────
  const goHome = useCallback(() => {
    if (stage === "analyzing" && !window.confirm("A QC scan is running. Leave and stop it?")) return;
    abortRef.current?.abort();
    setShowScanDone(false);
    setStage("home"); setHash("");
    window.scrollTo(0, 0);
  }, [stage]);

  const openTool = useCallback((tool) => {
    if (tool.stage === "dashboard") { goDashboard(); return; }
    setStage(tool.stage); setHash(tool.id);
    window.scrollTo(0, 0);
  }, [goDashboard]);

  // Back/forward buttons and shared links like  …/#yt-downloader
  useEffect(() => {
    const onHash = () => {
      const st = stageFromHash();
      if (st === "dashboard") goDashboard();
      else if (st) setStage(st);
      else if (!window.location.hash) setStage((cur) => (cur === "analyzing" ? cur : "home"));
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [goDashboard]);

  const startNewScan = useCallback(() => {
    setFile(null); setIssues([]); setSelectedIssue(null); setCurrentTs(null);
    setAnalysisError(null); setAnalysisWarning(null);
    setReferenceBrief(""); setActivePresetId(null); currentScanIdRef.current = null;
    setStage("upload");
  }, []);

  // Re-check an ALREADY-UPLOADED video (from a fresh scan or a reopened report)
  // without re-uploading. Routes back to the confirm screen with the same file so
  // the editor can pick the mode / scope / brief, then re-run. Produces a fresh
  // report. Needs the video blob — unavailable only if it was purged for quota.
  const recheckVideo = useCallback(() => {
    if (!file) return;
    currentScanIdRef.current = null;   // re-check writes a new report, doesn't overwrite
    setStage("confirm");
  }, [file]);

  // Save the finished report to IndexedDB (with the video blob, so it replays).
  const persistScan = useCallback(async (f, duration, issuesList, reuseId) => {
    if (!f || !user) return;
    const errors = issuesList.filter(i => i.severity === "error").length;
    const warnings = issuesList.filter(i => i.severity === "warning").length;
    const info = issuesList.filter(i => i.severity === "info").length;
    const score = Math.max(0, 100 - errors * 12 - warnings * 4);
    const id = reuseId || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    currentScanIdRef.current = id;
    // ── Scan record schema (Phase-1 "database" row in IndexedDB) ──────────────
    //   id, user, role, fileName, sizeMb, durationSec, modeId, createdAt, updatedAt,
    //   deleted, score, errors/warnings/info, issues[] (with timestamps/tier/fix),
    //   briefUsed, musicRisk, audioLevels, usage {in/out/cache/calls}, costUsd, blob.
    await saveScan({
      id, user, role: isAdmin(user) ? "admin" : "user",
      fileName: f.name || "video.mp4",
      sizeMb: +((f.size || 0) / 1048576).toFixed(1),
      durationSec: duration, createdAt: Date.now(), updatedAt: Date.now(), deleted: false,
      issues: issuesList, score, errors, warnings, info,
      briefUsed: briefWasUsed, musicRisk: musicRiskRef.current, audioLevels: audioLevelsRef.current,
      modeId: scanMetaRef.current?.modeId, usage: scanMetaRef.current?.usage, costUsd: scanMetaRef.current?.costUsd, blob: f,
    });
    refreshScans(user);
  }, [user, briefWasUsed, refreshScans]);

  // Reopen a saved report — restores findings + the video (from the stored blob).
  const openScan = useCallback(async (id) => {
    abortRef.current?.abort();
    let rec = null;
    try { rec = await idbGet(id); } catch { /* ignore */ }
    if (!rec) return;
    const f = rec.blob ? new File([rec.blob], rec.fileName, { type: rec.blob.type || "video/mp4" }) : null;
    setFile(f);
    // Apply the editor's allow-list retroactively so words learned after this
    // scan was saved no longer appear when the report is reopened.
    setIssues(sortByTs(filterAllowlisted(rec.issues || [], loadMemory(user).allow)));
    setVideoDuration(rec.durationSec || 60);
    setBriefWasUsed(!!rec.briefUsed);
    setMusicRisk(rec.musicRisk || null); musicRiskRef.current = rec.musicRisk || null;
    setAudioLevels(rec.audioLevels || null); audioLevelsRef.current = rec.audioLevels || null;
    setDoneIds(new Set(rec.doneIds || []));
    setSelectedIssue(null); setCurrentTs(null);
    setActiveTab("qc_technical"); setActiveFilter("mistake");
    setAnalysisError(null); setAnalysisWarning(null); setCanResume(false);
    checkpointRef.current = null; currentScanIdRef.current = id;
    reviewCtxRef.current = { scanId: id, owner: rec.user || "", fileName: rec.fileName || "" };
    setShowScanDone(false);   // reopening a saved report is not a fresh scan
    setStage("results");
  }, [user]);

  // Normal delete = SOFT delete (kept for analytics, hidden from dashboards).
  const deleteScan = useCallback(async (id) => {
    await softDeleteScan(id);
    if (user) refreshScans(user);
  }, [user, refreshScans]);

  // Admin storage controls (from the Videos tab).
  const adminRestoreScan = useCallback(async (id) => { await restoreScan(id); setAllScans(await listAllScans()); }, []);
  const adminSoftDelete = useCallback(async (id) => { await softDeleteScan(id); setAllScans(await listAllScans()); }, []);
  const adminHardDelete = useCallback(async (id) => { await hardDeleteScan(id); setAllScans(await listAllScans()); }, []);

  // ── Admin: open the panel (loads every scan on this device + the feedback log)
  const openAdmin = useCallback(async () => {
    abortRef.current?.abort();
    setFile(null); setIssues([]); setSelectedIssue(null); setCurrentTs(null);
    checkpointRef.current = null; currentScanIdRef.current = null;
    setFeedback(loadFeedback());
    setUsageLedger(loadUsageLedger());
    setStage("admin");
    setDashLoading(true);
    try { setAllScans(await listAllScans()); } finally { setDashLoading(false); }
  }, []);

  const clearUsageLog = useCallback(() => { clearUsageLedger(); setUsageLedger([]); }, []);

  // ── Admin: record a QC-feedback entry (the model-improvement signal).
  const recordFeedback = useCallback((entry) => {
    const ctx = reviewCtxRef.current || {};
    setFeedback(logFeedback({
      admin: user,
      scanId: entry.scanId ?? currentScanIdRef.current ?? ctx.scanId ?? null,
      owner: entry.owner ?? ctx.owner ?? null,
      fileName: entry.fileName ?? ctx.fileName ?? file?.name ?? null,
      ...entry,
    }));
  }, [user, file]);

  const clearFeedbackLog = useCallback(() => { clearFeedback(); setFeedback([]); }, []);

  // Shared post-run handling: surface incomplete coverage + offer Resume.
  const finishRun = useCallback((result) => {
    if (result.failedFrames > 0 || result.pendingRemain) {
      setCanResume(true);
      setAnalysisWarning(
        `${result.failedSegments} segment(s) covering ${result.failedFrames} of ${result.totalFrames} frames didn't finish (timeout or rate limit). The segments that completed are saved — click Resume to retry ONLY the missing ones.`
      );
    } else {
      setAnalysisWarning(null);
    }
  }, []);

  const runAnalysis = useCallback(async (f) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    const briefForThisRun = referenceBrief.trim();
    const captionScope = scopeMode;   // capture the text-scope toggle for this run
    const memoryForThisRun = loadMemory(user);   // freshest learned corrections for this user
    const cfg = MODES[mode];
    setFile(f);
    // Usage caps (Phase-1 safety) — file size + daily counts, before any API spend.
    const preBlock = capBlock({ user, fileSizeMb: (f?.size || 0) / 1048576, phase: "pre" });
    if (preBlock) { setAnalysisError(preBlock); setStage("analyzing"); return; }
    setStage("analyzing");
    setIssues([]);
    setSelectedIssue(null);
    setCurrentTs(null);
    setAnalysisError(null);
    setAnalysisWarning(null);
    setActiveFilter("mistake");
    setShowScanDone(false);
    setCanResume(false);
    setDoneIds(new Set());
    setMusicRisk(null); musicRiskRef.current = null;
    setAudioLevels(null); audioLevelsRef.current = null;
    usageBegin();   // start counting actual API tokens for this scan
    setBriefWasUsed(briefForThisRun.length > 0);

    try {
      setAnalysisPhase("extracting");
      setAnalysisProgress({ current: 0, total: 1 });
      // Extract frames, transcribe the voiceover, AND run the music copyright
      // pre-check in parallel (all read the file). Transcription + music check are
      // non-fatal — failures resolve to null / unverified and the scan continues.
      const [framesResult, transcript, music] = await Promise.all([
        extractFrames(f, cfg.coverageFps, (p) => setAnalysisProgress({ current: p.current, total: p.total })),
        transcribeAudio(f, controller.signal).catch((e) => { console.warn("[BB QC] transcription skipped:", e.message); return null; }),
        checkMusicCopyright(f, controller.signal).catch((e) => { console.warn("[BB QC] music check skipped:", e.message); return null; }),
      ]);
      musicRiskRef.current = music; setMusicRisk(music);
      const { frames, duration } = framesResult;
      setVideoDuration(duration);
      if (controller.signal.aborted) return;
      // Duration cap — checked now (before the costly API calls), aborts with a clean message.
      const durBlock = capBlock({ user, durationSec: duration, mode: cfg, phase: "duration" });
      if (durBlock) { usageEnd(); setScanDeadline(null); setAnalysisError(durBlock); return; }

      // Audio-level QC needs the transcript (for the voice/music split). Kick it
      // off now and let it run alongside the frame analysis; await before finalize.
      const audioPromise = analyzeAudioLevels(f, transcript, controller.signal)
        .catch((e) => { console.warn("[BB QC] audio-levels skipped:", e.message); return null; });

      // DIVIDE: cut the timeline into chronological segments (1s overlap). The
      // `plan` IS the resumable checkpoint, kept in memory (no DB).
      const segCount = computeSegmentCount(duration, cfg.maxSegments);
      const segFrames = segmentByTime(frames, segCount, SEGMENT_OVERLAP_SEC);
      const plan = {
        modeId: mode,
        frames,
        duration,
        brief: briefForThisRun,
        transcript,
        captionScope,                                     // "captions" (default) | "all"
        memory: memoryForThisRun,                         // editor's learned corrections
        file: f,                                          // kept so we can save the report (incl. blob)
        segments: segFrames.map((fr, i) => ({ id: i, frames: fr, status: "pending", issues: [] })),
        creativeDone: false,
        creativeIssues: [],
      };
      currentScanIdRef.current = null;                    // fresh report id for this run
      checkpointRef.current = plan;

      // Start the live countdown against this mode's hard cap.
      const capMs = cfg.capFormula(duration);
      setScanCapMs(capMs);
      setScanDeadline(Date.now() + capMs);

      setAnalysisPhase("analyzing");
      setAnalysisProgress({ current: 0, total: 1 });

      // CONQUER: run all segments in parallel; merge progressively as each lands.
      const result = await analyzeSegments(plan, controller.signal, {
        onProgress: (p) => setAnalysisProgress(p),
        onSegmentDone: () => setIssues(sortByTs(reducePlan(plan).issues)),
      });

      if (controller.signal.aborted) return;

      setAnalysisPhase("finalizing");
      // Verify animation-suspect findings against neighbouring frames — drop the
      // ones that were just captions still animating in (e.g. "econo"→"economy").
      const finalIssues = await verifyAnimationSuspects(result.issues, plan, controller.signal, (p) => setAnalysisProgress(p));
      if (controller.signal.aborted) return;
      setIssues(sortByTs(finalIssues));
      const audio = await audioPromise;                 // audio-level QC (started above)
      audioLevelsRef.current = audio; setAudioLevels(audio);
      // Record ACTUAL token usage + cost for this scan → admin ledger.
      const usage = usageEnd();
      const costUsd = usageCost(usage, cfg);
      scanMetaRef.current = { modeId: mode, usage, costUsd };
      setUsageLedger(appendUsageLedger({ user, fileName: f.name || "video.mp4", durationSec: duration, modeId: mode, model: cfg.model, usage, costUsd }));
      finishRun(result);
      // Save (or update, on resume) this report to the user's workspace history.
      persistScan(plan.file, plan.duration, finalIssues, currentScanIdRef.current);
      setScanDeadline(null);
      await new Promise((r) => setTimeout(r, 400));
      setShowScanDone(true);   // post-scan reminder (confetti if clean)
      setStage("results");
    } catch (e) {
      setScanDeadline(null);
      if (e.name === "AbortError") return;
      console.error("Analysis failed:", e);
      setAnalysisError(e.message || "Analysis failed");
    }
  }, [referenceBrief, mode, scopeMode, user, finishRun, persistScan]);

  // RESUME: re-run ONLY the segments still pending/failed/aborted. Completed
  // segments + their findings are preserved in checkpointRef.
  const resumeAnalysis = useCallback(async () => {
    const plan = checkpointRef.current;
    if (!plan) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const cfg = MODES[plan.modeId] || MODES[DEFAULT_MODE];

    setStage("analyzing");
    setAnalysisPhase("analyzing");
    setAnalysisError(null);
    setAnalysisWarning(null);
    setCanResume(false);
    const capMs = cfg.capFormula(plan.duration);
    setScanCapMs(capMs);
    setScanDeadline(Date.now() + capMs);
    usageBegin();   // count the resume's additional API tokens

    try {
      const result = await analyzeSegments(plan, controller.signal, {
        onProgress: (p) => setAnalysisProgress(p),
        onSegmentDone: () => setIssues(sortByTs(reducePlan(plan).issues)),
      });
      if (controller.signal.aborted) return;
      setAnalysisPhase("finalizing");
      // Verify animation-suspect findings against neighbouring frames — drop the
      // ones that were just captions still animating in (e.g. "econo"→"economy").
      const finalIssues = await verifyAnimationSuspects(result.issues, plan, controller.signal, (p) => setAnalysisProgress(p));
      if (controller.signal.aborted) return;
      setIssues(sortByTs(finalIssues));
      // The resume's extra token usage is logged as its own ledger entry.
      const rUsage = usageEnd();
      if (rUsage && rUsage.calls > 0) {
        setUsageLedger(appendUsageLedger({ user, fileName: (plan.file?.name || "video.mp4") + " (resume)", durationSec: plan.duration, modeId: plan.modeId, model: cfg.model, usage: rUsage, costUsd: usageCost(rUsage, cfg) }));
      }
      finishRun(result);
      // Save (or update, on resume) this report to the user's workspace history.
      persistScan(plan.file, plan.duration, finalIssues, currentScanIdRef.current);
      setScanDeadline(null);
      await new Promise((r) => setTimeout(r, 400));
      setShowScanDone(true);   // post-scan reminder (confetti if clean)
      setStage("results");
    } catch (e) {
      setScanDeadline(null);
      if (e.name === "AbortError") return;
      setAnalysisError(e.message || "Resume failed");
    }
  }, [finishRun, persistScan]);

  const handleFile = useCallback((f) => {
    if (!f) return;
    if (!f.type.startsWith("video/")) {
      alert("Please upload a video file (MP4, MOV, WebM, etc.)");
      return;
    }
    // Don't auto-scan. Stage the file and move to the confirm/review step where
    // the user can set the magic prompt and explicitly start the scan.
    setFile(f);
    setIssues([]);
    setSelectedIssue(null);
    setCurrentTs(null);
    setAnalysisError(null);
    setStage("confirm");
  }, []);

  const handleDrop = useCallback((e) => {
    e.preventDefault(); setDragOver(false);
    const f = e.dataTransfer.files[0]; if (f) handleFile(f);
  }, [handleFile]);

  const resetUpload = () => {
    abortRef.current?.abort();
    setStage("upload"); setFile(null); setIssues([]);
    setSelectedIssue(null); setCurrentTs(null);
    setAnalysisError(null); setAnalysisPhase("");
    setCanResume(false); setScanDeadline(null); checkpointRef.current = null;
  };

  const seekToIssue = (issue) => {
    setSelectedIssue(issue);
    // Pre-roll: land ~0.6s BEFORE the flagged frame and start playing, so the
    // reviewer sees the caption animate in and hears the lead-in audio context
    // rather than jumping onto the exact (possibly mid-animation) error frame.
    if (issue.ts != null) {
      wantPlayRef.current = true;
      setCurrentTs(Math.max(0, issue.ts - ISSUE_PREROLL_SEC));
    }
    // If the user clicked a timeline marker for a finding in the OTHER tab,
    // switch to that tab so the highlighted issue card is actually visible.
    if (issue.category && issue.category !== activeTab) {
      setActiveTab(issue.category);
      setActiveFilter("all");
    }
  };

  const navigateIssue = (dir) => {
    if (!selectedIssue) return;
    const visible = filteredIssues;
    const idx = visible.findIndex(i => i.id === selectedIssue.id);
    if (idx < 0) return;
    const next = dir === "next" ? visible[idx + 1] : visible[idx - 1];
    if (next) seekToIssue(next);
  };

  // Counts + score by IMPORTANCE (not raw severity), so optional/unnecessary
  // items don't tank the score. Done items don't count against it.
  // Three-tier counts (pending = not done). Only Actual Mistakes affect the score.
  const mistakeCount = issues.filter(i => !doneIds.has(i.id) && issueTier(i) === "mistake").length;
  const reviewCount  = issues.filter(i => !doneIds.has(i.id) && issueTier(i) === "review").length;
  const styleCount   = issues.filter(i => !doneIds.has(i.id) && issueTier(i) === "style").length;
  const doneCount = issues.filter(i => doneIds.has(i.id)).length;
  const overallScore = Math.max(0, Math.min(100, 100 - mistakeCount * 12));

  const filteredIssues = useMemo(() => {
    let list = issues.filter(i => i.category === activeTab);
    if (activeFilter === "done") return list.filter(i => doneIds.has(i.id));
    list = list.filter(i => !doneIds.has(i.id));              // hide completed from the working views
    if (activeFilter === "all") return list;
    return list.filter(i => issueTier(i) === activeFilter);   // mistake | review | style
  }, [issues, activeTab, activeFilter, doneIds]);

  // Mark an issue complete (or reopen it) and persist done-state to the report.
  const toggleDone = useCallback((id) => {
    setDoneIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      const scanId = currentScanIdRef.current;
      if (scanId) (async () => {
        try {
          const rec = await idbGet(scanId);
          if (rec) { await saveScan({ ...rec, doneIds: [...next] }); if (user) refreshScans(user); }
        } catch { /* ignore */ }
      })();
      return next;
    });
  }, [user, refreshScans]);

  const handleExport = useCallback(() => {
    exportReportPDF({ fileName: file?.name || "video.mp4", issues, doneIds, durationSec: videoDuration, score: overallScore });
  }, [file, issues, doneIds, videoDuration, overallScore]);

  // ── Learn / correct-on-the-spot (spell-checker-style custom dictionary) ───────
  // "This is correct" → add the word to the allow-list (never flagged again) and
  // drop the finding from the current report.
  const learnCorrect = useCallback((issue, term) => {
    const t = (term || "").trim();
    if (!t) return;
    setMemory((prev) => {
      if (prev.allow.some((a) => normTerm(a.term) === normTerm(t))) return prev;   // dedupe
      const next = { ...prev, allow: [...prev.allow, { term: t, ts: Date.now() }] };
      saveMemory(user, next);
      return next;
    });
    setIssues((prev) => prev.filter((i) => i.id !== issue.id));
    setSelectedIssue((s) => (s?.id === issue.id ? null : s));
    if (admin) recordFeedback({ type: "false_positive", caption: issue.captionText, msg: issue.msg, note: `Learned correct: "${t}"` });
  }, [user, admin, recordFeedback]);

  // "You missed this" → add a manual finding to the report now, AND remember the
  // wrong→right pair so future scans actively watch for it.
  const addMissed = useCallback(({ ts, wrong, right, note }) => {
    const w = (wrong || "").trim(), r = (right || "").trim(), n = (note || "").trim();
    if (!w && !r && !n) return;
    const id = manualIdRef.current--;
    const finding = {
      id, category: "qc_technical", checkId: "grammar", kind: "spelling",
      confidence: "high", priority: "required", severity: "error", textSource: "caption",
      ts: (typeof ts === "number" && isFinite(ts)) ? ts : null,
      captionText: w || null, audioText: null,
      msg: r ? `Editor-flagged: “${w}” should be “${r}”` : (w ? `Editor-flagged: “${w}”` : "Editor-flagged issue"),
      why: n || "Reported by the editor — missed in the automated pass.",
      fix: r ? `Replace “${w}” with “${r}”` : (n || "See note."),
      manual: true,
    };
    setIssues((prev) => {
      const nextList = sortByTs([...prev, finding]);
      const scanId = currentScanIdRef.current;
      if (scanId) (async () => {
        try { const rec = await idbGet(scanId); if (rec) { await saveScan({ ...rec, issues: nextList }); if (user) refreshScans(user); } } catch { /* ignore */ }
      })();
      return nextList;
    });
    if (w && r) setMemory((prev) => {
      if (prev.typos.some((t) => normTerm(t.wrong) === normTerm(w))) return prev;
      const next = { ...prev, typos: [...prev.typos, { wrong: w, right: r, ts: Date.now() }] };
      saveMemory(user, next);
      return next;
    });
    if (admin) recordFeedback({ type: "missed", caption: w || null, msg: finding.msg, note: n || null });
  }, [user, admin, refreshScans, recordFeedback]);

  // Remove a learned entry ("allow" or "typos") by index.
  const unlearn = useCallback((kind, idx) => {
    setMemory((prev) => {
      const next = { ...prev, [kind]: prev[kind].filter((_, i) => i !== idx) };
      saveMemory(user, next);
      return next;
    });
  }, [user]);

  // QC Check screens stay hidden until this browser is unlocked with the team code.
  const isQcStage = !(stage === "home" || stage.startsWith("tool:"));
  const locked = isQcStage && !access.role;
  const view = locked ? "locked" : stage;

  return (
    <div style={{ minHeight: "100vh", background: T.bg, color: "white" }}>
      <Nav apiStatus={apiStatus} user={user} isAdminUser={admin} onAdmin={openAdmin} onHome={goHome} onQc={goDashboard}
        section={stage === "home" || stage.startsWith("tool:") ? "tools" : "qc"}
        showApi={isQcStage} onLock={access.role && !import.meta.env.DEV ? () => lock() : null} />
      <div style={{ maxWidth: 1480, margin: "0 auto", padding: "24px" }}>
        {stage === "home" && <ToolsHome onOpen={openTool} />}
        {locked && <TeamCodeGate checking={!access.checked} notice={access.notice} onUnlock={unlock} />}
        {view.startsWith("tool:") && TOOL_BY_STAGE[stage] && <DesktopToolPage tool={TOOL_BY_STAGE[stage]} onBack={goHome} />}
        {view === "dashboard" && (
          <DashboardStage
            user={user}
            scans={scans}
            loading={dashLoading}
            onNewScan={startNewScan}
            onOpen={openScan}
            onDelete={deleteScan}
          />
        )}
        {view === "results" && analysisWarning && (
          <div style={{ marginBottom: 16, padding: "12px 16px", borderRadius: 10, background: "rgba(245,158,11,0.1)", border: "1px solid rgba(245,158,11,0.4)", display: "flex", gap: 12, alignItems: "flex-start" }}>
            <span style={{ fontSize: 16 }}>⚠️</span>
            <div style={{ flex: 1 }}>
              <p style={{ fontSize: 13, fontWeight: 700, color: "#fbbf24", marginBottom: 2 }}>Incomplete scan</p>
              <p style={{ fontSize: 12, color: T.textMute, lineHeight: 1.5, margin: 0 }}>{analysisWarning}</p>
            </div>
            {canResume && (
              <button
                onClick={resumeAnalysis}
                style={{ flexShrink: 0, alignSelf: "center", padding: "8px 18px", borderRadius: 9, background: "#f59e0b", color: "#1a1205", fontSize: 12, fontWeight: 800, cursor: "pointer", border: "none" }}
              >
                ↻ Resume missing segments
              </button>
            )}
          </div>
        )}
        {view === "upload" && (
          <UploadStage
            dragOver={dragOver}
            setDragOver={setDragOver}
            handleDrop={handleDrop}
            handleFile={handleFile}
            fileRef={fileRef}
            apiStatus={apiStatus}
            onDashboard={goDashboard}
          />
        )}
        {view === "confirm" && (
          <ConfirmStage
            file={file}
            videoUrl={videoUrl}
            onStart={() => runAnalysis(file)}
            onBack={resetUpload}
            referenceBrief={referenceBrief}
            setReferenceBrief={setReferenceBrief}
            activePresetId={activePresetId}
            setActivePresetId={setActivePresetId}
            mode={mode}
            setMode={setMode}
            scopeMode={scopeMode}
            setScopeMode={setScopeMode}
            admin={admin}
          />
        )}
        {view === "analyzing" && (
          <AnalyzingStage
            file={file}
            phase={analysisPhase}
            progress={analysisProgress}
            error={analysisError}
            onCancel={resetUpload}
            deadline={scanDeadline}
            capMs={scanCapMs}
          />
        )}
        {view === "results" && (
          <ResultsStage
            file={file}
            videoUrl={videoUrl}
            videoRef={videoRef}
            seekFromExternal={seekFromExternal}
            videoDuration={videoDuration}
            setVideoDuration={setVideoDuration}
            issues={issues}
            filteredIssues={filteredIssues}
            activeFilter={activeFilter}
            setActiveFilter={setActiveFilter}
            activeTab={activeTab}
            setActiveTab={setActiveTab}
            currentTs={currentTs}
            setCurrentTs={setCurrentTs}
            selectedIssue={selectedIssue}
            seekToIssue={seekToIssue}
            navigateIssue={navigateIssue}
            mistakeCount={mistakeCount}
            reviewCount={reviewCount}
            styleCount={styleCount}
            doneCount={doneCount}
            overallScore={overallScore}
            onNewUpload={goDashboard}
            onExport={handleExport}
            onRecheck={recheckVideo}
            doneIds={doneIds}
            toggleDone={toggleDone}
            briefWasUsed={briefWasUsed}
            memory={memory}
            onLearnCorrect={learnCorrect}
            onAddMissed={addMissed}
            onUnlearn={unlearn}
            onFeedback={admin ? recordFeedback : null}
            musicRisk={musicRisk}
            audioLevels={audioLevels}
            admin={admin}
          />
        )}
        {view === "admin" && admin && (
          <AdminStage
            user={user}
            allScans={allScans}
            feedback={feedback}
            loading={dashLoading}
            onOpen={openScan}
            onBack={goDashboard}
            onRefresh={openAdmin}
            onClearFeedback={clearFeedbackLog}
            usage={usageLedger}
            onClearUsage={clearUsageLog}
            onSoftDelete={adminSoftDelete}
            onRestore={adminRestoreScan}
            onHardDelete={adminHardDelete}
          />
        )}
      </div>
      {showScanDone && view === "results" && (
        <ScanDoneModal
          clean={mistakeCount === 0}
          mistakes={mistakeCount}
          review={reviewCount}
          onClose={() => setShowScanDone(false)}
        />
      )}
    </div>
  );
}
