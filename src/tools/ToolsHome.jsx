import { TT } from "./theme.jsx";
import { TOOLS } from "./registry.js";

// BB Studio home: every tool as a card. No login — anyone with the link can use it.
export default function ToolsHome({ onOpen }) {
  return (
    <div className="fade-in" style={{ paddingTop: 8, paddingBottom: 48 }}>
      <div style={{ marginBottom: 30, maxWidth: 720 }}>
        <h1 style={{ fontSize: 34, fontWeight: 800, letterSpacing: "-0.02em" }}>BB Studio</h1>
        <p style={{ color: TT.textMute, fontSize: 15, marginTop: 8, lineHeight: 1.6 }}>
          Editors ke saare tools ek jagah. <b style={{ color: "white" }}>Website par</b> wale tools yahin chalte hain.{" "}
          <b style={{ color: "white" }}>Windows app</b> wale tools ek baar download karke apne computer mein install karo — wo bahut fast chalte hain.
        </p>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(280px, 1fr))", gap: 16 }}>
        {TOOLS.map((t) => {
          const live = t.status === "live";
          const desktop = t.kind === "desktop";
          return (
            <button
              key={t.id}
              type="button"
              disabled={!live}
              onClick={() => live && onOpen(t)}
              onMouseEnter={(e) => { if (live) { e.currentTarget.style.borderColor = TT.borderHot; e.currentTarget.style.transform = "translateY(-2px)"; } }}
              onMouseLeave={(e) => { e.currentTarget.style.borderColor = TT.border; e.currentTarget.style.transform = "none"; }}
              style={{
                textAlign: "left", cursor: live ? "pointer" : "not-allowed", opacity: live ? 1 : 0.45,
                background: TT.panel, border: `1px solid ${TT.border}`, borderRadius: 16, padding: 20,
                display: "flex", flexDirection: "column", gap: 14, minHeight: 190, transition: "all 0.15s", color: "white",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                {t.image
                  ? <img src={t.image} alt="" style={{ width: 50, height: 50, borderRadius: 13 }} />
                  : <div style={{ width: 50, height: 50, borderRadius: 14, background: TT.redTint, border: `1px solid ${TT.borderHot}`, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 26 }}>{t.icon}</div>}
                <span style={{ fontSize: 10, fontWeight: 800, letterSpacing: "0.05em", padding: "4px 10px", borderRadius: 20, color: live ? (desktop ? "#93c5fd" : TT.redLight) : TT.textMute, background: live ? (desktop ? "rgba(59,130,246,0.1)" : TT.redTint) : "rgba(255,255,255,0.05)", border: `1px solid ${live ? (desktop ? "rgba(59,130,246,0.35)" : TT.borderHot) : TT.border}` }}>
                  {(live ? (desktop ? "🪟 " : "🌐 ") + t.badge : "Jald aa raha hai").toUpperCase()}
                </span>
              </div>
              <div>
                <p style={{ fontSize: 18, fontWeight: 800 }}>{t.name}</p>
                <p style={{ fontSize: 13.5, color: TT.textDim, marginTop: 6, lineHeight: 1.55 }}>{t.desc}</p>
              </div>
              {live && (
                <span style={{ marginTop: "auto", fontSize: 13, fontWeight: 800, color: TT.redBright }}>
                  {desktop ? "Download aur install karo →" : "Kholo →"}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
