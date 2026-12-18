"""Single-process Windows source entry point."""

from __future__ import annotations

import os
import socket
import sys
import threading
import webbrowser
from pathlib import Path

import uvicorn
from fastapi import FastAPI
from starlette.exceptions import HTTPException
from starlette.responses import FileResponse, Response
from starlette.staticfiles import StaticFiles
from starlette.types import Scope

sys.path.insert(0, str(Path(__file__).resolve().parent / "src"))
from aimtracker.paths import data_root  # noqa: E402

HOST = "127.0.0.1"
PORT = 18971
ORIGIN = f"http://{HOST}:{PORT}"


class WebFiles(StaticFiles):
    """Return index.html for client navigation, never for missing assets or APIs."""

    async def get_response(self, path: str, scope: Scope) -> Response:
        try:
            return await super().get_response(path, scope)
        except HTTPException as exc:
            accepts_html = b"text/html" in dict(scope["headers"]).get(b"accept", b"")
            if exc.status_code != 404 or scope["path"].split("/")[1] in {"api", "assets"} or not accepts_html:
                raise
            return FileResponse(Path(str(self.directory)) / "index.html", headers={"Cache-Control": "no-cache"})


def create_app(web: Path) -> FastAPI:
    root = data_root().resolve()
    if not (web / "index.html").is_file():
        raise FileNotFoundError("Missing web files / Faltan archivos web")
    root.mkdir(parents=True, exist_ok=True)
    from aimtracker.api import app

    app.mount("/", WebFiles(directory=web, html=True))
    return app


class LocalServer(uvicorn.Server):
    async def startup(self, sockets: list[socket.socket] | None = None) -> None:
        await super().startup(sockets=sockets)
        if not self.started:
            return
        print(f"AimTracker {ORIGIN} | Ctrl+C to stop / Ctrl+C para cerrar", flush=True)
        if os.environ.get("AIMTRACKER_NO_BROWSER") != "1":
            try:
                webbrowser.open(ORIGIN)
            except (OSError, webbrowser.Error):
                print("Open the address above / Abre la direccion indicada")


def main() -> int:
    web = Path(__file__).resolve().parent / "web"
    with socket.socket() as listener:
        if os.name == "nt":
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        try:
            listener.bind((HOST, PORT))
        except OSError:
            print(f"Port {PORT} unavailable. Close any running copy and retry.")
            print(f"Puerto {PORT} no disponible. Cierra otras copias y vuelve a intentarlo.")
            return 1
        try:
            app = create_app(web)
        except (ValueError, OSError, ImportError):
            print("Check the extracted folder and data permissions. See README.md.")
            print("Revisa la carpeta extraida y los permisos de datos. Consulta README.md.")
            return 1
        server = LocalServer(uvicorn.Config(app, host=HOST, port=PORT, access_log=False, proxy_headers=False))
        if os.environ.get("AIMTRACKER_STOP_ON_EOF") == "1":

            def stop() -> None:
                sys.stdin.buffer.read()
                server.should_exit = True

            threading.Thread(target=stop, daemon=True).start()
        try:
            server.run(sockets=[listener])
        except KeyboardInterrupt:
            pass
        return 0 if server.started else 1


if __name__ == "__main__":
    sys.exit(main())
