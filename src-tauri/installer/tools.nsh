; The tools page and the tool installs of DevTool-Setup.exe (tauri.conf.json bundle.windows.nsis.installerHooks).
;
; The page comes right before the files are copied: what else gets installed, the Android SDK licence notice and
; one box, VS Code, off by default. After the copy, the app itself installs the tools: dev-tool.exe
; --setup-tools (crates/dt-setup), whose output shows in the setup's details.
;
; Updates (/UPDATE), passive (/P) and silent (/S) runs skip both: installed copies update themselves with this
; same setup, and that must never install tools.
;
; Tauri includes this file before its own pages and variables. So the page goes in by wrapping Modern UI's
; MUI_PAGE_INSTFILES, which its template inserts once, after everything used here is declared.

Var ToolsVsCode
Var ToolsVsCodeBox

!macroundef MUI_PAGE_INSTFILES
!macro MUI_PAGE_INSTFILES
  Page custom ToolsPage ToolsPageLeave

  !verbose push
  !verbose ${MUI_VERBOSE}
  !insertmacro MUI_PAGE_INIT
  !insertmacro MUI_PAGEDECLARATION_INSTFILES
  !verbose pop

  Function ToolsPage
    ${If} $PassiveMode = 1
    ${OrIf} $UpdateMode = 1
      Abort
    ${EndIf}
    !insertmacro MUI_HEADER_TEXT "Tools" "Setup also installs what Dev Tool works with."
    nsDialogs::Create 1018
    Pop $0
    ${If} $0 == error
      Abort
    ${EndIf}
    ${NSD_CreateLabel} 0 0 100% 20u "These are downloaded and installed for you. Anything this PC already has is left as it is."
    Pop $0
    ${NSD_CreateLabel} 8u 26u 95% 20u "Claude Code, Codex, Git, Node.js, Python, Java, Flutter, Android SDK, scrcpy"
    Pop $0
    ${NSD_CreateLabel} 0 50u 100% 10u "About 3 GB to download, 6 GB on disk."
    Pop $0
    ${NSD_CreateCheckbox} 0 70u 100% 12u "Also install Visual Studio Code (optional, 260 MB)"
    Pop $ToolsVsCodeBox
    ${NSD_SetState} $ToolsVsCodeBox $ToolsVsCode
    ${NSD_CreateLabel} 0 98u 100% 10u "By choosing Install you accept the Android SDK License Agreement."
    Pop $0
    ${NSD_CreateLink} 0 110u 100% 10u "Read the Android SDK License Agreement"
    Pop $0
    ${NSD_OnClick} $0 ToolsLicence
    nsDialogs::Show
  FunctionEnd

  Function ToolsPageLeave
    ${NSD_GetState} $ToolsVsCodeBox $ToolsVsCode
  FunctionEnd

  Function ToolsLicence
    Pop $0
    ExecShell "open" "https://developer.android.com/studio/terms"
  FunctionEnd
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ${IfNot} ${Silent}
  ${AndIf} $PassiveMode <> 1
  ${AndIf} $UpdateMode <> 1
    SetDetailsView show
    DetailPrint "Installing the tools. This can take a while; keep this window open."
    StrCpy $1 ""
    ${If} $ToolsVsCode = ${BST_CHECKED}
      StrCpy $1 " --vscode"
    ${EndIf}
    nsExec::ExecToLog '"$INSTDIR\${MAINBINARYNAME}.exe" --setup-tools$1'
    Pop $0
    ${If} $0 != 0
      MessageBox MB_OK|MB_ICONINFORMATION "Dev Tool is installed, but some tools are not. The details list says which and why.$\r$\n$\r$\nRun this setup again to retry: it installs only what is missing."
    ${EndIf}
  ${EndIf}
!macroend
