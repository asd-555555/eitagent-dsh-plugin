@echo off
rem ASCII-only launcher: cmd.exe parses this file in the OEM code page, so any
rem non-ASCII text here would break on a Chinese Windows. All messages live in
rem setup.ps1, which PowerShell reads as UTF-8.
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup.ps1" %*
exit /b %ERRORLEVEL%
