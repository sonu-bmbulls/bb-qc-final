import { TT, ToolHeader, panel } from "./theme.jsx";

// Page for a downloadable Windows tool: big download button + install steps so
// simple a kid can follow them, each with a little drawing of what they'll see.

const css = `
@keyframes bbPulse { 0%,100% { box-shadow: 0 0 0 0 rgba(239,68,68,.75) } 50% { box-shadow: 0 0 0 7px rgba(239,68,68,0) } }
.bb-hl { animation: bbPulse 1.6s infinite; outline: 2.5px solid #ef4444; outline-offset: 2px; }
.bb-tap { position: absolute; font-size: 26px; filter: drop-shadow(0 2px 4px rgba(0,0,0,.5)); }
.bb-faq summary { cursor: pointer; list-style: none; font-weight: 700; font-size: 14.5px; padding: 14px 0; display: flex; justify-content: space-between; gap: 12px; }
.bb-faq summary::-webkit-details-marker { display: none; }
.bb-faq summary::after { content: "+"; color: #ef4444; font-size: 20px; line-height: 1; }
.bb-faq details[open] summary::after { content: "–"; }
.bb-dl:hover { transform: translateY(-2px); box-shadow: 0 10px 28px rgba(220,38,38,.5) !important; }
@media (max-width: 820px) { .bb-step { grid-template-columns: 1fr !important; } }
`;

// ── little drawings ──────────────────────────────────────────────────────────
const Screen = ({ children, light, style }) => (
  <div style={{ position: "relative", borderRadius: 12, border: `1px solid ${light ? "#d4d4d8" : TT.border}`, background: light ? "#f4f4f5" : "#141012", padding: 18, minHeight: 150, display: "flex", alignItems: "center", justifyContent: "center", color: light ? "#18181b" : "white", overflow: "hidden", ...style }}>
    {children}
  </div>
);

function MockDownload({ tool }) {
  return (
    <Screen>
      <div style={{ position: "relative" }}>
        <div className="bb-hl" style={{ padding: "13px 24px", borderRadius: 12, background: TT.gradient, fontWeight: 800, fontSize: 15 }}>⬇️ Download karo</div>
        <span className="bb-tap" style={{ right: -14, bottom: -26 }}>👆</span>
      </div>
      <span style={{ position: "absolute", bottom: 10, left: 14, fontSize: 11, color: TT.textDim }}>{tool.fileName}</span>
    </Screen>
  );
}

