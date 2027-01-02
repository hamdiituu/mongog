; The installer shows the privacy policy on its license page.
!define MUI_LICENSEPAGE_TEXT_TOP "This is the privacy policy of MongoG. Press Page Down to see the rest."
!define MUI_LICENSEPAGE_TEXT_BOTTOM "MongoG asks about the installation ID when the installation starts."
!define MUI_LICENSEPAGE_BUTTON "Next >"

; The Electron versions were installed elsewhere under the GUID that
; electron-builder derives from the application id. Their data stays.
!macro NSIS_HOOK_PREINSTALL
  Push $0
  ; The app reads this file at its next start (src-tauri/src/update.rs).
  ${If} $PassiveMode <> 1
  ${AndIf} ${Cmd} `MessageBox MB_YESNO|MB_ICONQUESTION "May MongoG send a random installation ID to mongog.com when it checks for updates? It is used to count installations.$\r$\n$\r$\nYou can change this later in Settings." /SD IDYES IDNO`
    CreateDirectory "$APPDATA\MongoG"
    FileOpen $0 "$APPDATA\MongoG\no-installation-id" w
    FileClose $0
  ${EndIf}
  ReadRegStr $0 HKCU "Software\43939119-0517-562b-9217-b4be0765ab86" "InstallLocation"
  ${If} $0 != ""
  ${AndIf} ${FileExists} "$0\Uninstall MongoG.exe"
    DetailPrint "Removing the previous version of MongoG..."
    ExecWait '"$0\Uninstall MongoG.exe" /S /KEEP_APP_DATA /currentuser _?=$0'
    Delete "$0\Uninstall MongoG.exe"
    RMDir "$0"
  ${EndIf}
  Pop $0
!macroend
