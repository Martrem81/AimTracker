from __future__ import annotations

import base64
import json
import os
import re
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path, PureWindowsPath
from typing import Any

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field
from starlette.exceptions import HTTPException as StarletteHTTPException

from .kovaaks import (
    CSV_SUFFIX,
    DEFAULT_TIMEZONE,
    PERF_SUFFIX,
    discover_kovaaks_roots,
    mixed_profile_results,
    scan_local_installation,
    steam_profile_count,
)
from .mechanical_store import (
    MechanicalStoreError,
    create_pairing_code,
    list_batches,
    list_devices,
    list_pairing_codes,
    list_received_attempts,
    publish_plans,
    receiver_summary,
    revoke_device,
    store_stats,
)
from .receiver_transport import open_receiver, validate_receiver_url

LOOPBACK_HOST = "127.0.0.1"
DEFAULT_API_PORT = 18971
# Central ceiling for any request body, enforced by ``PayloadLimitMiddleware``
# before the JSON is parsed (bigger than every per-endpoint limit declared
# below, so it only stops what no endpoint would have accepted).
MAX_REQUEST_BODY_BYTES = 32 * 1024 * 1024
MAX_PATH_LENGTH = 4096

JSON_BODY_ROUTES = frozenset(
    {
        "/api/mechanical/import-files",
        "/api/mechanical/scan-local",
        "/api/mechanical/devices/pairing",
        "/api/mechanical/plans",
    }
)
_JSON_CONTENT_TYPES = frozenset({"application/json", "text/json"})
INVALID_REQUEST_CODE = "invalid_request"
BODY_NOT_JSON_CODE = "body_not_json"
PAYLOAD_TOO_LARGE_CODE = "payload_too_large"
UNSUPPORTED_MEDIA_TYPE_CODE = "unsupported_media_type"
INTERNAL_ERROR_CODE = "internal_error"
# Failures the framework raises itself (unknown route, wrong method) carry no
# code of their own, so the status is the only thing left to map from.
_STATUS_CODES = {
    400: "bad_request",
    401: "unauthorized",
    403: "forbidden",
    404: "not_found",
    405: "method_not_allowed",
    413: PAYLOAD_TOO_LARGE_CODE,
    415: UNSUPPORTED_MEDIA_TYPE_CODE,
    422: "unprocessable",
    500: INTERNAL_ERROR_CODE,
    503: "upstream_unavailable",
}
# Starlette answers 404 and 405 with English copy. Those two strings are the
# only framework messages that reach a client, so they are the only ones that
# need translating; every handler message is already Spanish.
_FRAMEWORK_DETAILS = {
    "Not Found": "Ruta no encontrada.",
    "Method Not Allowed": "Método no permitido para esta ruta.",
}


class ApiError(HTTPException):
    """An ``HTTPException`` that also declares the stable code of the failure.

    Subclassing ``HTTPException`` keeps the call sites (and every caller that
    already catches ``HTTPException``) unchanged while giving the error handler
    a code that is more precise than the one derived from the status.
    """

    def __init__(self, status_code: int, detail: str, code: str) -> None:
        super().__init__(status_code=status_code, detail=detail)
        self.code = code