function MockBrowser({ tool }) {
  return (
    <Screen light style={{ alignItems: "flex-start", justifyContent: "flex-end" }}>
      <div style={{ width: 260, background: "white", borderRadius: 10, boxShadow: "0 6px 20px rgba(0,0,0,.18)", padding: 12, fontSize: 12 }}>
        <div style={{ fontWeight: 700, marginBottom: 10, display: "flex", justifyContent: "space-between" }}>Downloads <span style={{ color: "#a1a1aa" }}>⋯</span></div>
        <div className="bb-hl" style={{ display: "flex", gap: 10, alignItems: "center", padding: 8, borderRadius: 8, background: "#f4f4f5", position: "relative" }}>
          <img src={tool.image} alt="" style={{ width: 28, height: 28, borderRadius: 7 }} />
          <div style={{ minWidth: 0 }}>
            <div style={{ fontWeight: 700, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{tool.fileName}</div>
            <div style={{ color: "#2563eb", fontWeight: 600 }}>Open file</div>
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
        <span style={{ position: "absolute", right: 10, top: 8, fontSize: 11, fontWeight: 800, background: "white", color: "#0063b1", borderRadius: 20, padding: "1px 8px" }}>1</span>
      </div>
      <div style={{ ...box, display: "flex", justifyContent: "flex-end", gap: 8 }}>
        <span className="bb-hl" style={{ background: "white", color: "#0063b1", fontWeight: 700, padding: "5px 12px", borderRadius: 3 }}>Run anyway</span>
        <span style={{ border: "1px solid rgba(255,255,255,.6)", padding: "5px 12px", borderRadius: 3 }}>Don't run</span>
        <span style={{ position: "absolute", left: 10, top: 8, fontSize: 11, fontWeight: 800, background: "white", color: "#0063b1", borderRadius: 20, padding: "1px 8px" }}>2</span>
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
          <div><div style={{ fontWeight: 700, fontSize: 13 }}>{tool.appName} install karte hain</div><div style={{ color: "#71717a" }}>Bas "Next" dabao.</div></div>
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

function MockDesktop({ tool }) {
  return (
    <Screen style={{ background: "linear-gradient(135deg,#1e3a8a,#0f172a)" }}>
      <div className="bb-hl" style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 6, padding: "10px 12px", borderRadius: 8, background: "rgba(255,255,255,0.12)", position: "relative" }}>
        <img src={tool.image} alt="" style={{ width: 54, height: 54, borderRadius: 12 }} />
        <span style={{ fontSize: 12, fontWeight: 600, textShadow: "0 1px 3px rgba(0,0,0,.6)", textAlign: "center", maxWidth: 100 }}>{tool.appName}</span>
        <span className="bb-tap" style={{ right: -22, bottom: -8 }}>👆</span>
      </div>
      <span style={{ position: "absolute", top: 10, right: 14, fontSize: 11, fontWeight: 800, color: "#bfdbfe" }}>Double-click ×2</span>
    </Screen>
  );
}

// ── page ─────────────────────────────────────────────────────────────────────
function DownloadButton({ tool, big }) {
  return (
    <a
      className="bb-dl"
      href={tool.downloadUrl}
      download={tool.fileName}
      style={{
        display: "inline-flex", alignItems: "center", gap: 10, textDecoration: "none", color: "white",
        padding: big ? "18px 34px" : "13px 24px", borderRadius: 14, background: TT.gradient, fontWeight: 800,
        fontSize: big ? 18 : 15, boxShadow: "0 6px 20px rgba(220,38,38,.4)", transition: "all .15s",
      }}
    >
      ⬇️ Download karo <span style={{ fontWeight: 600, fontSize: big ? 13 : 12, opacity: 0.8 }}>({tool.fileSize})</span>
    </a>
  );
}

export default function DesktopToolPage({ tool, onBack }) {
  const steps = [
    { title: "Download button dabao", text: `Neeche wala laal "Download karo" button dabao. Ek file download hogi (${tool.fileSize}). Net ki speed ke hisaab se 1–3 minute lagenge.`, art: <MockDownload tool={tool} /> },
    { title: "Download hui file kholo", text: `Browser ke upar right side mein Downloads dikhega. "${tool.fileName}" par click karo. Agar browser poochhe "Keep?" toh "Keep" dabao.`, art: <MockBrowser tool={tool} /> },
    { title: "Neeli screen aaye toh — More info → Run anyway", text: `Kabhi kabhi Windows ek neeli (blue) screen dikhata hai. Ye normal hai, kyunki app hamari team ki banayi hui hai. Pehle "More info" dabao, phir "Run anyway". Neeli screen nahi aayi? Toh ye step chhod do.`, art: <MockSmartScreen /> },
    { title: "Next → Finish", text: `Install wali window khulegi. Bas "Next" dabao, phir "Finish". Koi password ya setting nahi chahiye. App khud khul jayega.`, art: <MockInstaller tool={tool} /> },
    { title: "Ho gaya! Desktop wale icon se kholo", text: `Ab Desktop par "${tool.appName}" ka icon hai. Jab bhi kaam ho, us par do baar click (double-click) karo. Install sirf ek hi baar karna hai.`, art: <MockDesktop tool={tool} /> },
  ];

  return (
    <div className="fade-in" style={{ paddingTop: 8, paddingBottom: 60, maxWidth: 1060, margin: "0 auto" }}>
      <style>{css}</style>
      <ToolHeader icon={tool.icon} title={tool.name} subtitle={tool.desc} onBack={onBack} />

      {/* hero */}
      <div style={{ ...panel, padding: 26, display: "flex", gap: 24, alignItems: "center", flexWrap: "wrap", background: "linear-gradient(135deg, rgba(220,38,38,0.10), rgba(255,255,255,0.02))", borderColor: TT.borderHot }}>
        <img src={tool.image} alt="" style={{ width: 92, height: 92, borderRadius: 22, boxShadow: "0 8px 24px rgba(220,38,38,.35)" }} />
        <div style={{ flex: 1, minWidth: 260 }}>
          <p style={{ fontSize: 20, fontWeight: 800 }}>Apne computer par install karo</p>
          <p style={{ color: TT.textMute, fontSize: 14, marginTop: 6, lineHeight: 1.6 }}>
            Ek baar install karo, phir Desktop ke icon se kabhi bhi kholo. Kaam aapke computer par hota hai, isliye website se kaafi tez.
          </p>
          <p style={{ color: TT.textDim, fontSize: 12.5, marginTop: 8 }}>✅ {tool.requirement}</p>
        </div>
        <DownloadButton tool={tool} big />
      </div>

      {/* features */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))", gap: 12, marginTop: 16 }}>
        {tool.features.map((f) => (
          <div key={f.title} style={{ ...panel, padding: 16, display: "flex", gap: 12 }}>
            <span style={{ fontSize: 22 }}>{f.icon}</span>
            <div><p style={{ fontWeight: 800, fontSize: 14 }}>{f.title}</p><p style={{ color: TT.textDim, fontSize: 12.5, marginTop: 3, lineHeight: 1.5 }}>{f.text}</p></div>
          </div>
        ))}
      </div>

      {/* install steps */}
      <h2 style={{ fontSize: 24, fontWeight: 800, margin: "40px 0 6px" }}>Install kaise karein? <span style={{ color: TT.redBright }}>5 aasaan steps</span></h2>
      <p style={{ color: TT.textDim, fontSize: 14, marginBottom: 18 }}>Har step ke saath photo hai. Jo <span style={{ color: TT.redBright, fontWeight: 700 }}>laal ghere</span> mein hai, bas wahi dabana hai.</p>
      <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        {steps.map((s, i) => (
          <div key={s.title} className="bb-step" style={{ ...panel, display: "grid", gridTemplateColumns: "1fr 360px", gap: 22, alignItems: "center" }}>
            <div style={{ display: "flex", gap: 16 }}>
              <div style={{ width: 46, height: 46, borderRadius: "50%", background: TT.gradient, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 20, fontWeight: 800, flexShrink: 0, boxShadow: "0 4px 12px rgba(220,38,38,.35)" }}>{i + 1}</div>
              <div>
                <p style={{ fontSize: 18, fontWeight: 800 }}>{s.title}</p>
                <p style={{ color: TT.textMute, fontSize: 14.5, marginTop: 8, lineHeight: 1.65 }}>{s.text}</p>
                {i === 0 && <div style={{ marginTop: 14 }}><DownloadButton tool={tool} /></div>}
              </div>
            </div>
            {s.art}
          </div>
        ))}
      </div>

      {/* usage */}
      <h2 style={{ fontSize: 24, fontWeight: 800, margin: "40px 0 16px" }}>Use kaise karein?</h2>
      <div style={{ ...panel, padding: 8 }}>
        {tool.usage.map((u, i) => (
          <div key={u.title} style={{ display: "flex", gap: 14, padding: "14px 14px", borderTop: i ? `1px solid ${TT.border}` : "none" }}>
            <div style={{ width: 30, height: 30, borderRadius: "50%", background: TT.redTint, border: `1px solid ${TT.borderHot}`, color: TT.redLight, display: "flex", alignItems: "center", justifyContent: "center", fontWeight: 800, fontSize: 14, flexShrink: 0 }}>{i + 1}</div>
            <div><p style={{ fontWeight: 800, fontSize: 15 }}>{u.title}</p><p style={{ color: TT.textMute, fontSize: 14, marginTop: 4, lineHeight: 1.6 }}>{u.text}</p></div>
          </div>
        ))}
      </div>

      {/* faq */}
      <h2 style={{ fontSize: 24, fontWeight: 800, margin: "40px 0 10px" }}>Koi problem?</h2>
      <div className="bb-faq" style={{ ...panel, padding: "4px 20px" }}>
        {tool.faq.map((f, i) => (
          <details key={f.q} style={{ borderTop: i ? `1px solid ${TT.border}` : "none" }}>
            <summary>{f.q}</summary>
            <p style={{ color: TT.textMute, fontSize: 14, lineHeight: 1.65, paddingBottom: 14 }}>{f.a}</p>
          </details>
        ))}
      </div>
      <p style={{ color: TT.textDim, fontSize: 13, marginTop: 16, textAlign: "center" }}>
        Phir bhi atak gaye? Screen ka screenshot lekar BB team ko bhejo.
      </p>
    </div>
  );
}
