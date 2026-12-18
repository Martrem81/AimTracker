@echo off
setlocal EnableExtensions DisableDelayedExpansion
cd /d "%~dp0" || exit /b 1
set "PYTHONNOUSERSITE=1"
set "PYTHONDONTWRITEBYTECODE=1"
if not exist .venv\Scripts\python.exe (
  echo First setup requires Python 3.12, Node 24 and Internet.
  echo La instalacion inicial requiere Python 3.12, Node 24 e Internet.
  python -m venv .venv || goto failed
)
.venv\Scripts\python.exe -c "import fastapi,uvicorn,tzdata" >nul 2>&1 || (
  .venv\Scripts\python.exe -m pip install --only-binary=:all: --require-hashes -r requirements.txt || goto failed
)
if not exist web\index.html (
  call npm ci --prefix frontend --no-audit --no-fund || goto failed
  call npm run build --prefix frontend || goto failed
)
.venv\Scripts\python.exe -I -B launch.py
if not errorlevel 1 exit /b 0
:failed
echo Check prerequisites, files and port 18971. See README.md.
echo Revisa requisitos, archivos y puerto 18971. Consulta README.md.
if not defined AIMTRACKER_NO_BROWSER pause
exit /b 1
