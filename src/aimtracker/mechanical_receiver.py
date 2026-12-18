"""Standalone KovaaK's sync receiver service.

Run separately from the main AimTracker API so players' PCs can deliver
results while the coach's app is closed or on another machine:

    python -m aimtracker.mechanical_receiver
    # or: uvicorn aimtracker.mechanical_receiver:app --host 127.0.0.1 --port 18972

Deployment summary:
- Loopback bind by default (127.0.0.1). Opening the LAN/Internet requires an
  explicit host setting, firewall rules and TLS termination in front of the
  process (see README.md).
- Device endpoints authenticate with per-device bearer tokens hashed in SQLite.
- Coach endpoints authenticate with a separate admin token from environment
  variable AIMTRACKER_RECEIVER_COACH_TOKEN (never stored in this repo).
- Pairing codes are one-use, expire after 15 minutes, and are stored hashed.
- Contract version 1 is advertised in headers and health; unknown explicit
  contract versions are rejected with 426 so clients fail with a clear error.
"""

from __future__ import annotations

import hmac
import json
import os
import time
from pathlib import Path
from typing import Any

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from .mechanical_store import (
    MechanicalStoreError,
    authenticate_token,
    create_pairing_code,
    export_receiver_backup,
    get_device_plan,
    heartbeat,
    list_batches,
    list_devices,
    list_pairing_codes,
    list_received_attempts,
    pair_device,
    publish_plans,
    receiver_summary,
    resolve_mechanical_db_path,
    restore_receiver_backup,
    revoke_device,
    store_stats,
    store_upload,
)

DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024


def _max_body_bytes() -> int:
    raw = os.getenv("AIMTRACKER_RECEIVER_MAX_BODY_MB", "").strip()
    if not raw:
        return DEFAULT_MAX_BODY_BYTES
    try:
        mb = int(raw)
    except ValueError:
        return DEFAULT_MAX_BODY_BYTES
    return max(1, min(512, mb)) * 1024 * 1024


RECEIVER_VERSION = "1.1.0"
CONTRACT_VERSION = "1"
DEFAULT_RATE_LIMITS = {"pair": 30, "upload": 120, "general": 600}


def error_body(detail: str, code: str) -> dict[str, Any]:
    return {"detail": detail, "code": code}


def _bearer_token(request: Request) -> str:
    header = request.headers.get("authorization", "")
    if header.lower().startswith("bearer "):
        return header[7:].strip()
    return ""


def _require_coach_token(request: Request) -> None:
    configured = os.getenv("AIMTRACKER_RECEIVER_COACH_TOKEN", "").strip()
    if not configured:
        raise MechanicalStoreError(
            "coach_auth_unconfigured",
            "El acceso del coach no está configurado en el receptor (AIMTRACKER_RECEIVER_COACH_TOKEN).",
            503,
        )
    supplied = _bearer_token(request)
    if not supplied or not hmac.compare_digest(supplied, configured):
        raise MechanicalStoreError("coach_unauthorized", "Token de coach inválido o ausente.", 401)


async def _read_json_limited(request: Request) -> Any:
    declared = request.headers.get("content-length")
    if declared is not None:
        try:
            if int(declared) > _max_body_bytes():
                raise MechanicalStoreError("payload_too_large", "El lote supera el tamaño máximo permitido.", 413)
        except ValueError:
            pass
    content_type = request.headers.get("content-type", "")
    if "json" not in content_type.lower():
        raise MechanicalStoreError("unsupported_media_type", "El cuerpo debe enviarse como application/json.", 415)
    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > _max_body_bytes():
            raise MechanicalStoreError("payload_too_large", "El lote supera el tamaño máximo permitido.", 413)
        chunks.append(chunk)
    body = b"".join(chunks)
    if not body:
        raise MechanicalStoreError("body_not_json", "El cuerpo JSON está vacío.", 400)
    try:
        return json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise MechanicalStoreError("body_not_json", "El cuerpo no es JSON válido.", 400) from exc


def _require_https_if_configured(request: Request) -> None:
    if os.getenv("AIMTRACKER_REQUIRE_HTTPS", "").strip().lower() not in {"1", "true", "yes"}:
        return
    # Only the ASGI server may interpret headers from a trusted proxy.
    if request.url.scheme != "https":
        raise MechanicalStoreError("https_required", "Este receptor exige HTTPS en el despliegue real.", 400)


