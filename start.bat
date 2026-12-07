@echo off
cd /d "%~dp0"
start "" "http://127.0.0.1:3721"
node src/server.js
pause
