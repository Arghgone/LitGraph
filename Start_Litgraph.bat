@echo off
setlocal
cd /d "%~dp0"

if exist ".venv\Scripts\python.exe" (
    set "PY_EXE=.venv\Scripts\python.exe"
) else (
    set "PY_EXE=python"
)

"%PY_EXE%" launcher.py
if errorlevel 1 (
    echo.
    echo [LitGraph] Exited with an error. Press any key to close...
    pause >nul
)
endlocal
