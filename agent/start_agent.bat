@echo off
rem Start the agent without a console window. Look for the icon in the tray near the clock.
cd /d "%~dp0"
start "" pythonw agent.py