def error_payload(detail: str, code: str, errors: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    """Build the single error envelope: ``detail`` + ``code`` [+ ``errors``]."""
    payload: dict[str, Any] = {"detail": detail, "code": code}
    if errors:
        payload["errors"] = errors
    return payload


def _validation_items(exc: RequestValidationError) -> list[dict[str, Any]]:
    """The machine-readable half of a validation failure.

    Only ``type``/``loc``/``msg`` are forwarded: Pydantic's ``input`` would echo
    the submitted payload back (up to megabytes of it) and its ``ctx`` can hold
    exception objects that are not JSON-serialisable. ``loc`` is normalised to a
    list of strings so a client never has to mix list indexes with field names.
    """
    return [
        {
            "type": str(error.get("type", "invalid")),
            "loc": [str(part) for part in error.get("loc", ())],
            "msg": str(error.get("msg", "")),
        }
        for error in exc.errors()
    ]


def _validation_detail(items: list[dict[str, Any]]) -> str:
    """A Spanish sentence naming the fields that failed, whatever their number."""
    fields = list(dict.fromkeys(".".join(item["loc"]) or "cuerpo" for item in items))
    if not fields:
        return "La petición no es válida."
    if len(fields) == 1:
        return f"El campo '{fields[0]}' no es válido."
    listed = ", ".join(fields[:5])
    if len(fields) > 5:
        listed += f" y {len(fields) - 5} más"
    return f"La petición no es válida en {len(fields)} campos: {listed}."


async def _http_exception_error_response(_request: Request, exc: Exception) -> JSONResponse:
    """Render any ``HTTPException`` through the envelope (404/405 included)."""
    status_code = getattr(exc, "status_code", 500)
    raw_detail = getattr(exc, "detail", None)
    detail = raw_detail if isinstance(raw_detail, str) else str(raw_detail)
    code = getattr(exc, "code", None) or _STATUS_CODES.get(status_code, "error")
    # ``headers`` carries the ``Allow`` header of a 405; dropping it would break
    # the protocol, not just the copy.
    headers = getattr(exc, "headers", None)
    return JSONResponse(
        error_payload(_FRAMEWORK_DETAILS.get(detail, detail), code),
        status_code=status_code,
        headers=headers,
    )


async def _validation_error_response(_request: Request, exc: Exception) -> JSONResponse:
    """Render a Pydantic failure with a string ``detail`` and an ``errors`` list.

    Invalid JSON returns 400. A body
    that parses but violates the schema stays ``422``.
    """
    items = _validation_items(exc)
    if any(item["type"] == "json_invalid" for item in items):
        return JSONResponse(
            error_payload("El cuerpo no es JSON válido.", BODY_NOT_JSON_CODE, items),
            status_code=400,
        )
    return JSONResponse(
        error_payload(_validation_detail(items), INVALID_REQUEST_CODE, items),
        status_code=422,
    )


async def _unhandled_error_response(_request: Request, _exc: Exception) -> JSONResponse:
    """Last resort: an unhandled failure is still JSON, and still opaque."""
    return JSONResponse(
        error_payload("Error interno del servidor.", INTERNAL_ERROR_CODE),
        status_code=500,
    )


# ``max_body_size`` is deliberately not passed to FastAPI: the framework ceiling
# answers ``text/plain`` "Content Too Large" and even replaces the response of an
# oversized request, which is the one failure a ``response.json()`` client cannot
# parse. ``PayloadLimitMiddleware`` enforces the same constant with the envelope.
app = FastAPI(title="AimTracker API", version="0.1.0-rc.1", docs_url=None, redoc_url=None, openapi_url=None)


def resolve_api_port(port: str | int | None = None) -> int:
    """Return a validated TCP port (1-65535) for the local API."""
    raw = port if port is not None else (os.getenv("AIMTRACKER_API_PORT") or DEFAULT_API_PORT)
    try:
        value = int(raw)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"AIMTRACKER_API_PORT must be an integer, got {raw!r}.") from exc
    if not 1 <= value <= 65535:
        raise ValueError(f"AIMTRACKER_API_PORT must be between 1 and 65535, got {value}.")
    return value


def _scope_header(scope: Any, name: bytes) -> str | None:
    for key, value in scope.get("headers") or ():
        if key.lower() == name:
            return value.decode("latin-1")
    return None


def is_json_content_type(value: str | None) -> bool:
    """True when a Content-Type header declares JSON (or nothing at all).

    An absent header is accepted on purpose: the local CLI and the existing
    test harness post raw JSON without one. A *declared* HTML-form type
    (``multipart/form-data``, ``application/x-www-form-urlencoded``,
    ``text/plain``) is rejected, because a cross-origin page can submit those
    without a CORS preflight.
    """
    if value is None:
        return True
    media_type = value.split(";", 1)[0].strip().lower()
    return media_type in _JSON_CONTENT_TYPES or media_type.endswith("+json")


class LocalRequestGuard:
    """Reject foreign browser origins before dispatch, including simple form requests."""

    def __init__(self, app: Any) -> None:
        self.app = app
        self.origins = frozenset(_cors_origins())

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        if scope.get("type") == "http":
            host = (_scope_header(scope, b"host") or "").lower()
            origin = _scope_header(scope, b"origin")
            trusted = re.fullmatch(r"(?:127\.0\.0\.1|localhost|\[::1\]|testserver)(?::\d{1,5})?", host)
            if not trusted or (origin and origin not in self.origins and origin != f"{scope['scheme']}://{host}"):
                response = JSONResponse(error_payload("Origen no autorizado.", "origin_denied"), status_code=403)
                await response(scope, receive, send)
                return
        await self.app(scope, receive, send)


