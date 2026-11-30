@echo off
REM MarketPilot for Windows: keeps the desk running and restarts it automatically
REM (after a crash, or after the daily 08:45 fresh-login restart). Close this window to stop.
title MarketPilot
cd /d "%~dp0"
set "NODE=node"
node -v >nul 2>nul
if errorlevel 1 set "NODE=%ProgramFiles%\nodejs\node.exe"
if not "%NODE%"=="node" if not exist "%NODE%" goto nonode
if not exist .env goto noenv
echo Using Node.js:
"%NODE%" -v
:loop
"%NODE%" src\main.js
echo.
echo MarketPilot stopped. Restarting in 10 seconds... (close this window to stop it)
timeout /t 10 /nobreak >nul
goto loop
:nonode
echo Node.js was not found. Install the LTS version from https://nodejs.org, then restart Windows.
pause
exit /b 1
:noenv
echo No .env file in %CD% - rename your filled-in .env.example to .env first.
pause
exit /b 1
