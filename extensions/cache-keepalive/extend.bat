@echo off
setlocal
set "TIME_TO_KEEP=%~1"
if "%TIME_TO_KEEP%"=="" set "TIME_TO_KEEP=60"
node "%~dp0extend.mjs" %TIME_TO_KEEP%
set "RESULT=%ERRORLEVEL%"
if "%~1"=="" pause
exit /b %RESULT%