class JsonContentTypeMiddleware:
    """Reject a declared non-JSON body on the JSON endpoints with a 415 (D10).

    Request size is bounded separately, by ``PayloadLimitMiddleware`` right
    outside this one; both are header checks, so neither reads the body.
    """

    def __init__(self, app: Any) -> None:
        self.app = app

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        if (
            scope.get("type") == "http"
            and str(scope.get("method", "")).upper() in {"POST", "PUT", "PATCH"}
            and scope.get("path") in JSON_BODY_ROUTES
            and not is_json_content_type(_scope_header(scope, b"content-type"))
        ):
            response = JSONResponse(
                error_payload("El cuerpo debe enviarse como application/json.", UNSUPPORTED_MEDIA_TYPE_CODE),
                status_code=415,
            )
            await response(scope, receive, send)
            return
        await self.app(scope, receive, send)


def _declared_content_length(scope: Any) -> int | None:
    raw = _scope_header(scope, b"content-length")
    if raw is None:
        return None
    try:
        return int(raw.strip())
    except ValueError:
        return None


class PayloadLimitMiddleware:
    """Answer a body above ``MAX_REQUEST_BODY_BYTES`` with a JSON 413.

    The ceiling is declared once for the whole surface, so every endpoint
    inherits it. Two paths are covered: a declared ``Content-Length`` over the
    limit is refused without reading a byte, and a chunked body is counted as it
    streams, so the size check cannot be dodged by omitting the header. The
    streaming case raises through the inner exception middleware, which is why
    both paths end up in the same envelope as every other failure.
    """

    def __init__(self, app: Any) -> None:
        self.app = app

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return

        limit_mb = MAX_REQUEST_BODY_BYTES // (1024 * 1024)
        message = f"El cuerpo supera el límite de {limit_mb} MB."
        declared = _declared_content_length(scope)
        if declared is not None and declared > MAX_REQUEST_BODY_BYTES:
            response = JSONResponse(error_payload(message, PAYLOAD_TOO_LARGE_CODE), status_code=413)
            await response(scope, receive, send)
            return

        received = 0

        async def limited_receive() -> Any:
            nonlocal received
            message_part = await receive()
            if message_part["type"] == "http.request":
                received += len(message_part.get("body", b""))
                if received > MAX_REQUEST_BODY_BYTES:
                    raise ApiError(413, message, PAYLOAD_TOO_LARGE_CODE)
            return message_part

        await self.app(scope, limited_receive, send)


def _cors_origins() -> list[str]:
    configured = os.getenv("AIMTRACKER_CORS_ORIGINS", "")
    if configured.strip():
        return [
            origin.strip().rstrip("/")
            for origin in configured.split(",")
            if origin.strip().startswith(("http://", "https://"))
        ]
    return []


# Every failure leaves through the same envelope: the handlers below cover the
# endpoint messages, the Pydantic layer, the framework's own 404/405 and the
# unhandled case.
app.add_exception_handler(StarletteHTTPException, _http_exception_error_response)
app.add_exception_handler(RequestValidationError, _validation_error_response)
app.add_exception_handler(Exception, _unhandled_error_response)

# The API is local-first. Explicit origins keep another page on the network
# from silently driving local endpoints through the user's browser.
# Order of registration is the order of the stack, newest outermost: CORS
# outside everything (so its headers reach the 415/413 bodies too), then the
# size ceiling, then the content-type guard.
app.add_middleware(JsonContentTypeMiddleware)
app.add_middleware(PayloadLimitMiddleware)
app.add_middleware(LocalRequestGuard)
app.add_middleware(
    CORSMiddleware,
    allow_origins=_cors_origins(),
    allow_credentials=False,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Accept", "Content-Type"],
)


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok", "version": app.version}


class MechanicalScanRequest(BaseModel):
    root: str | None = Field(default=None, max_length=MAX_PATH_LENGTH)
    timezone_name: str = Field(default=DEFAULT_TIMEZONE, max_length=80)
    guard_ms: int = Field(default=1500, ge=0, le=60000)


class MechanicalPairingRequest(BaseModel):
    playerId: str = Field(min_length=1, max_length=120)
    playerName: str = Field(default="", max_length=80)


