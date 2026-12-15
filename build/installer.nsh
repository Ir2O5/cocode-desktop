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

; Close every process whose executable lives under $INSTDIR (CoCode itself,
; its Electron renderer/GPU helpers and engines installed in the app folder)
; and wait until they are gone. Processes started from elsewhere — the user's
; own codex/opencode — are never touched. CoCode.exe is also matched by image
; name as a fallback for processes whose executable path cannot be read
; without elevation. Script exit codes: 0 = install dir is free (or $INSTDIR
; is not a CoCode installation), 1 = something is still running after all
; attempts, anything else = PowerShell did not run (callers treat it as free
; so a missing PowerShell never blocks an install).

!macro cocodeWriteCloseScript
  Push $0
  FileOpen $0 "$PLUGINSDIR\cocode-close-install-dir.ps1" w
  FileWrite $0 'param([string]$$root)$\r$\n'
  FileWrite $0 '$$ErrorActionPreference = "SilentlyContinue"$\r$\n'
  FileWrite $0 'if ([string]::IsNullOrWhiteSpace($$root) -or -not ([IO.Path]::IsPathRooted($$root))) { exit 0 }$\r$\n'
  FileWrite $0 '$$root = [IO.Path]::GetFullPath($$root).TrimEnd("\") + "\"$\r$\n'
  FileWrite $0 'if ($$root -eq [IO.Path]::GetPathRoot($$root)) { exit 0 }$\r$\n'
  FileWrite $0 'if (-not (Test-Path -LiteralPath ($$root + "CoCode.exe") -PathType Leaf) -or -not (Test-Path -LiteralPath ($$root + "resources\app.asar") -PathType Leaf)) { exit 0 }$\r$\n'
  FileWrite $0 'function Get-CocodeTargetIds {$\r$\n'
  FileWrite $0 '  $$found = New-Object System.Collections.ArrayList$\r$\n'
  FileWrite $0 '  $$all = @(Get-CimInstance -ClassName Win32_Process -ErrorAction SilentlyContinue)$\r$\n'
  FileWrite $0 '  foreach ($$w in $$all) {$\r$\n'
  FileWrite $0 '    $$procId = [int]$$w.ProcessId$\r$\n'
  FileWrite $0 '    if ($$procId -eq $$PID) { continue }$\r$\n'
  FileWrite $0 '    $$exe = [string]$$w.ExecutablePath$\r$\n'
  FileWrite $0 '    if ($$exe -and $$exe.StartsWith($$root, [StringComparison]::OrdinalIgnoreCase)) {$\r$\n'
  FileWrite $0 '      [void]$$found.Add($$procId)$\r$\n'
  FileWrite $0 '    } elseif ([string]$$w.Name -ieq "CoCode.exe") {$\r$\n'
  FileWrite $0 '      [void]$$found.Add($$procId)$\r$\n'
  FileWrite $0 '    }$\r$\n'
  FileWrite $0 '  }$\r$\n'
  FileWrite $0 '  foreach ($$p in @(Get-Process -Name CoCode -ErrorAction SilentlyContinue)) {$\r$\n'
  FileWrite $0 '    if ($$p -and $$p.Id -ne $$PID) { [void]$$found.Add([int]$$p.Id) }$\r$\n'
  FileWrite $0 '  }$\r$\n'
  FileWrite $0 '  return @($$found | Sort-Object -Unique)$\r$\n'
  FileWrite $0 '}$\r$\n'
  FileWrite $0 'for ($$round = 0; $$round -lt 6; $$round++) {$\r$\n'
  FileWrite $0 '  $$ids = @(Get-CocodeTargetIds)$\r$\n'
  FileWrite $0 '  if ($$ids.Count -eq 0) { exit 0 }$\r$\n'
  FileWrite $0 '  foreach ($$procId in $$ids) {$\r$\n'
  FileWrite $0 '    try {$\r$\n'
  FileWrite $0 '      $$p = $$procId | Get-Process -ErrorAction SilentlyContinue$\r$\n'
  FileWrite $0 '      if ($$p -and $$p.MainWindowHandle -ne 0) { [void]$$p.CloseMainWindow() }$\r$\n'
  FileWrite $0 '    } catch {}$\r$\n'
  FileWrite $0 '  }$\r$\n'
  FileWrite $0 '  if ($$round -eq 0) { Start-Sleep -Milliseconds 700 }$\r$\n'
  FileWrite $0 '  foreach ($$procId in $$ids) {$\r$\n'
  FileWrite $0 '    try { Stop-Process -Id $$procId -Force -ErrorAction SilentlyContinue } catch {}$\r$\n'
  FileWrite $0 '  }$\r$\n'
  FileWrite $0 '  Start-Sleep -Milliseconds 350$\r$\n'
  FileWrite $0 '}$\r$\n'
  FileWrite $0 '$$left = @(Get-CocodeTargetIds)$\r$\n'
  FileWrite $0 'if ($$left.Count -eq 0) { exit 0 }$\r$\n'
  FileWrite $0 'Write-Output ("CoCode still running: " + ($$left -join ","))$\r$\n'
  FileWrite $0 'exit 1$\r$\n'
  FileClose $0
  Pop $0
!macroend

!macro cocodeRunCloseScript
  InitPluginsDir
  !insertmacro cocodeWriteCloseScript
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\cocode-close-install-dir.ps1" "$INSTDIR"'
  Pop $R1
!macroend

!macro cocodeCloseInstallDirProcesses
  Push $R1
  !insertmacro cocodeRunCloseScript
  Pop $R1
  Sleep 200
!macroend

; electron-builder calls CHECK_APP_RUNNING right before it uninstalls the old
; version and replaces the files (and from the uninstaller). The stock check
; kills twice and then shows "CoCode 无法关闭"; anything slow to release
; app.asar — a renderer/GPU helper, a bundled engine, an elevated CoCode — ends
; the upgrade halfway through. Use our close-and-wait loop instead, and only
; fall back to the retry/cancel dialog when a process really refuses to exit.
!macro customCheckAppRunning
  StrCpy $R2 0
  cocodeCheckLoop:
    !insertmacro cocodeRunCloseScript
    IntCmp $R1 1 0 cocodeCheckOk cocodeCheckOk
    IntOp $R2 $R2 + 1
    IntCmp $R2 2 cocodeCheckGiveUp cocodeCheckRetryLater cocodeCheckGiveUp
  cocodeCheckRetryLater:
    Sleep 1000
    Goto cocodeCheckLoop
  cocodeCheckGiveUp:
    DetailPrint "CoCode is still running; waiting for the user."
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY cocodeCheckRetry
    Quit
  cocodeCheckRetry:
    StrCpy $R2 0
    Goto cocodeCheckLoop
  cocodeCheckOk:
    Sleep 300
!macroend

!macro customInit
  Var /GLOBAL cocodeHadDesktopLink
  StrCpy $cocodeHadDesktopLink "0"
  ${If} ${FileExists} "$DESKTOP\${SHORTCUT_NAME}.lnk"
    StrCpy $cocodeHadDesktopLink "1"
  ${EndIf}

  ; Close CoCode as soon as the wizard opens. The final install directory is
  ; re-checked by customCheckAppRunning right before files are replaced, since
  ; the app may be started again while the user is still on a wizard page.
  !insertmacro cocodeCloseInstallDirProcesses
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
