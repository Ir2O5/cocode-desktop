@echo off
if "%CODEXAGENT_ELECTRON%"=="" (echo cocode-msg: run this inside CoCode 1>&2 & exit /b 1)
set ELECTRON_RUN_AS_NODE=1
"%CODEXAGENT_ELECTRON%" "%~dp0..\lib\agent-msg.cjs" %*
