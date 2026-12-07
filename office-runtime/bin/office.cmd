@echo off
rem CoCode office tools; runs on the Electron binary bundled with the app.
setlocal
if "%CODEXAGENT_ELECTRON%"=="" (echo office: must be run inside CoCode 1>&2 & exit /b 1)
set "ELECTRON_RUN_AS_NODE=1"
"%CODEXAGENT_ELECTRON%" "%~dp0..\tools\office.cjs" %*
