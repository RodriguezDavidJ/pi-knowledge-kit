@echo off
setlocal
title PI System Knowledge Graph - Live
if exist "%~dp0..\.runtime\node.exe" (
  "%~dp0..\.runtime\node.exe" "%~dp0graph.mjs" live %*
) else (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0live.ps1" %*
)
set "rc=%ERRORLEVEL%"
if not "%rc%"=="0" (
  echo(%cmdcmdline%| find /i "/c" >nul && pause
)
exit /b %rc%