class _RateLimiter:
    """Small in-process fixed-window limiter; enough for a personal receiver."""

    def __init__(self, limits: dict[str, int]) -> None:
        self.limits = limits
        self.windows: dict[tuple[str, str], tuple[int, int]] = {}

    def check(self, category: str, key: str) -> None:
        limit = int(self.limits.get(category, 0))
        if limit <= 0:
            return
        window = int(time.time() // 60)
        bucket_key = (category, key)
        stored = self.windows.get(bucket_key)
        if stored is None or stored[0] != window:
            self.windows[bucket_key] = (window, 1)
            if len(self.windows) > 10_000:
                self.windows = {k: v for k, v in self.windows.items() if v[0] == window}
            return
        count = stored[1] + 1
        self.windows[bucket_key] = (window, count)
        if count > limit:
            raise MechanicalStoreError(
                "rate_limited", "Demasiadas solicitudes; espera un momento antes de reintentar.", 429
            )


def create_app(
    db_path: str | Path | None = None,
    rate_limits: dict[str, int] | None = None,
) -> FastAPI:
    app = FastAPI(
        title="AimTracker KovaaK's Sync Receiver",
        version=RECEIVER_VERSION,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
    )
    limiter = _RateLimiter({**DEFAULT_RATE_LIMITS, **(rate_limits or {})})
    # The receiver is meant to be called by the sync client, not a browser.
    app.add_middleware(
        CORSMiddleware,
        allow_origins=[],
        allow_methods=["GET", "POST"],
        allow_headers=["Authorization", "Content-Type", "X-AimTracker-Contract"],
    )

    @app.exception_handler(MechanicalStoreError)
    async def _store_error(_request: Request, exc: MechanicalStoreError) -> JSONResponse:
        headers = {"Retry-After": "60"} if exc.status_code == 429 else None
        return JSONResponse(status_code=exc.status_code, content=error_body(exc.message, exc.code), headers=headers)

    @app.exception_handler(RequestValidationError)
    async def _validation_error(_request: Request, exc: RequestValidationError) -> JSONResponse:
        errors = [
            {"type": str(item.get("type", "invalid")), "loc": [str(part) for part in item.get("loc", [])]}
            for item in exc.errors()
        ]
        return JSONResponse(
            status_code=422,
            content={**error_body("La solicitud no cumple el formato esperado.", "invalid_request"), "errors": errors},
        )

    @app.exception_handler(StarletteHTTPException)
    async def _http_error(_request: Request, exc: StarletteHTTPException) -> JSONResponse:
        detail = "Ruta no encontrada." if exc.status_code == 404 else str(exc.detail)
        code = (
            "not_found"
            if exc.status_code == 404
            else ("method_not_allowed" if exc.status_code == 405 else "http_error")
        )
        return JSONResponse(status_code=exc.status_code, content=error_body(detail, code))

    @app.middleware("http")
    async def _guard(request: Request, call_next):
        try:
            if "origin" in request.headers:
                raise MechanicalStoreError("origin_denied", "El receptor solo acepta clientes nativos.", 403)
            _require_https_if_configured(request)
            contract = request.headers.get("x-aimtracker-contract")
            if contract is not None and contract.strip() not in {CONTRACT_VERSION, ""}:
                raise MechanicalStoreError(
                    "contract_unsupported",
                    f"Este cliente usa el contrato {contract}; el receptor admite el contrato {CONTRACT_VERSION}.",
                    426,
                )
            path = request.url.path
            if path.startswith("/api/"):
                client_host = request.client.host if request.client else "unknown"
                if path == "/api/device/pair":
                    limiter.check("pair", f"{client_host}:{path}")
                elif path == "/api/device/upload":
                    limiter.check("upload", f"{client_host}:{path}")
                else:
                    limiter.check("general", client_host)
        except MechanicalStoreError as exc:
            headers = {"Retry-After": "60"} if exc.status_code == 429 else None
            return JSONResponse(status_code=exc.status_code, content=error_body(exc.message, exc.code), headers=headers)
        response = await call_next(request)
        response.headers.setdefault("Cache-Control", "no-store")
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault("X-AimTracker-Contract", CONTRACT_VERSION)
        response.headers.setdefault("X-Receiver-Version", RECEIVER_VERSION)
        return response

    @app.get("/health")
    def health() -> dict[str, Any]:
        return {
            "status": "ok",
            "service": "aimtracker-kovaaks-receiver",
            "version": RECEIVER_VERSION,
            "contractVersion": 1,
        }

    # ---- Device endpoints (player PCs) ------------------------------------

    @app.post("/api/device/pair")
    async def device_pair(request: Request) -> dict[str, Any]:
        body = await _read_json_limited(request)
        if not isinstance(body, dict):
            raise MechanicalStoreError("invalid_payload", "El cuerpo debe ser un objeto JSON.", 422)
        code = body.get("code")
        if not isinstance(code, str):
            raise MechanicalStoreError("invalid_request", "Falta el código de vinculación.", 422)
        profiles = body.get("sharedSteamProfiles", body.get("shared_steam_profiles", 0))
        if type(profiles) is not int or not 0 <= profiles <= 99:
            raise MechanicalStoreError("invalid_request", "Número de perfiles inválido.", 422)
        result = pair_device(
            code,
            device_name=str(body.get("deviceName") or body.get("device_name") or ""),
            platform=str(body.get("platform") or ""),
            install_id=str(body.get("installId") or body.get("install_id") or ""),
            shared_steam_profiles=profiles,
            app_version=str(body.get("appVersion") or body.get("app_version") or ""),
            db_path=db_path,
        )
        result["contractVersion"] = 1
        result["serverVersion"] = RECEIVER_VERSION
        return result

    @app.post("/api/device/heartbeat")
    async def device_heartbeat(request: Request) -> dict[str, Any]:
        token = _bearer_token(request)
        app_version = ""
        if int(request.headers.get("content-length") or 0) > 0:
            try:
                body = await _read_json_limited(request)
                if isinstance(body, dict):
                    app_version = str(body.get("appVersion") or body.get("app_version") or "")
            except MechanicalStoreError:
                body = None
        result = heartbeat(token, app_version=app_version, db_path=db_path)
        result["contractVersion"] = 1
        return result

    @app.post("/api/device/upload")
    async def device_upload(request: Request) -> dict[str, Any]:
        token = _bearer_token(request)
        body = await _read_json_limited(request)
        result = store_upload(token, body, db_path=db_path)
        result["contractVersion"] = 1
        return result

    @app.get("/api/device/status")
    def device_status(request: Request) -> dict[str, Any]:
        token = _bearer_token(request)
        device = authenticate_token(token, db_path=db_path)
        batches = list_batches(player_id=device["playerId"], limit=10, db_path=db_path)
        return {
            "device": device,
            "serverTimeMs": int(time.time() * 1000),
            "recentBatches": batches,
            "contractVersion": 1,
        }

    @app.get("/api/device/plan")
    def device_plan(request: Request) -> dict[str, Any]:
        token = _bearer_token(request)
        device = authenticate_token(token, db_path=db_path)
        plan = get_device_plan(device["playerId"], db_path=db_path)
        return {
            "plan": plan,
            "playerId": device["playerId"],
            "serverTimeMs": int(time.time() * 1000),
            "contractVersion": 1,
        }

    @app.post("/api/device/revoke")
    async def device_revoke(request: Request) -> dict[str, Any]:
        token = _bearer_token(request)
        reason = ""
        if int(request.headers.get("content-length") or 0) > 0:
            try:
                body = await _read_json_limited(request)
                if isinstance(body, dict):
                    reason = str(body.get("reason") or "")
            except MechanicalStoreError:
                pass
        return revoke_device("", own_token=token, reason=reason, db_path=db_path)

    # ---- Coach endpoints (coach token, separate from device tokens) ------

    @app.post("/api/coach/pairing-codes")
    async def coach_pairing_codes(request: Request) -> dict[str, Any]:
        _require_coach_token(request)
        body = await _read_json_limited(request)
        if not isinstance(body, dict):
            raise MechanicalStoreError("invalid_payload", "El cuerpo debe ser un objeto JSON.", 422)
        player_id = str(body.get("playerId") or body.get("player_id") or "")
        player_name = str(body.get("playerName") or body.get("player_name") or "")
        result = create_pairing_code(player_id, player_name, db_path=db_path)
        result["contractVersion"] = 1
        return result

    @app.get("/api/coach/devices")
    def coach_devices(request: Request, playerId: str | None = None) -> dict[str, Any]:
        _require_coach_token(request)
        return {
            "devices": list_devices(player_id=playerId, db_path=db_path),
            "pairingCodes": list_pairing_codes(player_id=playerId, db_path=db_path),
            "stats": store_stats(db_path=db_path),
            "contractVersion": 1,
        }

    @app.post("/api/coach/devices/{device_id}/revoke")
    async def coach_revoke_device(device_id: str, request: Request) -> dict[str, Any]:
        _require_coach_token(request)
        reason = ""
        if int(request.headers.get("content-length") or 0) > 0:
            try:
                body = await _read_json_limited(request)
                if isinstance(body, dict):
                    reason = str(body.get("reason") or "")
            except MechanicalStoreError:
                pass
        return revoke_device(device_id, reason=reason, db_path=db_path)

    @app.get("/api/coach/received")
    def coach_received(
        request: Request,
        playerId: str | None = None,
        afterRowId: int | None = None,
        sinceReceivedMs: int = 0,
        limit: int = 2000,
    ) -> dict[str, Any]:
        _require_coach_token(request)
        result = list_received_attempts(
            player_id=playerId,
            since_received_ms=sinceReceivedMs,
            after_row_id=afterRowId,
            limit=max(1, min(limit, 5000)),
            db_path=db_path,
        )
        result["contractVersion"] = 1
        return result

    @app.get("/api/coach/batches")
    def coach_batches(request: Request, playerId: str | None = None, limit: int = 50) -> dict[str, Any]:
        _require_coach_token(request)
        return {
            "batches": list_batches(player_id=playerId, limit=max(1, min(limit, 200)), db_path=db_path),
            "contractVersion": 1,
        }

    @app.get("/api/coach/summary")
    def coach_summary(request: Request, playerId: str | None = None) -> dict[str, Any]:
        _require_coach_token(request)
        return receiver_summary(player_id=playerId, db_path=db_path)

    @app.post("/api/coach/plans")
    async def coach_publish_plans(request: Request) -> dict[str, Any]:
        _require_coach_token(request)
        body = await _read_json_limited(request)
        if not isinstance(body, dict) or not isinstance(body.get("plans"), list):
            raise MechanicalStoreError("invalid_payload", "El cuerpo debe incluir una lista 'plans'.", 422)
        result = publish_plans(body["plans"], db_path=db_path)
        result["contractVersion"] = 1
        return result

    @app.get("/api/coach/backup")
    def coach_backup(request: Request) -> dict[str, Any]:
        _require_coach_token(request)
        return export_receiver_backup(db_path=db_path)

    @app.post("/api/coach/restore")
    async def coach_restore(request: Request) -> dict[str, Any]:
        _require_coach_token(request)
        body = await _read_json_limited(request)
        if not isinstance(body, dict):
            raise MechanicalStoreError("invalid_backup", "El respaldo debe ser un objeto JSON.", 422)
        result = restore_receiver_backup(body, db_path=db_path)
        result["contractVersion"] = 1
        return result

    return app


__all__ = [
    "app",
    "create_app",
    "resolve_mechanical_db_path",
    "store_stats",
]

app = create_app()


def main() -> None:  # pragma: no cover - operational entry point
    import uvicorn

    host = os.getenv("AIMTRACKER_RECEIVER_HOST", "127.0.0.1").strip() or "127.0.0.1"
    try:
        port = int(os.getenv("AIMTRACKER_RECEIVER_PORT", "18972"))
        if not 1 <= port <= 65535:
            raise ValueError
    except ValueError:
        raise SystemExit("AIMTRACKER_RECEIVER_PORT must be an integer from 1 to 65535.") from None
    if host not in {"localhost", "127.0.0.1", "::1"} and os.getenv("AIMTRACKER_REQUIRE_HTTPS", "").lower() not in {
        "1",
        "yes",
        "true",
    }:
        raise SystemExit("Non-loopback binding requires AIMTRACKER_REQUIRE_HTTPS=1 and a trusted TLS proxy.")
    uvicorn.run("aimtracker.mechanical_receiver:app", host=host, port=port, access_log=False, log_level="info")


if __name__ == "__main__":  # pragma: no cover
    main()
