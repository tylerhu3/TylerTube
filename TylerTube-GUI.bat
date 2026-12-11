@echo off
setlocal
cd /d "%~dp0"
where pythonw >nul 2>&1
if %errorlevel%==0 (
    start "" pythonw "%~dp0scripts\tylertube_gui.py" %*
) else (
    start "" python "%~dp0scripts\tylertube_gui.py" %*
)
