// ═════════════════════════════════════════════════════════════════════════════
// TOOL REGISTRY — every card on the BB Studio home page.
//
// Two kinds of tools:
//   kind: "web"      runs right here on the website (QC Check)
//   kind: "desktop"  a Windows app the editor downloads once and runs on their
//                    own PC (fast — no uploading to a server). Its page shows the
//                    download button + kid-simple install steps (DesktopToolPage).
//
// To add a new desktop tool:
//   1. Build it under desktop/<tool>/ (copy desktop/yt-downloader as a template)
//      with its own GitHub Actions workflow publishing to release tag <tool>.
//   2. Add one entry below with kind "desktop", a download URL and its steps.
//   3. Done — the home card, the page and the #hash link come for free.
//
// status: "live" (clickable) | "soon" (greyed out "Coming soon" card)
// ═════════════════════════════════════════════════════════════════════════════

const RELEASES = "https://github.com/sonu-bmbulls/bb-qc-final/releases/download";

export const TOOLS = [
  {
    id: "qc",
    kind: "web",
    stage: "dashboard",
    name: "QC Check",
    icon: "🎬",
    desc: "Video upload karo — AI spelling, safe zone, audio aur music risk check karega.",
    badge: "Website par",
    status: "live",
  },
  {
    id: "yt-downloader",
    kind: "desktop",
    stage: "tool:yt-downloader",
    name: "YT Downloader",
    appName: "BB YT Downloader",
    icon: "📥",
    image: "/tools/yt-downloader.png",
    desc: "YouTube se 4K / 1080p video ya MP3. Sirf ek hissa (start–end time) bhi le sakte ho.",
    badge: "Windows app",
    status: "live",
    downloadUrl: `${RELEASES}/yt-downloader/BB-YT-Downloader-Setup.exe`,
    fileName: "BB-YT-Downloader-Setup.exe",
    fileSize: "≈ 160 MB",
    requirement: "Windows 10 ya Windows 11 wala computer / laptop",
    features: [
      { icon: "🎬", title: "4K tak video", text: "4K, 1080p ya 720p — jo chahiye wo chuno." },
      { icon: "🎵", title: "MP3 audio", text: "Sirf gaana ya awaaz chahiye? Ek click mein MP3." },
      { icon: "✂️", title: "Sirf ek hissa", text: "Start aur End time daalo, sirf utna hi download hoga." },
      { icon: "🎞️", title: "Premiere-ready", text: "File seedha Premiere Pro mein khulti hai, koi convert nahi." },
      { icon: "⚡", title: "Bahut fast", text: "Aapke apne computer par chalta hai, website se kaafi tez." },
      { icon: "🔄", title: "Khud update", text: "Har baar kholne par apna YouTube engine khud update karta hai." },
    ],
    usage: [
      { title: "Link copy karo", text: "YouTube par video kholo. Upar address bar mein link par click karke Ctrl + C dabao." },
      { title: "App mein paste karo", text: "BB YT Downloader kholo. Pehle dabbe mein click karke Ctrl + V dabao. Video ki photo aur naam aa jayega." },
      { title: "Video ya MP3 chuno", text: "Video chahiye toh 🎬 Video aur quality (4K / 1080p / 720p). Sirf awaaz chahiye toh 🎵 Sirf awaaz." },
      { title: "Sirf ek hissa? (zaroori nahi)", text: "'Mujhe sirf ek hissa chahiye' ON karo aur time likho, jaise Start 1:20 aur End 2:45." },
      { title: "Download dabao", text: "Bada laal button dabao. Ho jane par '📂 File dikhao' dabao, file wahi hogi." },
    ],
    faq: [
      { q: "Download hui file kahan milegi?", a: "Downloads folder ke andar 'BB Studio' naam ke folder mein. App mein 'Folder badlo' se apna folder bhi chun sakte ho." },
      { q: "Error aa raha hai / download nahi ho raha", a: "App band karo aur dobara kholo — kholte hi app apna YouTube engine khud update karta hai. Phir bhi na chale toh internet check karo, ya 10–15 minute baad try karo." },
      { q: "Browser bol raha hai 'file harmful ho sakti hai'", a: "Ye isliye kyunki app hamari team ki banayi hui hai, badi company ki nahi. Download ke paas 'Keep' / 'Rakhein' dabao. Chrome mein '...' par click karke 'Keep anyway'." },
      { q: "Antivirus ne file rok di", a: "Antivirus mein 'Allow' / 'Restore' chuno, ya BB team ko batao — hum help kar denge." },
      { q: "Mac par chalega?", a: "Abhi sirf Windows par. Mac wala version baad mein aayega." },
      { q: "Naya version kaise lein?", a: "Isi page se dobara download karke install kar do. Purana apne aap badal jayega, settings wahi rahengi." },
      { q: "Uninstall kaise karein?", a: "Windows Settings → Apps → 'BB YT Downloader' → Uninstall." },
    ],
  },
  {
    id: "mp3",
    kind: "desktop",
    stage: "tool:mp3",
    name: "MP3 Converter",
    icon: "🎵",
    desc: "Ek saath 20–25 video ya audio files ko MP3 mein badlo.",
    badge: "Windows app",
    status: "soon",
  },
];

export const TOOL_BY_STAGE = Object.fromEntries(TOOLS.map((t) => [t.stage, t]));
export const TOOL_BY_ID = Object.fromEntries(TOOLS.map((t) => [t.id, t]));
