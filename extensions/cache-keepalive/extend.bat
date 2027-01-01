@echo off
setlocal
if "%~1"=="" (node "%~dp0extend.mjs" 60) else node "%~dp0extend.mjs" %*
set "RESULT=%ERRORLEVEL%"
if "%~1"=="" pause
exit /b %RESULT%
