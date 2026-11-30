@echo off
REM MarketPilot for Windows: keeps the desk running and restarts it automatically
REM (after a crash, or after the daily 08:45 fresh-login restart). Close this window to stop.
title MarketPilot
cd /d "%~dp0"
where node >/dev/null 2>/dev/null || (echo Node.js is not installed. Get the LTS version from https://nodejs.org & pause & exit /b 1)
if not exist .env (echo No .env file yet. Run:  copy .env.example .env   then fill it in with Notepad. & pause & exit /b 1)
:loop
node src\main.js
echo.
echo MarketPilot stopped. Restarting in 10 seconds... (close this window to stop it)
timeout /t 10 /nobreak >nul
goto loop
