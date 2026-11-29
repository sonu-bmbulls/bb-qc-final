// ═════════════════════════════════════════════════════════════════════════════
// TOOL REGISTRY — every card on the BB Studio home page.
//
// Two kinds of tools:
//   kind: "web"      runs right here on the website (QC Check)
//   kind: "desktop"  an app the editor downloads once and runs on their own
//                    computer (fast — nothing is uploaded to a server). Its page
//                    asks "Windows or Mac?" and shows the matching download and
//                    picture-by-picture install steps (DesktopToolPage).
//
// To add a new desktop tool:
//   1. Build it under desktop/<tool>/ (copy desktop/yt-downloader as a template)
//      with a GitHub Actions workflow that publishes to release tag <tool>.
//   2. Add one entry below with kind "desktop" and its `downloads`
//      (leave out `mac` or `windows` if that version doesn't exist yet).
//   3. Done — home card, page, Windows/Mac install steps and #hash link come free.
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
    desc: "Upload a video and AI checks spelling, safe zones, audio and music risk.",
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
    desc: "Download YouTube videos in 4K / 1080p or as MP3. You can also grab just one part (start–end time).",
    status: "live",
    downloads: {
      windows: {
        url: `${RELEASES}/yt-downloader/BB-YT-Downloader-Setup.exe`,
        fileName: "BB-YT-Downloader-Setup.exe",
        size: "≈ 160 MB",
        requirement: "Windows 10 or Windows 11",
      },
      mac: {
        url: `${RELEASES}/yt-downloader/BB-YT-Downloader-Mac.dmg`,
        fileName: "BB-YT-Downloader-Mac.dmg",
        size: "≈ 155 MB",
        requirement: "Mac with an Apple chip (M1, M2, M3, M4 or newer)",
      },
    },
    features: [
      { icon: "🎬", title: "Up to 4K video", text: "Pick 4K, 1080p or 720p." },
      { icon: "🎵", title: "MP3 audio", text: "Only need the sound? One click for an MP3." },
      { icon: "✂️", title: "Just one part", text: "Type a start and end time and only that part downloads." },
      { icon: "🎞️", title: "Premiere-ready", text: "Files open straight in Premiere Pro. No converting." },
      { icon: "⚡", title: "Really fast", text: "Runs on your own computer, much faster than a website." },
      { icon: "🔄", title: "Updates itself", text: "Every time you open it, it updates its YouTube engine." },
    ],
    usage: [
      { title: "Copy the link", text: "Open the video on YouTube. Click the link in the address bar at the top and copy it (Ctrl + C on Windows, Cmd + C on Mac)." },
      { title: "Paste it in the app", text: "Open BB YT Downloader. Click the first box and paste (Ctrl + V or Cmd + V). The video's picture and name will appear." },
      { title: "Pick Video or MP3", text: "Want the video? Choose 🎬 Video and a quality (4K / 1080p / 720p). Only the sound? Choose 🎵 Audio only." },
      { title: "Only one part? (optional)", text: "Turn on 'I only want a part' and type the times, for example Start 1:20 and End 2:45." },
      { title: "Click Download", text: "Click the big red button. When it says Done, click '📂 Show file' to see your file." },
    ],
    faq: [
      { q: "Where do my downloaded files go?", a: "Into a folder called 'BB Studio' inside your Downloads folder. You can pick a different folder in the app with 'Change folder'." },
      { q: "It shows an error / the download won't start", a: "Close the app and open it again — every time it opens, it updates its YouTube engine. Still not working? Check your internet, or try again in 10–15 minutes." },
      { q: "My browser says the file might be harmful", os: "windows", a: "That's because the app is made by our team, not a big company. Click 'Keep' next to the download. In Chrome, click '⋯' and then 'Keep anyway'." },
      { q: "My antivirus blocked the file", os: "windows", a: "Choose 'Allow' or 'Restore' in your antivirus, or tell the BB team and we'll help." },
      { q: "My Mac says the app can't be opened", os: "mac", a: "Open System Settings → Privacy & Security, scroll down and click 'Open Anyway' next to BB YT Downloader. You only need to do this once." },
      { q: "My Mac says the app is \"damaged\"", os: "mac", a: "It isn't really damaged — macOS says this about apps that aren't from the App Store. Ask the BB team, or open the Terminal app and run:  xattr -cr \"/Applications/BB YT Downloader.app\"  then open the app again." },
      { q: "Does it work on an Intel Mac?", os: "mac", a: "Not yet — only Macs with an Apple chip (M1 or newer). To check: click the Apple menu → About This Mac and look at 'Chip'. If it says Intel, tell the BB team." },
      { q: "How do I get a new version?", a: "Download it again from this page and install it the same way. The old version is replaced and your settings stay." },
      { q: "How do I uninstall it?", os: "windows", a: "Windows Settings → Apps → 'BB YT Downloader' → Uninstall." },
      { q: "How do I uninstall it?", os: "mac", a: "Open Applications and drag 'BB YT Downloader' to the Trash." },
    ],
  },
  {
    id: "mp3",
    kind: "desktop",
    stage: "tool:mp3",
    name: "MP3 Converter",
    icon: "🎵",
    desc: "Turn 20–25 video or audio files into MP3 at once.",
    status: "soon",
  },
];

export const TOOL_BY_STAGE = Object.fromEntries(TOOLS.map((t) => [t.stage, t]));
export const TOOL_BY_ID = Object.fromEntries(TOOLS.map((t) => [t.id, t]));
