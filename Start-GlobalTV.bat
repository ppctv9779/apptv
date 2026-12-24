@echo off
title Global TV Web App
cd /d "%~dp0"
start "" http://localhost:8090
python server.py
pause
