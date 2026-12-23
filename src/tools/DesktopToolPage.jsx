import { useState } from "react";
import { TT, ToolHeader, panel } from "./theme.jsx";

// Page for a downloadable desktop tool. Same layout for every tool:
//   1. "Which computer do you use?"  Windows | Mac (Apple chip) | Mac (Intel)   (auto-picked from the browser)
//   2. Download button for that computer
//   3. Picture-by-picture install steps for that computer
//   4. How to use it + FAQ

const css = `
@keyframes bbPulse { 0%,100% { box-shadow: 0 0 0 0 rgba(239,68,68,.75) } 50% { box-shadow: 0 0 0 7px rgba(239,68,68,0) } }
.bb-hl { animation: bbPulse 1.6s infinite; outline: 2.5px solid #ef4444; outline-offset: 2px; }
.bb-tap { position: absolute; font-size: 26px; filter: drop-shadow(0 2px 4px rgba(0,0,0,.5)); }
.bb-faq summary { cursor: pointer; list-style: none; font-weight: 700; font-size: 14.5px; padding: 14px 0; display: flex; justify-content: space-between; gap: 12px; }
.bb-faq summary::-webkit-details-marker { display: none; }
.bb-faq summary::after { content: "+"; color: #ef4444; font-size: 20px; line-height: 1; }
.bb-faq details[open] summary::after { content: "–"; }
.bb-dl:hover { transform: translateY(-2px); box-shadow: 0 10px 28px rgba(220,38,38,.5) !important; }
.bb-os:hover { border-color: rgba(220,38,38,0.5) !important; }
@media (max-width: 820px) { .bb-step { grid-template-columns: 1fr !important; } }
`;

const OS = {
  windows: { label: "Windows", icon: "🪟", sub: "Windows 10 or 11 laptop / PC" },
  mac: { label: "Mac", icon: "🍎", sub: "MacBook / iMac with Apple chip (M1 or newer)" },
  // Same install steps and FAQ as "mac" (family), different download file.
  macIntel: { label: "Mac (Intel)", icon: "🍏", sub: "Older MacBook / iMac with Intel chip", family: "mac" },
};
const familyOf = (os) => OS[os]?.family || os;

function detectOs() {
  try {
    const p = (navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || "").toLowerCase();
    return p.includes("mac") ? "mac" : "windows";
  } catch { return "windows"; }
}

// ── little drawings ──────────────────────────────────────────────────────────
const Screen = ({ children, light, style }) => (
  <div style={{ position: "relative", borderRadius: 12, border: `1px solid ${light ? "#d4d4d8" : TT.border}`, background: light ? "#f4f4f5" : "#141012", padding: 18, minHeight: 150, display: "flex", alignItems: "center", justifyContent: "center", color: light ? "#18181b" : "white", overflow: "hidden", ...style }}>
    {children}
  </div>
);
const Badge = ({ n, style }) => (
  <span style={{ position: "absolute", fontSize: 11, fontWeight: 800, background: "#ef4444", color: "white", borderRadius: 20, padding: "1px 8px", ...style }}>{n}</span>
);

function MockDownload({ dl }) {
  return (
    <Screen>
      <div style={{ position: "relative" }}>
        <div className="bb-hl" style={{ padding: "13px 24px", borderRadius: 12, background: TT.gradient, fontWeight: 800, fontSize: 15 }}>⬇️ Download</div>
        <span className="bb-tap" style={{ right: -14, bottom: -26 }}>👆</span>
      </div>
      <span style={{ position: "absolute", bottom: 10, left: 14, fontSize: 11, color: TT.textDim }}>{dl.fileName}</span>
    </Screen>
  );
}

