; The Electron versions were installed elsewhere under the GUID that
; electron-builder derives from the application id. Their data stays.
!macro NSIS_HOOK_PREINSTALL
  Push $0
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
