; NSIS hooks for the Windows installer (tauri.conf.json bundle.windows.nsis.installerHooks).
!include FileFunc.nsh
!include LogicLib.nsh

; The installer runs as the user (installMode currentUser). A folder the user can't write (Program Files) is picked, or an
; older app runs an update there unelevated: the installer starts itself again with the "runas" verb, so Windows asks for
; admin then, passive (progress bar only) with the same folder and arguments, and quits. Once elevated it doesn't again.
!macro NSIS_HOOK_PREINSTALL
  ClearErrors
  FileOpen $0 "$INSTDIR\.write-test" w
  ${If} ${Errors}
    ${GetParameters} $1
    ClearErrors
    ${GetOptions} $1 "/ELEVATED" $2
    ${If} ${Errors}
      ClearErrors
      ; /D is last and unquoted, as NSIS reads it; /R opens the app after, as the user (RunAsUser), not elevated
      ExecShell "runas" "$EXEPATH" "$1 /P /R /ELEVATED /D=$INSTDIR"
      ${If} ${Errors}
        MessageBox MB_ICONSTOP|MB_OK "Installing in $INSTDIR needs administrator permission." /SD IDOK
        Abort
      ${EndIf}
      Quit
    ${EndIf}
  ${Else}
    FileClose $0
    Delete "$INSTDIR\.write-test"
  ${EndIf}
!macroend
