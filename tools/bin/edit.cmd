@echo off
if "%CODEXAGENT_ELECTRON%"=="" (echo edit: run this inside CoCode 1>&2 & exit /b 1)
set ELECTRON_RUN_AS_NODE=1
"%CODEXAGENT_ELECTRON%" "%~dp0..\lib\edit.cjs" %*
