@echo off
cd /d "%~dp0.."
node bench\break.mjs %*
pause