function MockBrowser({ tool, dl, action }) {
  return (
    <Screen light style={{ alignItems: "flex-start", justifyContent: "flex-end" }}>
      <div style={{ width: 270, background: "white", borderRadius: 10, boxShadow: "0 6px 20px rgba(0,0,0,.18)", padding: 12, fontSize: 12 }}>
        <div style={{ fontWeight: 700, marginBottom: 10, display: "flex", justifyContent: "space-between" }}>Downloads <span style={{ color: "#a1a1aa" }}>⋯</span></div>
        <div className="bb-hl" style={{ display: "flex", gap: 10, alignItems: "center", padding: 8, borderRadius: 8, background: "#f4f4f5", position: "relative" }}>
          <img src={tool.image} alt="" style={{ width: 28, height: 28, borderRadius: 7 }} />
          <div style={{ minWidth: 0 }}>
            <div style={{ fontWeight: 700, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{dl.fileName}</div>
            <div style={{ color: "#2563eb", fontWeight: 600 }}>{action}</div>
          </div>
          <span className="bb-tap" style={{ right: 4, bottom: -22 }}>👆</span>
        </div>
      </div>
    </Screen>
  );
}

function MockSmartScreen() {
  const box = { width: "100%", background: "#0063b1", color: "white", borderRadius: 8, padding: "12px 14px", fontSize: 11.5, lineHeight: 1.45, position: "relative" };
  return (
    <Screen light style={{ flexDirection: "column", gap: 10, alignItems: "stretch" }}>
      <div style={box}>
        <div style={{ fontSize: 15, fontWeight: 600, marginBottom: 4 }}>Windows protected your PC</div>
        <div style={{ opacity: 0.9 }}>Microsoft Defender SmartScreen prevented an unrecognised app…</div>
        <span className="bb-hl" style={{ display: "inline-block", marginTop: 6, textDecoration: "underline", fontWeight: 700, borderRadius: 3, padding: "0 3px" }}>More info</span>
        <Badge n="1" style={{ right: 10, top: 8 }} />
      </div>
      <div style={{ ...box, display: "flex", justifyContent: "flex-end", gap: 8 }}>
        <span className="bb-hl" style={{ background: "white", color: "#0063b1", fontWeight: 700, padding: "5px 12px", borderRadius: 3 }}>Run anyway</span>
        <span style={{ border: "1px solid rgba(255,255,255,.6)", padding: "5px 12px", borderRadius: 3 }}>Don't run</span>
        <Badge n="2" style={{ left: 10, top: 8 }} />
      </div>
    </Screen>
  );
}

function MockInstaller({ tool }) {
  return (
    <Screen light>
      <div style={{ width: "100%", maxWidth: 330, background: "white", borderRadius: 8, boxShadow: "0 6px 20px rgba(0,0,0,.18)", fontSize: 12, overflow: "hidden" }}>
        <div style={{ background: "#e4e4e7", padding: "6px 10px", fontSize: 11, fontWeight: 600 }}>Setup - {tool.appName}</div>
        <div style={{ display: "flex", gap: 10, padding: 12, alignItems: "center" }}>
          <img src={tool.image} alt="" style={{ width: 36, height: 36, borderRadius: 8 }} />
          <div><div style={{ fontWeight: 700, fontSize: 13 }}>Install {tool.appName}</div><div style={{ color: "#71717a" }}>Just click "Next".</div></div>
        </div>
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, padding: "8px 12px 12px", position: "relative" }}>
          <span className="bb-hl" style={{ border: "1px solid #2563eb", background: "#2563eb", color: "white", padding: "4px 16px", borderRadius: 4, fontWeight: 700 }}>Next</span>
          <span style={{ border: "1px solid #d4d4d8", padding: "4px 12px", borderRadius: 4 }}>Cancel</span>
          <span className="bb-tap" style={{ right: 70, bottom: -14 }}>👆</span>
        </div>
      </div>
    </Screen>
  );
}

function MockWinDesktop({ tool }) {
  return (
    <Screen style={{ background: "linear-gradient(135deg,#1e3a8a,#0f172a)" }}>
      <div className="bb-hl" style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 6, padding: "10px 12px", borderRadius: 8, background: "rgba(255,255,255,0.12)", position: "relative" }}>
        <img src={tool.image} alt="" style={{ width: 54, height: 54, borderRadius: 12 }} />
        <span style={{ fontSize: 12, fontWeight: 600, textShadow: "0 1px 3px rgba(0,0,0,.6)", textAlign: "center", maxWidth: 100 }}>{tool.appName}</span>
        <span className="bb-tap" style={{ right: -22, bottom: -8 }}>👆</span>
      </div>
      <span style={{ position: "absolute", top: 10, right: 14, fontSize: 11, fontWeight: 800, color: "#bfdbfe" }}>Double-click</span>
    </Screen>
  );
}

