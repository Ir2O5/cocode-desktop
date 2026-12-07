@echo off
if "%CODEXAGENT_ELECTRON%"=="" (echo ocr: run this inside CoCode & exit /b 1)
set ELECTRON_RUN_AS_NODE=1
"%CODEXAGENT_ELECTRON%" "%~dp0..\lib\ocr.cjs" %*