class MechanicalRevokeRequest(BaseModel):
    reason: str = Field(default="", max_length=200)


class MechanicalPlansRequest(BaseModel):
    teamName: str = Field(default="", max_length=120)
    plans: list[dict[str, Any]] = Field(default_factory=list, max_length=500)


def _raise_mechanical_error(exc: MechanicalStoreError) -> None:
    raise ApiError(exc.status_code, exc.message, exc.code) from exc


def _remote_receiver_config() -> tuple[str, str] | None:
    """Optional remote receiver proxy configuration (deployment mode).

    When both variables are set, the main API forwards coach operations to a
    receiver running behind HTTPS instead of opening its local SQLite file.
    """
    base = os.getenv("AIMTRACKER_RECEIVER_URL", "").strip().rstrip("/")
    token = os.getenv("AIMTRACKER_RECEIVER_COACH_TOKEN", "").strip()
    if not base:
        return None
    if not token:
        raise ApiError(503, "Faltan las credenciales del receptor.", "receiver_not_configured")
    return _safe_receiver_url(base), token


def _safe_receiver_url(value: str) -> str:
    try:
        return validate_receiver_url(value)
    except ValueError as exc:
        raise ApiError(503, "Dirección de receptor no válida. Usa HTTPS o HTTP local.", "invalid_receiver_url") from exc


def _proxy_to_receiver(
    method: str, path: str, *, query: dict[str, Any] | None = None, body: Any = None, timeout: float = 20.0
) -> dict[str, Any]:
    config = _remote_receiver_config()
    if config is None:
        raise ApiError(503, "El receptor remoto no está configurado.", "receiver_not_configured")
    base, token = config
    url = f"{base}{path}"
    if query:
        filtered = {key: value for key, value in query.items() if value is not None}
        if filtered:
            url = f"{url}?{urllib.parse.urlencode(filtered)}"
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/json",
        "X-AimTracker-Contract": "1",
        "User-Agent": "AimTracker-local-api",
    }
    if data is not None:
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with open_receiver(request, timeout=timeout) as response:
            raw = response.read()
            return json.loads(raw.decode("utf-8")) if raw else {}
    except urllib.error.HTTPError as exc:
        payload: dict[str, Any] = {}
        try:
            decoded = json.loads(exc.read().decode("utf-8"))
            if isinstance(decoded, dict):
                payload = decoded
        except Exception:
            payload = {}
        raise ApiError(
            int(exc.code),
            str(payload.get("detail") or f"El receptor remoto respondió {exc.code}."),
            str(payload.get("code") or "receiver_error"),
        ) from exc
    except Exception as exc:
        raise ApiError(503, f"No se pudo contactar el receptor remoto: {exc}", "receiver_unavailable") from exc


def _public_receiver_url() -> str:
    value = os.getenv("AIMTRACKER_PUBLIC_RECEIVER_URL", "").strip() or os.getenv("AIMTRACKER_RECEIVER_URL", "").strip()
    return _safe_receiver_url(value) if value else ""


def _invite_token(server_url: str, code: str) -> str | None:
    if not server_url or not code:
        return None
    encoded = base64.urlsafe_b64encode(server_url.encode("utf-8")).decode("ascii").rstrip("=")
    return f"ATSYNC1.{encoded}.{code}"


@app.get("/api/mechanical/status")
def mechanical_status() -> dict[str, Any]:
    """Store counters, receiver mode and discovered local KovaaK's roots."""
    remote = _remote_receiver_config()
    try:
        if remote is not None:
            summary = _proxy_to_receiver("GET", "/api/coach/summary")
            stats = summary.get("stats", {})
        else:
            stats = store_stats()
    except MechanicalStoreError as exc:
        _raise_mechanical_error(exc)
    roots = discover_kovaaks_roots()
    return {
        "store": stats,
        "localRoots": [{"source": root.source} for root in roots],
        "localRootsFound": len(roots),
        "receiverService": "aimtracker.mechanical_receiver:app",
        "receiverMode": "remote" if remote is not None else "local",
    }


def _sanitize_scan(result: dict[str, Any], source: str) -> None:
    if mixed_profile_results(result):
        raise ApiError(409, "Se detectaron resultados de varios perfiles.", "shared_profiles")
    for attempt in result["attempts"]:
        attempt.pop("player_profile", None)
        attempt.pop("source_files", None)
    for issue in result.get("rejected", []):
        issue.pop("file", None)
    result["roots"] = [{"source": source}]


