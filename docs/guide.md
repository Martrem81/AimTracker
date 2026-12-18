# Field guide / Guía práctica

## Windows x64

Install Python 3.12 and Node.js 24 with npm on PATH. First setup downloads dependencies and builds the UI. Extract the source into a new folder. Run Start_AimTracker.bat. If port 18971 is busy, check for your previous session or wait. Close with Ctrl+C. To update, export JSON, close the old version and extract to another folder. Reopen in the same browser profile. If empty, check the address and browser before restoring. Removing program files leaves browser storage and app data intact.

Instala Python 3.12 y Node.js 24 con npm en PATH. Al iniciar por primera vez se descargan dependencias y se compila la interfaz. Extrae las fuentes en una carpeta nueva y abre Start_AimTracker.bat. Si el puerto 18971 está ocupado, comprueba tu sesión anterior o espera. Cierra con Ctrl+C. Para actualizar, exporta JSON, cierra y extrae en otra carpeta. Usa el mismo perfil del navegador. Si aparece vacío, comprueba dirección y perfil antes de restaurar. Eliminar la carpeta de la aplicación conserva datos del navegador y del sistema.

## Solo / Individual

Choose language and mode, name your profile and try a scan of an absolute results folder or select matching CSV and PERF files together. An empty scan path enables discovery on request. Manual selection is partial (1,000 files, 22 MiB). Build a routine with exact scenario names, select the day and check progress. A higher score later that day changes the best, while an earlier valid result imported late can revise the first. Missing data is not a zero. Explore the demo without importing personal files.

Elige idioma y modo, crea tu perfil y escanea una ruta absoluta de resultados o selecciona juntos CSV y PERF. Al pedir un escaneo con la ruta vacía se intenta detectar la instalación. La selección manual es parcial (1.000 archivos, 22 MiB). Crea una rutina con los nombres exactos, elige día y revisa progreso. Una mejora posterior cambia el máximo. Un intento válido anterior importado tarde puede corregir el primero. Un día sin datos no equivale a cero. Prueba la demo sin importar archivos personales.

## Coach / Entrenador

Create a profile per player, assign a template or edit an individual routine. Set a reference metric and check the calendar for incomplete days. Confirm the selected player before importing. Keep separate folders, since files may lack owner information. Compare only shared scenarios with equivalent versions. Mode changes the starting view. Anyone with access to this browser profile can see all players.

Crea un perfil por persona, asigna una plantilla o edita una rutina individual. Elige la métrica de referencia y revisa días incompletos en el calendario. Confirma la persona antes de importar. Separa carpetas porque algunos archivos no identifican al autor. Compara solo ejercicios comunes en versiones equivalentes. El modo cambia la vista inicial. Quien use el mismo perfil de navegador puede ver a todo el grupo.

## Storage and recovery / Almacenamiento y recuperación

React and TypeScript use IndexedDB at the exact loopback origin. FastAPI serves the compiled UI and reads selected files locally. Export a private JSON before changes. Restore a trusted copy, check player counts and history. A previous revision is available for recovery. After a save conflict reload before editing. Keep language, theme and folder preferences separately. CSV does not restore the workspace.

React y TypeScript guardan en IndexedDB para el origen local exacto. FastAPI sirve la interfaz compilada y lee los archivos localmente. Guarda un JSON privado antes de cambios. Restaura una copia de confianza y comprueba perfiles e historial. Puedes recuperar la versión anterior. Ante un conflicto de escritura, recarga antes de editar. Anota aparte idioma, tema y carpeta. El CSV no restaura el espacio.

## Optional sync from source / Sincronización opcional desde fuentes

After source setup, tools/Start_KovaaKs_Receiver.bat listens locally on 18972. Pair a device in the coach interface, then run tools/Start_KovaaKs_Sync.bat with Python Tk or use its CLI with --help. Only pair with consent. Results and device identifiers go to the configured receiver. Revoke unused devices. Keep loopback defaults. External use needs a trusted HTTPS endpoint and firewall and has not been validated on two PCs. With all processes closed, separately back up and restore the complete %LOCALAPPDATA%/AimTracker and AimTrackerSync directories, including SQLite and private credentials. Never share these folders.

Tras instalar desde fuentes, abre tools/Start_KovaaKs_Receiver.bat en el puerto local 18972. Vincula un dispositivo desde la interfaz de entrenador y abre tools/Start_KovaaKs_Sync.bat con Python Tk o consulta --help en consola. Obtén consentimiento para enviar resultados e identificadores al receptor configurado. Revoca dispositivos sin uso. Conserva la escucha local. El uso externo requiere HTTPS de confianza y cortafuegos y queda sin probar en dos equipos. Con todo cerrado, copia y restaura por separado las carpetas completas %LOCALAPPDATA%/AimTracker y AimTrackerSync, incluidas SQLite y credenciales privadas. Nunca las compartas.

## Development / Desarrollo

Windows, Python 3.12, Node 24. Use a disposable VM for tests, point AIMTRACKER_KOVAAKS_ROOTS and AIMTRACKER_DATA_DIR at empty temporary directories and use synthetic fixtures. Run from the root after source setup.

Usa una máquina desechable para pruebas. Asigna AIMTRACKER_KOVAAKS_ROOTS y AIMTRACKER_DATA_DIR a carpetas temporales vacías y usa datos ficticios. Ejecuta desde la raíz tras instalar desde fuentes.

    .venv/Scripts/python -m pip install pytest httpx2 ruff
    .venv/Scripts/python -m pytest -q
    npm run domain --prefix frontend
    npm test --prefix frontend
    npm run lint --prefix frontend
    npm run build --prefix frontend
    node frontend/node_modules/playwright/cli.js install chromium --only-shell
    .venv/Scripts/python scripts/browser.py

For new languages extend frontend/src/locale.ts, component dictionaries and both shell and analytics copy. Check dates, numbers and layout in Chromium.
Para añadir idiomas amplía frontend/src/locale.ts, los diccionarios de componentes, la navegación y la analítica. Comprueba fechas, números y diseño en Chromium.
