@echo off
rem Double-click to start Bunker and open it in your browser.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0bunker.ps1" open
if errorlevel 1 pause
