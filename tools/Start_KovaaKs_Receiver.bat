@echo off
setlocal
rem Starts the standalone KovaaK's receiver on loopback (127.0.0.1:18972).
rem For a player PC on the local network see README.md
rem and set AIMTRACKER_RECEIVER_HOST explicitly behind a firewall and TLS proxy.
for %%I in ("%~dp0..") do set "ROOT=%%~fI"
set "PYTHON=%ROOT%\.venv\Scripts\python.exe"
if not exist "%PYTHON%" (
  echo No se encontro %PYTHON%. Instala las dependencias de Python. Install the Python dependencies.
  exit /b 1
)
cd /d "%ROOT%"
set "PYTHONPATH=%ROOT%\src"
"%PYTHON%" -m aimtracker.mechanical_receiver
