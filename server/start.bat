@echo off
setlocal
title WebBridge Server
echo ========================================
echo   WebBridge - AI File Connector
echo ========================================
cd /d "%~dp0"

echo.
echo [1/3] Checking Node.js...
where node >nul 2>&1
if %ERRORLEVEL% neq 0 (
    echo ERROR: Node.js not found in PATH!
    echo Download from https://nodejs.org/
    pause
    exit /b 1
)
node --version

echo.
echo [2/3] Installing dependencies...
call npm install
if %ERRORLEVEL% neq 0 (
    echo ERROR: npm install failed!
    pause
    exit /b 1
)

echo.
echo [3/3] Starting server...
echo     Press Ctrl+C to stop.
echo ========================================

REM The server picks the workspace: argument, then saved, then the last VS Code folder
node server.js %*

echo.
echo Server stopped.
pause
endlocal