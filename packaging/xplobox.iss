; XploBox-Setup.exe (Inno Setup 6.3+):  iscc /DAppVersion=2.0.0 packaging\xplobox.iss
; Installs for the current Windows user only, so it needs no administrator rights.
; The program and this installer are not code-signed.
#ifndef AppVersion
  #error Pass the version: iscc /DAppVersion=x.y.z
#endif

[Setup]
AppId={{6B0F3B52-6D0B-4C1E-9E39-2B6C1D6E7A41}
AppName=XploBox
AppVersion={#AppVersion}
AppVerName=XploBox {#AppVersion}
AppPublisherURL=https://github.com/mubashiribstec/Mikrotik
VersionInfoVersion={#AppVersion}
VersionInfoDescription=XploBox Setup
PrivilegesRequired=lowest
DefaultDirName={localappdata}\Programs\XploBox
DisableProgramGroupPage=yes
DisableDirPage=auto
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
SetupIconFile=..\assets\windows\xplobox.ico
UninstallDisplayIcon={app}\XploBox.exe
UninstallDisplayName=XploBox
WizardStyle=modern
Compression=lzma2/max
SolidCompression=yes
CloseApplications=yes
RestartApplications=no
OutputDir=..\build
OutputBaseFilename=XploBox-Setup

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"
Name: "startup"; Description: "Start XploBox in the background when I sign in to Windows (no window, this computer only)"; Flags: unchecked

[Files]
Source: "..\build\XploBox.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\build\licenses.txt"; DestDir: "{app}"; Flags: ignoreversion

[InstallDelete]
; An upgrade where the box was unticked must also remove the old shortcut.
Type: files; Name: "{userstartup}\XploBox.lnk"; Tasks: not startup

[Icons]
Name: "{userprograms}\XploBox"; Filename: "{app}\XploBox.exe"; Comment: "Easy MikroTik Manager"
Name: "{userdesktop}\XploBox"; Filename: "{app}\XploBox.exe"; Comment: "Easy MikroTik Manager"; Tasks: desktopicon
Name: "{userstartup}\XploBox"; Filename: "{app}\XploBox.exe"; Parameters: "--no-browser"; Tasks: startup

[Run]
Filename: "{app}\XploBox.exe"; Description: "Open XploBox now"; Flags: nowait postinstall skipifsilent

[Code]
procedure StopXploBox();
var
  Code: Integer;
begin
  if FileExists(ExpandConstant('{app}\XploBox.exe')) then
    Exec(ExpandConstant('{app}\XploBox.exe'), '--stop', '', SW_HIDE, ewWaitUntilTerminated, Code);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  StopXploBox();
  Result := '';
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Data: String;
begin
  if CurUninstallStep = usUninstall then
    StopXploBox();
  if CurUninstallStep = usPostUninstall then
  begin
    Data := ExpandConstant('{userappdata}\XploBox');
    // A silent uninstall can't ask, so it keeps the settings.
    if DirExists(Data) and not UninstallSilent() then
      if MsgBox('Also delete your XploBox settings?' + #13#10#13#10 + Data + #13#10#13#10 +
                'This folder holds alert settings, your AI key (encrypted), the list of known routers, the activity log and saved copies of router settings. ' +
                'Your router is not changed. Choose No if you plan to install XploBox again.',
                mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES then
      begin
        DelTree(Data, True, True, True);
        // What the browser keeps for XploBox's window: theme, language, list of routers.
        DelTree(ExpandConstant('{localappdata}\XploBox'), True, True, True);
      end;
  end;
end;
