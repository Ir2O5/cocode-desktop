; CoCode NSIS additions (included by electron-builder's installer script).
;
; 1. Close a running CoCode before files are replaced — the in-app updater
;    launches this installer silently while the old app is still exiting.
; 2. Keep the desktop shortcut across an in-app update. The old uninstaller
;    may delete it (it does whenever it runs without --keep-shortcuts), and
;    electron-builder's installer never recreates a missing shortcut on an
;    `--updated` run, so users found their shortcut gone after updating. The
;    link is restored only if it existed before this installer started: a
;    shortcut the user deleted on purpose stays deleted.
; 3. After an in-app update (`--updated`), start CoCode again.

!macro customInit
  Var /GLOBAL cocodeHadDesktopLink
  StrCpy $cocodeHadDesktopLink "0"
  ${If} ${FileExists} "$DESKTOP\${SHORTCUT_NAME}.lnk"
    StrCpy $cocodeHadDesktopLink "1"
  ${EndIf}

  ; The update helper waits for the old PID to exit. First-time/manual installs
  ; still close CoCode, but must never kill another application's agent engines.
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "--updated" $R1
  ${If} ${Errors}
    nsExec::Exec 'taskkill /IM "CoCode.exe" /T'
    Sleep 1500
    nsExec::Exec 'taskkill /F /IM "CoCode.exe" /T'
    Sleep 500
  ${Else}
    ; An in-app update: the helper already waited for the main process, but a
    ; renderer, GPU or background-shell process can outlive it and keep
    ; app.asar mapped. Left alone, the installer schedules the replacement for
    ; the next boot, so the user has to shut the machine down to finish.
    nsExec::Exec 'taskkill /IM "CoCode.exe" /T'
    Sleep 800
    nsExec::Exec 'taskkill /F /IM "CoCode.exe" /T'
    Sleep 300
  ${EndIf}
!macroend

; Never wait for OK when electron-builder's old-uninstaller check fails in a silent update.
; Keep the upstream failure behavior; do not overwrite an app whose
; uninstaller failed to remove the old files.
!macro cocodeCheckOldUninstall
  ${If} ${Errors}
    DetailPrint "Uninstall was not successful. Not able to launch uninstaller!"
  ${ElseIf} $R0 != 0
    DetailPrint "Uninstall was not successful. Uninstaller error code: $R0."
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0" /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
!macroend

!macro customUnInstallCheck
  !insertmacro cocodeCheckOldUninstall
!macroend

!macro customUnInstallCheckCurrentUser
  !insertmacro cocodeCheckOldUninstall
!macroend

!macro customInstall
  ${If} $cocodeHadDesktopLink == "1"
  ${AndIfNot} ${FileExists} "$DESKTOP\${SHORTCUT_NAME}.lnk"
    CreateShortCut "$DESKTOP\${SHORTCUT_NAME}.lnk" "$INSTDIR\${PRODUCT_FILENAME}.exe" "" "$INSTDIR\${PRODUCT_FILENAME}.exe" 0 "" "" "${APP_DESCRIPTION}"
    ClearErrors
    WinShell::SetLnkAUMI "$DESKTOP\${SHORTCUT_NAME}.lnk" "${APP_ID}"
    System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
  ${EndIf}

  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "--updated" $R1
  ${IfNot} ${Errors}
    Exec '"$INSTDIR\CoCode.exe"'
  ${EndIf}
!macroend
