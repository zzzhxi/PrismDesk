@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"

set "NODE_BIN="
if exist "%~dp0runtime\node.exe" (
  set "NODE_BIN=%~dp0runtime\node.exe"
) else (
  for /f "delims=" %%i in ('where node 2^>nul') do (
    if not defined NODE_BIN set "NODE_BIN=%%i"
  )
)

if not defined NODE_BIN (
  echo [PrismDesk] 未检测到 Node.js 20+。
  pause
  exit /b 1
)

"%NODE_BIN%" "%~dp0server.mjs"
pause