// Mac drawings
const MacWin = ({ title, children, width = 330 }) => (
  <div style={{ width: "100%", maxWidth: width, background: "white", borderRadius: 10, boxShadow: "0 8px 24px rgba(0,0,0,.2)", overflow: "hidden", fontSize: 12 }}>
    <div style={{ background: "#ececec", padding: "7px 10px", display: "flex", alignItems: "center", gap: 6, borderBottom: "1px solid #ddd" }}>
      {["#ff5f57", "#febc2e", "#28c840"].map((c) => <span key={c} style={{ width: 10, height: 10, borderRadius: "50%", background: c }} />)}
      <span style={{ flex: 1, textAlign: "center", fontSize: 11, fontWeight: 600, color: "#555", marginRight: 30 }}>{title}</span>
    </div>
    {children}
  </div>
);

function MockMacDrag({ tool }) {
  return (
    <Screen light>
      <MacWin title={tool.appName}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-around", padding: "18px 10px", position: "relative" }}>
          <div className="bb-hl" style={{ textAlign: "center", padding: 6, borderRadius: 8, position: "relative" }}>
            <img src={tool.image} alt="" style={{ width: 50, height: 50, borderRadius: 11 }} />
            <div style={{ fontSize: 10.5, marginTop: 4, maxWidth: 90 }}>{tool.appName}</div>
            <span className="bb-tap" style={{ right: -14, bottom: -14 }}>👆</span>
          </div>
          <div style={{ fontSize: 30, color: "#ef4444", fontWeight: 800 }}>➜</div>
          <div style={{ textAlign: "center" }}>
            <div style={{ width: 54, height: 44, margin: "0 auto", borderRadius: 7, background: "linear-gradient(#5ab0f7,#2f86e0)", display: "flex", alignItems: "center", justifyContent: "center", color: "white", fontSize: 20 }}>A</div>
            <div style={{ fontSize: 10.5, marginTop: 6 }}>Applications</div>
          </div>
        </div>
        <div style={{ textAlign: "center", color: "#71717a", fontSize: 11, paddingBottom: 10 }}>Drag the icon onto the folder</div>
      </MacWin>
    </Screen>
  );
}

function MockMacAlert({ tool }) {
  return (
    <Screen light>
      <div style={{ width: 250, background: "#f6f6f6", borderRadius: 12, boxShadow: "0 8px 24px rgba(0,0,0,.22)", padding: 16, textAlign: "center", fontSize: 11.5 }}>
        <img src={tool.image} alt="" style={{ width: 40, height: 40, borderRadius: 9 }} />
        <div style={{ fontWeight: 700, fontSize: 12.5, margin: "8px 0 4px" }}>"{tool.appName}" Not Opened</div>
        <div style={{ color: "#52525b", lineHeight: 1.4 }}>Apple could not verify "{tool.appName}" is free of malware…</div>
        <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 12 }}>
          <span className="bb-hl" style={{ background: "#2563eb", color: "white", borderRadius: 6, padding: "5px 0", fontWeight: 700 }}>Done</span>
          <span style={{ background: "#e4e4e7", borderRadius: 6, padding: "5px 0", color: "#71717a", textDecoration: "line-through" }}>Move to Bin</span>
        </div>
      </div>
    </Screen>
  );
}

function MockMacSettings({ tool }) {
  return (
    <Screen light>
      <MacWin title="Privacy & Security" width={340}>
        <div style={{ display: "flex" }}>
          <div style={{ width: 92, background: "#f3f3f3", padding: "10px 8px", fontSize: 10.5, color: "#555", lineHeight: 2 }}>
            <div>General</div><div>Wi-Fi</div><div style={{ background: "#2563eb", color: "white", borderRadius: 5, padding: "0 5px" }}>Privacy &amp; Security</div>
          </div>
          <div style={{ flex: 1, padding: 12, position: "relative" }}>
            <div style={{ fontWeight: 700, fontSize: 11.5, marginBottom: 6 }}>Security</div>
            <div style={{ color: "#52525b", fontSize: 11, lineHeight: 1.4 }}>"{tool.appName}" was blocked to protect your Mac.</div>
            <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 10, position: "relative" }}>
              <span className="bb-hl" style={{ background: "white", border: "1px solid #d4d4d8", borderRadius: 6, padding: "4px 12px", fontWeight: 700 }}>Open Anyway</span>
              <span className="bb-tap" style={{ right: -6, bottom: -26 }}>👆</span>
            </div>
          </div>
        </div>
      </MacWin>
    </Screen>
  );
}