class LocalFile(BaseModel):
    name: str = Field(min_length=1, max_length=225)
    base64: str


class FileSelection(BaseModel):
    files: list[LocalFile] = Field(min_length=1, max_length=1000)
    timezone_name: str = Field(default=DEFAULT_TIMEZONE, max_length=80)


@app.post("/api/mechanical/import-files")
def import_files(payload: FileSelection) -> dict[str, Any]:
    """A selection is always partial, even if all provided results parse."""
    with tempfile.TemporaryDirectory(prefix="aim-import-") as tmp:
        root = Path(tmp)
        for directory in ("stats", "performances"):
            (root / directory).mkdir()
        names = set()
        for file in payload.files:
            name = file.name
            parsed = PureWindowsPath(name)
            ext = parsed.suffix.lower()
            if (
                name != parsed.name
                or re.fullmatch(
                    r"(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])", name.partition(".")[0].rstrip(), re.I
                )
                or ext not in (".csv", ".perf")
                or any(ord(ch) < 32 or ch in '<>:"|?*' for ch in name)
            ):
                raise ApiError(422, "Nombre no válido.", "invalid_file")
            target, suffix = ("stats", CSV_SUFFIX) if ext == ".csv" else ("performances", PERF_SUFFIX)
            stem = name[: -len(suffix)] if name.lower().endswith(suffix.lower()) else parsed.stem
            canonical = (stem + suffix).casefold()
            if canonical in names:
                raise ApiError(409, "Selecciona cada archivo una sola vez.", "duplicate_file")
            names.add(canonical)
            path = root / target / (stem + suffix)
            try:
                raw = base64.b64decode(file.base64, validate=True)
                with path.open("xb") as output:
                    output.write(raw)
            except FileExistsError as exc:
                raise ApiError(409, "Selecciona cada archivo una sola vez.", "duplicate_file") from exc
            except (ValueError, OSError) as exc:
                raise ApiError(422, "No se pudo leer el archivo.", "invalid_file") from exc
        result = scan_local_installation(explicit_roots=[root], timezone_name=payload.timezone_name, guard_ms=0)
        _sanitize_scan(result, "selection")
        result["full_scan"] = False
        return result


@app.post("/api/mechanical/scan-local")
def mechanical_scan_local(payload: MechanicalScanRequest) -> dict[str, Any]:
    """Read only matching CSV/PERF pairs in a selected local installation."""
    try:
        explicit = None
        if payload.root is not None:
            raw = payload.root.strip()
            path = Path(raw)
            if not path.is_absolute() or raw.startswith((chr(92), "//")) or chr(0) in raw:
                raise ApiError(422, "Selecciona una carpeta local absoluta.", "invalid_root")
            if path.name.lower() in {"stats", "performances"}:
                if not path.is_dir():
                    raise ApiError(404, "No se encontró la carpeta.", "kovaaks_not_found")
                path = path.parent
            explicit = [path]
        roots = discover_kovaaks_roots(explicit)
        if not roots:
            raise ApiError(404, "No se encontró KovaaK's.", "kovaaks_not_found")
        if len(roots) != 1:
            raise ApiError(
                409, "Selecciona una sola instalación con AIMTRACKER_KOVAAKS_ROOTS.", "multiple_installations"
            )
        if steam_profile_count() > 1:
            raise ApiError(409, "Se detectaron varios perfiles de Steam.", "shared_profiles")
        result = scan_local_installation(
            explicit_roots=[roots[0].game_dir],
            timezone_name=payload.timezone_name,
            guard_ms=payload.guard_ms,
        )
        _sanitize_scan(result, roots[0].source)
    except ApiError:
        raise
    except Exception as exc:  # keep the standard error envelope
        raise ApiError(500, "No se pudo leer la instalación local de KovaaK's.", "kovaaks_scan_failed") from exc
    if int(result.get("roots_found", 0)) == 0:
        raise ApiError(
            404,
            "No se encontró una instalación de KovaaK's en las bibliotecas de Steam autorizadas. "
            "Configura AIMTRACKER_KOVAAKS_ROOTS con la carpeta FPSAimTrainer.",
            "kovaaks_not_found",
        )
    return result


