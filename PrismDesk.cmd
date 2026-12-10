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
  echo 请先安装 Node.js 20.11+（https://nodejs.org/），或将绿色版 node.exe 放入当前目录的 runtime\node.exe。
  pause
  exit /b 1
)

set "NODE_MAJOR=0"
for /f "tokens=1 delims=." %%v in ('""%NODE_BIN%" -p process.versions.node"') do set "NODE_MAJOR=%%v"
if %NODE_MAJOR% LSS 20 (
  echo [PrismDesk] 当前 Node.js 版本过低，需要 20.11 及以上版本。
  pause
  exit /b 1
)

"%NODE_BIN%" "%~dp0desktop.mjs"
if errorlevel 1 (
  echo.
  echo [PrismDesk] 启动异常，请检查上方输出信息。
  pause
  exit /b 1
)