function MockMacDock({ tool }) {
  return (
    <Screen style={{ background: "linear-gradient(160deg,#7c3aed,#1e1b4b)", alignItems: "flex-end", paddingBottom: 14 }}>
      <div style={{ display: "flex", gap: 8, padding: "8px 12px", borderRadius: 18, background: "rgba(255,255,255,0.22)", position: "relative" }}>
        {["#60a5fa", "#34d399", "#fbbf24"].map((c) => <span key={c} style={{ width: 40, height: 40, borderRadius: 10, background: c, opacity: 0.85 }} />)}
        <span className="bb-hl" style={{ borderRadius: 10, display: "inline-flex" }}><img src={tool.image} alt="" style={{ width: 40, height: 40, borderRadius: 10 }} /></span>
        <span className="bb-tap" style={{ right: -6, top: -26 }}>👆</span>
      </div>
      <span style={{ position: "absolute", top: 12, left: 14, fontSize: 11, fontWeight: 800, color: "#e9d5ff" }}>Applications / Launchpad / Dock</span>
    </Screen>
  );
}

// ── install steps per computer ───────────────────────────────────────────────
function installSteps(os, tool, dl) {
  if (os === "mac") {
    return [
      { title: "Click Download", text: `Click the red "Download" button. A file downloads (${dl.size}). It takes 2–5 minutes depending on your internet.`, art: <MockDownload dl={dl} /> },
      { title: "Open the downloaded file", text: `Click the download in your browser, or open your Downloads folder and double-click "${dl.fileName}". A small window opens.`, art: <MockBrowser tool={tool} dl={dl} action="Open" /> },
      { title: "Drag the app into Applications", text: `In that window, drag the ${tool.appName} icon onto the Applications folder. That's the whole install.`, art: <MockMacDrag tool={tool} /> },
      { title: "Open it — your Mac will stop it the first time", text: `Open your Applications folder and double-click ${tool.appName}. Your Mac says it can't check the app. This is normal for apps made by our own team. Click "Done" — not "Move to Bin".`, art: <MockMacAlert tool={tool} /> },
      { title: "Allow it once in Settings", text: `Open System Settings (Apple menu → System Settings) → Privacy & Security. Scroll down and click "Open Anyway", then type your Mac password. You only ever do this once.`, art: <MockMacSettings tool={tool} /> },
      { title: "Done! Open it any time", text: `Open ${tool.appName} from Applications or Launchpad. Tip: right-click its icon in the Dock → Options → Keep in Dock. If your Mac asks to use your Downloads folder, click "Allow".`, art: <MockMacDock tool={tool} /> },
    ];
  }
  return [
    { title: "Click Download", text: `Click the red "Download" button. A file downloads (${dl.size}). It takes 2–5 minutes depending on your internet.`, art: <MockDownload dl={dl} /> },
    { title: "Open the downloaded file", text: `Your browser shows downloads at the top right. Click "${dl.fileName}". If the browser asks "Keep?", click "Keep".`, art: <MockBrowser tool={tool} dl={dl} action="Open file" /> },
    { title: "Blue screen? Click More info → Run anyway", text: `Sometimes Windows shows a blue warning screen. That's normal — the app is made by our own team, not a big company. Click "More info", then "Run anyway". No blue screen? Skip this step.`, art: <MockSmartScreen /> },
    { title: "Click Next → Finish", text: `The installer opens. Click "Next", then "Finish". No password or settings needed. The app opens by itself.`, art: <MockInstaller tool={tool} /> },
    { title: "Done! Open it from your Desktop", text: `There's now a "${tool.appName}" icon on your Desktop. Double-click it whenever you need it. You only install once.`, art: <MockWinDesktop tool={tool} /> },
  ];
}

