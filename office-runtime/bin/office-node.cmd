@echo off
rem Run a Node.js script with the bundled office libraries on the module path.
setlocal
if "%CODEXAGENT_ELECTRON%"=="" (echo office-node: must be run inside CoCode 1>&2 & exit /b 1)
set "NODE_PATH=%~dp0..\node_modules"
set "ELECTRON_RUN_AS_NODE=1"
"%CODEXAGENT_ELECTRON%" %*