@app.post("/api/mechanical/devices/pairing")
def mechanical_create_pairing(payload: MechanicalPairingRequest) -> dict[str, Any]:
    receiver_url = _public_receiver_url()
    try:
        if _remote_receiver_config() is not None:
            result = _proxy_to_receiver(
                "POST",
                "/api/coach/pairing-codes",
                body={"playerId": payload.playerId, "playerName": payload.playerName},
            )
        else:
            result = create_pairing_code(payload.playerId, payload.playerName)
    except MechanicalStoreError as exc:
        _raise_mechanical_error(exc)
    if receiver_url:
        result = {
            **result,
            "receiverUrl": receiver_url,
            "invite": _invite_token(receiver_url, str(result.get("code", ""))),
        }
    return result


@app.get("/api/mechanical/devices")
def mechanical_devices(playerId: str | None = Query(None, max_length=120)) -> dict[str, Any]:
    try:
        if _remote_receiver_config() is not None:
            return _proxy_to_receiver("GET", "/api/coach/devices", query={"playerId": playerId})
        devices = list_devices(player_id=playerId)
        codes = list_pairing_codes(player_id=playerId)
        stats = store_stats()
    except MechanicalStoreError as exc:
        _raise_mechanical_error(exc)
    return {"devices": devices, "pairingCodes": codes, "stats": stats}


@app.post("/api/mechanical/devices/{device_id}/revoke")
def mechanical_revoke_device(device_id: str, payload: MechanicalRevokeRequest | None = None) -> dict[str, Any]:
    try:
        if _remote_receiver_config() is not None:
            return _proxy_to_receiver(
                "POST",
                f"/api/coach/devices/{urllib.parse.quote(device_id, safe='')}/revoke",
                body={"reason": payload.reason if payload else ""},
            )
        return revoke_device(device_id, reason=(payload.reason if payload else ""))
    except MechanicalStoreError as exc:
        _raise_mechanical_error(exc)


@app.get("/api/mechanical/received")
def mechanical_received(
    playerId: str | None = Query(None, max_length=120),
    sinceReceivedMs: int = Query(0, ge=0),
    afterRowId: int | None = Query(None, ge=0),
    limit: int = Query(2000, ge=1, le=5000),
) -> dict[str, Any]:
    try:
        if _remote_receiver_config() is not None:
            return _proxy_to_receiver(
                "GET",
                "/api/coach/received",
                query={
                    "playerId": playerId,
                    "sinceReceivedMs": sinceReceivedMs,
                    "afterRowId": afterRowId,
                    "limit": limit,
                },
            )
        return list_received_attempts(
            player_id=playerId,
            since_received_ms=sinceReceivedMs,
            after_row_id=afterRowId,
            limit=limit,
        )
    except MechanicalStoreError as exc:
        _raise_mechanical_error(exc)


@app.get("/api/mechanical/batches")
def mechanical_batches(
    playerId: str | None = Query(None, max_length=120),
    limit: int = Query(50, ge=1, le=200),
) -> dict[str, Any]:
    try:
        if _remote_receiver_config() is not None:
            return _proxy_to_receiver("GET", "/api/coach/batches", query={"playerId": playerId, "limit": limit})
        return {"batches": list_batches(player_id=playerId, limit=limit)}
    except MechanicalStoreError as exc:
        _raise_mechanical_error(exc)


@app.get("/api/mechanical/receiver-summary")
def mechanical_receiver_summary(
    playerId: str | None = Query(None, max_length=120),
) -> dict[str, Any]:
    try:
        if _remote_receiver_config() is not None:
            return _proxy_to_receiver("GET", "/api/coach/summary", query={"playerId": playerId})
        return receiver_summary(player_id=playerId)
    except MechanicalStoreError as exc:
        _raise_mechanical_error(exc)


@app.post("/api/mechanical/plans")
def mechanical_publish_plans(payload: MechanicalPlansRequest) -> dict[str, Any]:
    try:
        if _remote_receiver_config() is not None:
            return _proxy_to_receiver(
                "POST",
                "/api/coach/plans",
                body={"teamName": payload.teamName, "plans": payload.plans},
            )
        result = publish_plans(payload.plans)
        result["contractVersion"] = 1
        result["teamName"] = payload.teamName
        return result
    except MechanicalStoreError as exc:
        _raise_mechanical_error(exc)


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host=LOOPBACK_HOST, port=resolve_api_port(), access_log=False, proxy_headers=False)
