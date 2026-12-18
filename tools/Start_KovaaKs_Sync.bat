@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "PYTHON=%~dp0..\.venv\Scripts\python.exe"
if not exist "%PYTHON%" (
  echo Install the Python dependencies first. Instala las dependencias de Python.
  pause
  exit /b 1
)
if "%~1"=="" (
  "%PYTHON%" "%~dp0kovaaks_sync_gui.py"
) else (
  "%PYTHON%" "%~dp0kovaaks_sync_client.py" %*
)
exit /b %ERRORLEVEL%
