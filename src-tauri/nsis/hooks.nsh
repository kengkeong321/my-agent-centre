; Installer hooks for the Tauri build (tauri.conf.json bundle.windows.nsis.installerHooks).
;
; The cut-over from the Electron build: electron-builder installed Claude Dev Tool per user or per machine
; under the uninstall key below (a UUID v5 of the appId com.bantu2u.claude-dev-tool). Before this installer
; writes its own files and shortcuts, that copy is removed silently. Its uninstaller keeps
; %APPDATA%\ClaudeDevTool (deleteAppDataOnUninstall is off), so config, sessions and the approvals bridge
; carry over to this build. Removing it first matters: both builds name their Start menu shortcut
; "Claude Dev Tool", and an uninstall that ran later would delete this build's shortcut.
;
; electron-updater starts the new installer with --updated and --force-run; for that update path the app
; is started again after the install, as electron-builder's own installer does.

!define CDT_ELECTRON_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\47d0359f-763f-5319-9f4e-f8b9fb8562f5"

!macro CDT_REMOVE_ELECTRON ROOT
  ReadRegStr $R0 ${ROOT} "${CDT_ELECTRON_KEY}" "QuietUninstallString"
  ${If} $R0 == ""
    ReadRegStr $R0 ${ROOT} "${CDT_ELECTRON_KEY}" "UninstallString"
    ${If} $R0 != ""
      StrCpy $R0 "$R0 /S"
    ${EndIf}
  ${EndIf}
  ${If} $R0 != ""
    DetailPrint "Removing the previous (Electron) build of Claude Dev Tool"
    ExecWait '$R0' $R1
    ; The uninstaller may hand off to a copy of itself in %TEMP%: wait for its key to go (at most 60 s).
    StrCpy $R2 0
    ${Do}
      ReadRegStr $R3 ${ROOT} "${CDT_ELECTRON_KEY}" "UninstallString"
      ${If} $R3 == ""
        ${Break}
      ${EndIf}
      IntOp $R2 $R2 + 1
      ${If} $R2 > 120
        DetailPrint "The previous build is still being removed; continuing"
        ${Break}
      ${EndIf}
      Sleep 500
    ${Loop}
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro CDT_REMOVE_ELECTRON HKCU
  !insertmacro CDT_REMOVE_ELECTRON HKLM
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "--force-run" $R1
  ${IfNot} ${Errors}
    Exec '"$INSTDIR\${MAINBINARYNAME}.exe"'
  ${EndIf}
!macroend
