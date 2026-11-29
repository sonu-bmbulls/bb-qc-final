; Inno Setup script - builds BB-YT-Downloader-Setup.exe
; Built automatically by .github/workflows/yt-downloader.yml (needs /DAppVersion=x.y.z)

#ifndef AppVersion
  #define AppVersion "1.0.0"
#endif
#define AppName "BB YT Downloader"
#define AppExe "BB YT Downloader.exe"

[Setup]
AppId={{6E1B7A52-3C0B-4F7E-9C11-BB57D10D0001}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher=BB Studio
; Per-user install: no admin password / UAC prompt, and the app can
; update its own YouTube engine (yt-dlp) without special permissions.
PrivilegesRequired=lowest
DefaultDirName={localappdata}\Programs\{#AppName}
DisableDirPage=yes
DisableProgramGroupPage=yes
DisableReadyPage=yes
DisableWelcomePage=no
OutputDir=output
OutputBaseFilename=BB-YT-Downloader-Setup
SetupIconFile=icon.ico
UninstallDisplayIcon={app}\{#AppExe}
UninstallDisplayName={#AppName}
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
CloseApplications=force
RestartApplications=no
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Messages]
WelcomeLabel1=BB YT Downloader install karte hain
WelcomeLabel2=Bas "Next" dabao. Ek minute mein ho jayega.%n%nInstall ke baad Desktop par BB ka icon aa jayega.
FinishedHeadingLabel=Ho gaya!
FinishedLabel=BB YT Downloader install ho gaya.%n%nDesktop par "BB YT Downloader" icon par double-click karke kabhi bhi kholo.
ClickFinish=Ab "Finish" dabao.

[Files]
Source: "dist\{#AppName}\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion

[Icons]
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExe}"
Name: "{autoprograms}\BB Studio\{#AppName}"; Filename: "{app}\{#AppExe}"

[Run]
Filename: "{app}\{#AppExe}"; Description: "Abhi kholo"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
Type: filesandordirs; Name: "{app}"
