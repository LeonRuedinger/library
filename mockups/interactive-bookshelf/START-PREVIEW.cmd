@echo off
cd /d "%~dp0"
start "" powershell.exe -NoProfile -Command "Start-Sleep -Milliseconds 750; Start-Process 'http://localhost:8765/preview.html'"
python -m http.server 8765 --bind 127.0.0.1