// ── page ─────────────────────────────────────────────────────────────────────
function DownloadButton({ dl, os, big }) {
  return (
    <a
      className="bb-dl"
      href={dl.url}
      style={{
        display: "inline-flex", alignItems: "center", gap: 10, textDecoration: "none", color: "white",
        padding: big ? "18px 30px" : "13px 22px", borderRadius: 14, background: TT.gradient, fontWeight: 800,
        fontSize: big ? 18 : 15, boxShadow: "0 6px 20px rgba(220,38,38,.4)", transition: "all .15s", whiteSpace: "nowrap",
      }}
    >
      ⬇️ Download for {OS[os].label} <span style={{ fontWeight: 600, fontSize: big ? 13 : 12, opacity: 0.8 }}>({dl.size})</span>
    </a>
  );
}

export default function DesktopToolPage({ tool, onBack }) {
  const available = Object.keys(OS).filter((k) => tool.downloads?.[k]);
  const guess = detectOs();
  const [os, setOs] = useState(available.includes(guess) ? guess : available[0]);
  const dl = tool.downloads?.[os];
  const family = familyOf(os);
  const steps = dl ? installSteps(family, tool, dl) : [];
  const faq = (tool.faq || []).filter((f) => !f.os || f.os === family);

  return (
    <div className="fade-in" style={{ paddingTop: 8, paddingBottom: 60, maxWidth: 1060, margin: "0 auto" }}>
      <style>{css}</style>
      <ToolHeader icon={tool.icon} title={tool.name} subtitle={tool.desc} onBack={onBack} />

      {/* which computer? */}
      <div style={{ ...panel, padding: 22 }}>
        <p style={{ fontSize: 19, fontWeight: 800 }}>Which computer do you use?</p>
        <p style={{ color: TT.textDim, fontSize: 13, marginTop: 4 }}>We picked one for you. Click the other one if it's wrong.</p>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 12, marginTop: 14 }}>
          {Object.entries(OS).map(([k, o]) => {
            const has = available.includes(k);
            const on = k === os;
            return (
              <button
                key={k}
                className="bb-os"
                disabled={!has}
                onClick={() => has && setOs(k)}
                style={{
                  display: "flex", alignItems: "center", gap: 14, padding: "16px 18px", borderRadius: 14, textAlign: "left",
                  cursor: has ? "pointer" : "not-allowed", opacity: has ? 1 : 0.45, color: "white",
                  background: on ? TT.redTint : "rgba(255,255,255,0.03)", border: `2px solid ${on ? TT.redBright : TT.border}`,
                }}
              >
                <span style={{ fontSize: 30 }}>{o.icon}</span>
                <span style={{ flex: 1 }}>
                  <span style={{ display: "block", fontSize: 17, fontWeight: 800 }}>{o.label}</span>
                  <span style={{ display: "block", fontSize: 12.5, color: TT.textDim, marginTop: 2 }}>{has ? o.sub : "Coming soon"}</span>
                </span>
                {on && <span style={{ fontSize: 18, color: TT.redBright }}>✔</span>}
              </button>
            );
          })}
        </div>
        {family === "mac" && available.includes("macIntel") && (
          <p style={{ color: TT.textDim, fontSize: 12.5, marginTop: 12, lineHeight: 1.6 }}>
            Not sure which Mac you have? Click the Apple menu (top-left corner) → <b>About This Mac</b>. If it says <b>Chip: Apple M1</b> (or M2, M3, M4…) pick <b>Mac</b>. If it says <b>Processor: Intel</b> pick <b>Mac (Intel)</b>.
          </p>
        )}
      </div>

      {/* hero */}
      {dl && (
        <div style={{ ...panel, marginTop: 14, padding: 24, display: "flex", gap: 22, alignItems: "center", flexWrap: "wrap", background: "linear-gradient(135deg, rgba(220,38,38,0.10), rgba(255,255,255,0.02))", borderColor: TT.borderHot }}>
          <img src={tool.image} alt="" style={{ width: 84, height: 84, borderRadius: 20, boxShadow: "0 8px 24px rgba(220,38,38,.35)" }} />
          <div style={{ flex: 1, minWidth: 240 }}>
            <p style={{ fontSize: 20, fontWeight: 800 }}>Install it on your {OS[os].label}</p>
            <p style={{ color: TT.textMute, fontSize: 14, marginTop: 6, lineHeight: 1.6 }}>
              Install once, then open it any time. It runs on your own computer, so it's much faster than a website.
            </p>
            <p style={{ color: TT.textDim, fontSize: 12.5, marginTop: 8 }}>✅ Works on: {dl.requirement}</p>
          </div>
          <DownloadButton dl={dl} os={os} big />
        </div>
      )}

      {/* features */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))", gap: 12, marginTop: 14 }}>
        {(tool.features || []).map((f) => (
          <div key={f.title} style={{ ...panel, padding: 16, display: "flex", gap: 12 }}>
            <span style={{ fontSize: 22 }}>{f.icon}</span>
            <div><p style={{ fontWeight: 800, fontSize: 14 }}>{f.title}</p><p style={{ color: TT.textDim, fontSize: 12.5, marginTop: 3, lineHeight: 1.5 }}>{f.text}</p></div>
          </div>
        ))}
      </div>

      {/* install steps */}
      {dl && (
        <>
          <h2 style={{ fontSize: 24, fontWeight: 800, margin: "40px 0 6px" }}>
            How to install on {OS[os].label} <span style={{ color: TT.redBright }}>— {steps.length} easy steps</span>
          </h2>
          <p style={{ color: TT.textDim, fontSize: 14, marginBottom: 18 }}>Every step has a picture. Just click whatever is inside the <span style={{ color: TT.redBright, fontWeight: 700 }}>red box</span>.</p>
          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            {steps.map((s, i) => (
              <div key={s.title} className="bb-step" style={{ ...panel, display: "grid", gridTemplateColumns: "1fr 360px", gap: 22, alignItems: "center" }}>
                <div style={{ display: "flex", gap: 16 }}>
                  <div style={{ width: 46, height: 46, borderRadius: "50%", background: TT.gradient, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 20, fontWeight: 800, flexShrink: 0, boxShadow: "0 4px 12px rgba(220,38,38,.35)" }}>{i + 1}</div>
                  <div>
                    <p style={{ fontSize: 18, fontWeight: 800 }}>{s.title}</p>
                    <p style={{ color: TT.textMute, fontSize: 14.5, marginTop: 8, lineHeight: 1.65 }}>{s.text}</p>
                    {i === 0 && <div style={{ marginTop: 14 }}><DownloadButton dl={dl} os={os} /></div>}
                  </div>
                </div>
                {s.art}
              </div>
            ))}
          </div>
        </>
      )}

      {/* usage */}
      <h2 style={{ fontSize: 24, fontWeight: 800, margin: "40px 0 16px" }}>How to use it</h2>
      <div style={{ ...panel, padding: 8 }}>
        {(tool.usage || []).map((u, i) => (
          <div key={u.title} style={{ display: "flex", gap: 14, padding: "14px 14px", borderTop: i ? `1px solid ${TT.border}` : "none" }}>
            <div style={{ width: 30, height: 30, borderRadius: "50%", background: TT.redTint, border: `1px solid ${TT.borderHot}`, color: TT.redLight, display: "flex", alignItems: "center", justifyContent: "center", fontWeight: 800, fontSize: 14, flexShrink: 0 }}>{i + 1}</div>
            <div><p style={{ fontWeight: 800, fontSize: 15 }}>{u.title}</p><p style={{ color: TT.textMute, fontSize: 14, marginTop: 4, lineHeight: 1.6 }}>{u.text}</p></div>
          </div>
        ))}
      </div>

      {/* faq */}
      <h2 style={{ fontSize: 24, fontWeight: 800, margin: "40px 0 10px" }}>Having a problem?</h2>
      <div className="bb-faq" style={{ ...panel, padding: "4px 20px" }}>
        {faq.map((f, i) => (
          <details key={f.q + (f.os || "")} style={{ borderTop: i ? `1px solid ${TT.border}` : "none" }}>
            <summary>{f.q}</summary>
            <p style={{ color: TT.textMute, fontSize: 14, lineHeight: 1.65, paddingBottom: 14 }}>{f.a}</p>
          </details>
        ))}
      </div>
      <p style={{ color: TT.textDim, fontSize: 13, marginTop: 16, textAlign: "center" }}>
        Still stuck? Take a screenshot of your screen and send it to the BB team.
      </p>
    </div>
  );
}
