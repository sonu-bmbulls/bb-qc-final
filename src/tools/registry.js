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
        size: "≈ 105 MB",
        requirement: "Windows 10 or Windows 11",
      },
      mac: {
        url: `${RELEASES}/yt-downloader/BB-YT-Downloader-Mac.dmg`,
        fileName: "BB-YT-Downloader-Mac.dmg",
        size: "≈ 125 MB",
        requirement: "Mac with an Apple chip (M1, M2, M3, M4 or newer)",
      },
      macIntel: {
        url: `${RELEASES}/yt-downloader/BB-YT-Downloader-Mac-Intel.dmg`,
        fileName: "BB-YT-Downloader-Mac-Intel.dmg",
        size: "≈ 140 MB",
        requirement: "Mac with an Intel chip (macOS 13 or newer)",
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
      { q: "It shows an error / the download won't start", a: "Close the app and open it again — every time it opens, it updates its YouTube engine. Still not working? Check your internet and try again." },
      { q: "It says YouTube wants to check it's not a robot", a: "YouTube sometimes stops downloads from one internet connection for a while. Try a different connection (for example your phone's hotspot) or try again later. If it happens every day, tell the BB team." },
      { q: "It says Windows security is blocking the video tool", os: "windows", a: "Windows (Smart App Control) has stopped a part of the app from running, so downloads can't finish. First download the newest version from this page and install it again. If the message is still there, tell the BB team." },
      { q: "My browser says the file might be harmful", os: "windows", a: "That's because the app is made by our team, not a big company. Click 'Keep' next to the download. In Chrome, click '⋯' and then 'Keep anyway'." },
      { q: "My antivirus blocked the file", os: "windows", a: "Choose 'Allow' or 'Restore' in your antivirus, or tell the BB team and we'll help." },
      { q: "My Mac says the app can't be opened", os: "mac", a: "Open System Settings → Privacy & Security, scroll down and click 'Open Anyway' next to BB YT Downloader. You only need to do this once." },
      { q: "My Mac says the app is \"damaged\"", os: "mac", a: "It isn't really damaged — macOS says this about apps that aren't from the App Store. Ask the BB team, or open the Terminal app and run:  xattr -cr \"/Applications/BB YT Downloader.app\"  then open the app again." },
      { q: "Does it work on an Intel Mac?", os: "mac", a: "Yes. At the top of this page pick 'Mac (Intel)' and download that one. To check which Mac you have: click the Apple menu → About This Mac. 'Chip: Apple M1…' means pick 'Mac'. 'Processor: Intel' means pick 'Mac (Intel)'." },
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
    appName: "BB MP3 Converter",
    icon: "🎵",
    image: "/tools/mp3-converter.png",
    desc: "Turn any number of video or audio files into MP3 at once. No limit on how many.",
    status: "live",
    downloads: {
      windows: {
        url: `${RELEASES}/mp3-converter/BB-MP3-Converter-Setup.exe`,
        fileName: "BB-MP3-Converter-Setup.exe",
        size: "≈ 40 MB",
        requirement: "Windows 10 or Windows 11",
      },
      mac: {
        url: `${RELEASES}/mp3-converter/BB-MP3-Converter-Mac.dmg`,
        fileName: "BB-MP3-Converter-Mac.dmg",
        size: "≈ 45 MB",
        requirement: "Mac with an Apple chip (M1, M2, M3, M4 or newer)",
      },
      macIntel: {
        url: `${RELEASES}/mp3-converter/BB-MP3-Converter-Mac-Intel.dmg`,
        fileName: "BB-MP3-Converter-Mac-Intel.dmg",
        size: "≈ 50 MB",
        requirement: "Mac with an Intel chip (macOS 13 or newer)",
      },
    },
    features: [
      { icon: "♾️", title: "No limit", text: "Add 5 files or 500. It converts them all." },
      { icon: "📁", title: "Whole folders", text: "Pick a folder and it takes every video and audio file inside." },
      { icon: "⚡", title: "Several at once", text: "It works on many files at the same time, so big batches finish fast." },
      { icon: "🎚️", title: "Pick the quality", text: "320 kbps (best), 192 or 128 for smaller files." },
      { icon: "🛡️", title: "Never overwrites", text: "If an MP3 with that name is already there, the new one gets (2) in its name." },
      { icon: "🔒", title: "Stays on your computer", text: "Nothing is uploaded. Your files never leave your computer." },
    ],
    usage: [
      { title: "Add your files", text: "Open BB MP3 Converter. Click 'Add files' and pick the files (hold Ctrl on Windows or Cmd on Mac to pick many). Or click 'Add a whole folder'." },
      { title: "Pick the quality", text: "Leave it on 320 kbps for the best sound. Pick 192 or 128 only if you need smaller files." },
      { title: "Choose where the MP3s go", text: "They go into a folder called 'MP3' inside Downloads → BB Studio. Click 'Change folder' to pick another, or switch on 'Save each MP3 next to its original file'." },
      { title: "Click the big red button", text: "Click 'Turn files into MP3'. A bar shows how far it is. When it says Done, click '📂 Open the folder'." },
    ],
    faq: [
      { q: "Which files can I add?", a: "Almost any video or audio file: MP4, MOV, MKV, AVI, WEBM, MXF, WAV, M4A, AAC, FLAC and more. Files that are not video or audio are skipped." },
      { q: "One file says 'This file has no sound in it'", a: "That video really has no sound, so there is nothing to turn into an MP3. All your other files are still converted." },
      { q: "Where do my MP3 files go?", a: "Into Downloads → BB Studio → MP3, unless you picked another folder or switched on 'Save each MP3 next to its original file'." },
      { q: "Will it replace an MP3 I already have?", a: "No. If a file with the same name is already there, the new one is saved with (2) at the end of its name." },
      { q: "My browser says the file might be harmful", os: "windows", a: "That's because the app is made by our team, not a big company. Click 'Keep' next to the download. In Chrome, click '⋯' and then 'Keep anyway'." },
      { q: "It says Windows security is blocking the audio tool", os: "windows", a: "Windows (Smart App Control) has stopped a part of the app from running. Download the newest version from this page and install it again. If the message is still there, tell the BB team." },
      { q: "My Mac says the app can't be opened", os: "mac", a: "Open System Settings → Privacy & Security, scroll down and click 'Open Anyway' next to BB MP3 Converter. You only need to do this once." },
      { q: "My Mac says the app is \"damaged\"", os: "mac", a: "It isn't really damaged — macOS says this about apps that aren't from the App Store. Ask the BB team, or open the Terminal app and run:  xattr -cr \"/Applications/BB MP3 Converter.app\"  then open the app again." },
      { q: "How do I get a new version?", a: "Download it again from this page and install it the same way. The old version is replaced and your settings stay." },
      { q: "How do I uninstall it?", os: "windows", a: "Windows Settings → Apps → 'BB MP3 Converter' → Uninstall." },
      { q: "How do I uninstall it?", os: "mac", a: "Open Applications and drag 'BB MP3 Converter' to the Trash." },
    ],
  },
];

export const TOOL_BY_STAGE = Object.fromEntries(TOOLS.map((t) => [t.stage, t]));
export const TOOL_BY_ID = Object.fromEntries(TOOLS.map((t) => [t.id, t]));
