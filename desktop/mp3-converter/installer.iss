; Inno Setup script - builds BB-MP3-Converter-Setup.exe
; Built automatically by .github/workflows/mp3-converter.yml (needs /DAppVersion=x.y.z)

#ifndef AppVersion
  #define AppVersion "1.0.0"
#endif
#define AppName "BB MP3 Converter"
#define AppExe "BB MP3 Converter.exe"

[Setup]
AppId={{6E1B7A52-3C0B-4F7E-9C11-BB57D10D0002}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher=BB Studio
; Per-user install: no admin password / UAC prompt.
PrivilegesRequired=lowest
DefaultDirName={localappdata}\Programs\{#AppName}
DisableDirPage=yes
DisableProgramGroupPage=yes
DisableReadyPage=yes
DisableWelcomePage=no
OutputDir=output
OutputBaseFilename=BB-MP3-Converter-Setup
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
WelcomeLabel1=Install BB MP3 Converter
WelcomeLabel2=Just click "Next". It takes about a minute.%n%nWhen it's done, you'll find the BB icon on your Desktop.
FinishedHeadingLabel=All done!
FinishedLabel=BB MP3 Converter is installed.%n%nDouble-click the "BB MP3 Converter" icon on your Desktop to open it any time.
ClickFinish=Now click "Finish".

[Files]
Source: "dist\{#AppName}\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion

[Icons]
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExe}"
Name: "{autoprograms}\BB Studio\{#AppName}"; Filename: "{app}\{#AppExe}"

[Run]
Filename: "{app}\{#AppExe}"; Description: "Open it now"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
Type: filesandordirs; Name: "{app}"
