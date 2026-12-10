@echo off
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0live.ps1" %*
set "rc=%ERRORLEVEL%"
if not "%rc%"=="0" (
  echo %cmdcmdline% | find /i "/c" >nul && pause
)
exit /b %rc%
