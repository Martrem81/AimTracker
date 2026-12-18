#!/usr/bin/env python3
"""AimTracker — lightweight KovaaK's sync client for a player's Windows PC.

What it does (and only this):
1. Reads the official files KovaaK's writes inside the game install folder:
   ``stats/* Stats.csv`` and ``performances/* Performance.perf`` (read-only).
2. Uploads completed attempts to the coach's AimTracker receiver using a
   one-time pairing code, over HTTP(S) with a per-device token.
3. Keeps a small local queue while offline and retries with backoff.

What it never does: modify the game, read unrelated files, access Steam or
KovaaK's credentials, request administrator rights, or expose the desktop.

Usage (pair once after reviewing the consent prompt):

    python tools/kovaaks_sync_client.py pair --server http://127.0.0.1:18972 --code ABCDE-FGHJK --name "Training PC"
    python tools/kovaaks_sync_client.py sync --once
    python tools/kovaaks_sync_client.py watch
    python tools/kovaaks_sync_client.py status
    python tools/kovaaks_sync_client.py revoke
    python tools/kovaaks_sync_client.py --install-startup
    python tools/kovaaks_sync_client.py --remove-startup
"""

from __future__ import annotations

import argparse
import base64
import ctypes
import hashlib
import json
import locale
import os
import platform
import secrets
import sys
import tempfile
import time
import urllib.error
import urllib.request
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

CLIENT_VERSION = "1.0.0"
DEFAULT_TIMEZONE = os.getenv("AIMTRACKER_TIMEZONE", "").strip() or "UTC"
STATE_DIR_NAME = "AimTrackerSync"
BACKOFF_MIN_SECONDS = 1.0
BACKOFF_MAX_SECONDS = 300.0

# Allow running directly from the repository without installing the package.
_REPO_ROOT = Path(__file__).resolve().parents[1]
_SRC = _REPO_ROOT / "src"
if str(_SRC) not in sys.path:
    sys.path.insert(0, str(_SRC))

from aimtracker.kovaaks import discover_kovaaks_roots, scan_local_installation  # noqa: E402
from aimtracker.receiver_transport import open_receiver, validate_receiver_url  # noqa: E402


class ClientError(Exception):
    def __init__(self, code: str, message: str, status: int | None = None, retryable: bool = False) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status
        self.retryable = retryable


def now_ms() -> int:
    return int(time.time() * 1000)


def state_dir() -> Path:
    override = os.getenv("AIMTRACKER_SYNC_STATE_DIR", "").strip()
    if override:
        return Path(override).expanduser()
    if os.name == "nt":
        base = os.getenv("LOCALAPPDATA", "").strip() or str(Path.home() / "AppData" / "Local")
        return Path(base) / STATE_DIR_NAME
    return Path.home() / ".local" / "state" / STATE_DIR_NAME


def language() -> str:
    configured = os.getenv("AIMTRACKER_SYNC_LANGUAGE", "").strip().lower()
    if configured in {"en", "es"}:
        return configured
    try:
        saved = (state_dir() / "language.txt").read_text(encoding="utf-8").strip()
        if saved in {"en", "es"}:
            return saved
    except (OSError, UnicodeError):
        pass
    return "es" if (locale.getlocale()[0] or "").lower().startswith(("es", "spanish")) else "en"


def tr(es: str, en: str) -> str:
    return es if language() == "es" else en


def state_path() -> Path:
    return state_dir() / "state.json"


def log_path() -> Path:
    return state_dir() / "sync.log"


def write_log(message: str) -> None:
    """Append a short, secret-free line to the local log (ops only)."""
    try:
        directory = state_dir()
        directory.mkdir(parents=True, exist_ok=True)
        path = log_path()
        if path.exists() and path.stat().st_size > 512 * 1024:
            path.write_text("", encoding="utf-8")
        stamp = datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
        with path.open("a", encoding="utf-8") as handle:
            handle.write(f"{stamp} {message}\n")
    except OSError:
        pass


class _DataBlob(ctypes.Structure):
    _fields_ = [("cbData", ctypes.c_uint32), ("pbData", ctypes.POINTER(ctypes.c_char))]


def _dpapi_protect(data: bytes) -> bytes | None:
    if os.name != "nt":
        return None
    try:
        crypt32 = ctypes.windll.crypt32
        kernel32 = ctypes.windll.kernel32
        buffer = ctypes.create_string_buffer(data, len(data))
        blob_in = _DataBlob(len(data), ctypes.cast(buffer, ctypes.POINTER(ctypes.c_char)))
        blob_out = _DataBlob()
        crypt32.CryptProtectData.argtypes = [
            ctypes.POINTER(_DataBlob),
            ctypes.c_void_p,
            ctypes.c_void_p,
            ctypes.c_void_p,
            ctypes.c_void_p,
            ctypes.c_uint32,
            ctypes.POINTER(_DataBlob),
        ]
        crypt32.CryptProtectData.restype = ctypes.c_int
        # CRYPTPROTECT_UI_FORBIDDEN = 0x1 (no prompts, user-scoped)
        ok = crypt32.CryptProtectData(ctypes.byref(blob_in), None, None, None, None, 0x1, ctypes.byref(blob_out))
        if not ok:
            return None
        try:
            return ctypes.string_at(blob_out.pbData, blob_out.cbData)
        finally:
            kernel32.LocalFree.argtypes = [ctypes.c_void_p]
            kernel32.LocalFree.restype = ctypes.c_void_p
            kernel32.LocalFree(ctypes.cast(blob_out.pbData, ctypes.c_void_p))
    except Exception:
        return None


def _dpapi_unprotect(data: bytes) -> bytes | None:
    if os.name != "nt":
        return None
    try:
        crypt32 = ctypes.windll.crypt32
        kernel32 = ctypes.windll.kernel32
        buffer = ctypes.create_string_buffer(data, len(data))
        blob_in = _DataBlob(len(data), ctypes.cast(buffer, ctypes.POINTER(ctypes.c_char)))
        blob_out = _DataBlob()
        crypt32.CryptUnprotectData.argtypes = [
            ctypes.POINTER(_DataBlob),
            ctypes.c_void_p,
            ctypes.c_void_p,
            ctypes.c_void_p,
            ctypes.c_void_p,
            ctypes.c_uint32,
            ctypes.POINTER(_DataBlob),
        ]
        crypt32.CryptUnprotectData.restype = ctypes.c_int
        ok = crypt32.CryptUnprotectData(ctypes.byref(blob_in), None, None, None, None, 0x1, ctypes.byref(blob_out))
        if not ok:
            return None
        try:
            return ctypes.string_at(blob_out.pbData, blob_out.cbData)
        finally:
            kernel32.LocalFree.argtypes = [ctypes.c_void_p]
            kernel32.LocalFree.restype = ctypes.c_void_p
            kernel32.LocalFree(ctypes.cast(blob_out.pbData, ctypes.c_void_p))
    except Exception:
        return None


def protect_token(token: str) -> dict[str, str]:
    """Encrypt the device token with Windows DPAPI (user scope) when available."""
    raw = token.encode("utf-8")
    protected = _dpapi_protect(raw)
    if protected is not None:
        return {"scheme": "dpapi", "data": base64.b64encode(protected).decode("ascii")}
    if os.name == "nt":
        raise ClientError(
            "token_protection_failed",
            tr(
                "Windows no pudo cifrar la credencial del dispositivo.",
                "Windows could not encrypt the device credential.",
            ),
        )
    # Non-Windows fallback (used only by developer tests/CLI on other OS).
    return {"scheme": "plain", "data": base64.b64encode(raw).decode("ascii")}


def unprotect_token(payload: Any) -> str | None:
    if not isinstance(payload, dict):
        return None
    data = payload.get("data")
    if not isinstance(data, str):
        return None
    try:
        raw = base64.b64decode(data.encode("ascii"))
    except Exception:
        return None
    if payload.get("scheme") == "dpapi":
        decoded = _dpapi_unprotect(raw)
        return decoded.decode("utf-8") if decoded is not None else None
    if payload.get("scheme") == "plain":
        try:
            return raw.decode("utf-8")
        except UnicodeDecodeError:
            return None
    return None


def load_state() -> dict[str, Any]:
    path = state_path()
    if not path.is_file():
        return {}
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError):
        return {}
    if not isinstance(value, dict):
        return {}
    if "tokenProtected" in value and not value.get("token"):
        protected = value.pop("tokenProtected", None)
        decoded = unprotect_token(protected)
        if decoded:
            value["token"] = decoded
        else:
            value["tokenDecryptFailed"] = True
    else:
        value.pop("tokenProtected", None)
    return value


def save_state(state: dict[str, Any]) -> None:
    directory = state_dir()
    directory.mkdir(parents=True, exist_ok=True)
    path = state_path()
    storage_state = {
        key: value for key, value in state.items() if key not in {"token", "tokenProtected", "tokenDecryptFailed"}
    }
    token = state.get("token")
    if isinstance(token, str) and token:
        storage_state["tokenProtected"] = protect_token(token)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=directory, delete=False) as handle:
        tmp = Path(handle.name)
        json.dump(storage_state, handle, ensure_ascii=False, indent=2)
    try:
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def public_state(state: dict[str, Any]) -> dict[str, Any]:
    """State copy safe for status output: never includes the device token."""
    return {key: value for key, value in state.items() if key not in {"token", "tokenProtected"}}


def install_id_for(roots: list[Any]) -> str:
    """Distinguish identical Steam paths on different PCs without hardware IDs."""
    if not roots:
        return ""
    directory = state_dir()
    directory.mkdir(parents=True, exist_ok=True)
    salt_path = directory / "installation.seed"
    try:
        with salt_path.open("xb") as stream:
            stream.write(secrets.token_bytes(32))
    except FileExistsError:
        pass
    salt = salt_path.read_bytes()
    if len(salt) != 32:
        raise ClientError("invalid_install_seed", tr("Identificador local dañado.", "Damaged installation identifier."))
    basis = "|".join(sorted(str(Path(root.game_dir).resolve()).casefold() for root in roots))
    return "install_" + hashlib.sha256(salt + basis.encode("utf-8")).hexdigest()[:20]


def count_local_steam_profiles() -> int:
    """Count Steam profile folders in KovaaK's local saves; never stores IDs."""
    from aimtracker.kovaaks import steam_profile_count

    try:
        return steam_profile_count()
    except OSError as exc:
        raise ClientError(
            "profile_check_failed", tr("No se pudieron verificar los perfiles.", "Could not verify profiles.")
        ) from exc


def require_private_installation(state: dict[str, Any] | None = None) -> int:
    """Before pairing, scanning or retrying, refuse ambiguous ownership."""
    count = count_local_steam_profiles()
    previous = (state or {}).get("sharedSteamProfiles", 0)
    if count > 1 or type(previous) is not int or previous > 1:
        raise ClientError(
            "shared_profiles",
            tr(
                "Varios perfiles de Steam. Sincronización bloqueada. Usa una cuenta de Windows y una instalación separadas.",
                "Multiple Steam profiles. Sync blocked. Use a separate Windows account and game installation.",
            ),
        )
    return count


def http_json(
    method: str,
    url: str,
    *,
    body: dict[str, Any] | None = None,
    token: str | None = None,
    timeout: float = 20.0,
) -> dict[str, Any]:
    headers = {
        "Accept": "application/json",
        "User-Agent": f"AimTracker-KovaaKs-Sync/{CLIENT_VERSION}",
        "X-AimTracker-Contract": "1",
    }
    data: bytes | None = None
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    if token:
        headers["Authorization"] = f"Bearer {token}"
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with open_receiver(request, timeout=timeout) as response:
            raw = response.read()
            parsed = json.loads(raw.decode("utf-8")) if raw else {}
            return parsed if isinstance(parsed, dict) else {}
    except urllib.error.HTTPError as exc:
        raw = b""
        try:
            raw = exc.read()
        except Exception:
            pass
        payload: dict[str, Any] = {}
        try:
            decoded = json.loads(raw.decode("utf-8"))
            if isinstance(decoded, dict):
                payload = decoded
        except Exception:
            payload = {}
        code = str(payload.get("code") or f"http_{exc.code}")
        detail = str(
            payload.get("detail")
            or tr(f"El servidor respondió {exc.code}.", f"The receiver returned status {exc.code}.")
        )
        if language() == "en":
            detail = {
                "invalid_token": "Invalid device token. Pair again.",
                "device_revoked": "Device revoked. Pair again.",
                "pairing_code_invalid": "Invalid code. Ask your coach for a new code.",
                "pairing_code_expired": "Code expired. Ask your coach for a new code.",
                "pairing_code_used": "Code already used. Ask your coach for a new code.",
                "rate_limited": "Too many requests. Wait one minute before retrying.",
                "shared_install_conflict": "This installation belongs to another player.",
            }.get(code, f"Receiver error {exc.code} ({code})")
        retryable = exc.code >= 500 or exc.code in {408, 429}
        raise ClientError(code, detail, exc.code, retryable) from exc
    except urllib.error.URLError as exc:
        raise ClientError(
            "network_unreachable",
            tr(f"No se pudo contactar al receptor: {exc.reason}", f"Cannot reach the receiver: {exc.reason}"),
            None,
            True,
        ) from exc
    except TimeoutError as exc:
        raise ClientError(
            "network_timeout", tr("El receptor no respondió a tiempo.", "Receiver timed out."), None, True
        ) from exc
    except ValueError as exc:
        raise ClientError(
            "invalid_server_response",
            tr("El receptor devolvió una respuesta ilegible.", "Invalid receiver response or address."),
            None,
            True,
        ) from exc


def normalize_server(server: str) -> str:
    value = server.strip().rstrip("/")
    if not value:
        raise ClientError(
            "invalid_server", tr("Indica la dirección del receptor (--server).", "Enter a receiver address (--server).")
        )
    if not value.startswith(("http://", "https://")):
        value = "http://" + value
    try:
        return validate_receiver_url(value)
    except ValueError as exc:
        raise ClientError(
            "invalid_server",
            tr(
                "Usa HTTPS o HTTP local sin credenciales en la dirección.",
                "Use HTTPS or local HTTP without embedded credentials.",
            ),
        ) from exc


def validate_timezone(name: str) -> None:
    try:
        ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError) as exc:
        raise ClientError(
            "invalid_timezone",
            tr(
                "Escribe una zona horaria IANA válida, por ejemplo Europe/Madrid.",
                "Enter a valid IANA time zone such as Europe/Madrid.",
            ),
        ) from exc


def paired_server(state: dict[str, Any], server: str | None) -> str:
    original = normalize_server(state.get("serverUrl") or "")
    if server and normalize_server(server) != original:
        raise ClientError(
            "server_changed",
            tr("Vuelve a vincular el dispositivo para cambiar de receptor.", "Pair again to change receivers."),
        )
    return original


def consent_text() -> str:
    if language() == "en":
        return (
            "AimTracker sync consent\n"
            "Reads KovaaK's CSV and PERF files and sends scenario names, hashes, start times, scores, "
            "accuracy, kills, shots, damage, TTK, pauses, game and client versions, device alias, "
            "installation hash and Steam profile count to your selected receiver. "
            "It does not change the game or request Steam credentials. Run revoke to disconnect."
        )
    return (
        "CONSENTIMIENTO DE SINCRONIZACIÓN CON AIMTRACKER\n"
        "- Este cliente leerá únicamente los archivos oficiales de KovaaK's:\n"
        "  stats\\* Stats.csv y performances\\* Performance.perf dentro de la carpeta del juego.\n"
        "- Enviará al receptor indicado: nombre del escenario, hash, fecha de inicio, puntuación,\n"
        "  precisión y estadísticas del intento (kills, disparos, daño, TTK, pausas), e identificadores\n"
        "  técnicos del dispositivo (alias, versión, hash de instalación y número de perfiles).\n"
        "- No lee contraseñas, cookies, credenciales de Steam, archivos personales ni el escritorio.\n"
        "- No modifica KovaaK's ni requiere permisos de administrador.\n"
        "- Puedes revocar este dispositivo desde AimTracker o con el comando 'revoke'.\n"
    )


def discover_roots_or_raise(explicit: list[str] | None = None) -> list[Any]:
    roots = discover_kovaaks_roots(explicit or None)
    if not roots:
        raise ClientError(
            "kovaaks_not_found",
            tr(
                "No se encontró la carpeta de KovaaK's. Verifica la instalación de Steam o usa --root.",
                "KovaaK's not found. Check the Steam installation or specify --root.",
            ),
        )
    if len(roots) != 1:
        raise ClientError(
            "multiple_installations",
            tr(
                "Elige una sola instalación mediante AIMTRACKER_KOVAAKS_ROOTS.",
                "Select a single game installation using AIMTRACKER_KOVAAKS_ROOTS.",
            ),
        )
    return roots


def build_attempt_payload(attempt: dict[str, Any]) -> dict[str, Any]:
    return {
        "sourceKey": attempt.get("source_key"),
        "scenarioName": attempt.get("scenario_name"),
        "scenarioHash": attempt.get("scenario_hash") or "",
        "scenarioKey": attempt.get("scenario_key"),
        "challengeStartUtcMs": attempt.get("challenge_start_utc_ms"),
        "challengeEndUtcMs": attempt.get("challenge_end_utc_ms"),
        "durationSeconds": attempt.get("duration_seconds"),
        "score": attempt.get("score"),
        "accuracy": attempt.get("accuracy"),
        "kills": attempt.get("kills"),
        "deaths": attempt.get("deaths"),
        "shotsFired": attempt.get("shots_fired"),
        "shotsHit": attempt.get("shots_hit"),
        "shotsMissed": attempt.get("shots_missed"),
        "damageDone": attempt.get("damage_done"),
        "damagePossible": attempt.get("damage_possible"),
        "avgTtk": attempt.get("avg_ttk"),
        "overshots": attempt.get("overshots"),
        "pauses": attempt.get("pauses"),
        "gameVersion": attempt.get("game_version") or "",
        "source": attempt.get("source") or "csv+perf",
        "confidence": attempt.get("confidence") or "probable",
        "eligible": bool(attempt.get("eligible")),
        "incomplete": bool(attempt.get("incomplete")),
        "warnings": attempt.get("warnings") if isinstance(attempt.get("warnings"), list) else [],
    }


def attempt_fingerprint(attempt: dict[str, Any]) -> str:
    def pick(*names: str) -> Any:
        for key in names:
            if key in attempt:
                return attempt[key]
        return ""

    basis = "|".join(
        [
            str(pick("source_key", "sourceKey")),
            str(pick("confidence")),
            str(pick("score")),
            str(pick("challenge_start_utc_ms", "challengeStartUtcMs")),
        ]
    )
    return hashlib.sha256(basis.encode("utf-8")).hexdigest()[:24]


def scan_for_sync(
    roots: list[Any],
    *,
    timezone_name: str = DEFAULT_TIMEZONE,
    guard_ms: int = 1500,
    now: int | None = None,
) -> dict[str, Any]:
    """Scan roots read-only and prepare an upload summary."""
    require_private_installation()
    explicit = [root.game_dir for root in roots]
    result = scan_local_installation(
        explicit_roots=explicit,
        timezone_name=timezone_name,
        guard_ms=guard_ms,
        now_ms=now,
    )
    from aimtracker.kovaaks import mixed_profile_results

    if len(roots) != 1 or mixed_profile_results(result):
        raise ClientError("shared_profiles", tr("Se detectaron resultados mezclados.", "Mixed results detected."))
    rejected_summary: dict[str, int] = {}
    for item in result.get("rejected", []):
        reason = str(item.get("reason") or "unknown").split(":", 1)[0]
        rejected_summary[reason] = rejected_summary.get(reason, 0) + 1
    eligible = [
        build_attempt_payload(attempt)
        for attempt in result.get("attempts", [])
        if attempt.get("eligible") and attempt.get("score") is not None
    ]
    return {
        "attempts": eligible,
        "rejectedCount": len(result.get("rejected", [])),
        "rejectedSummary": rejected_summary,
        "filesScanned": int(result.get("files_scanned", 0)),
        "fullScan": bool(result.get("full_scan", True)),
        "coverageStartUtcMs": result.get("coverage_start_utc_ms"),
        "coverageEndUtcMs": result.get("coverage_end_utc_ms"),
        "warnings": result.get("warnings", []),
        "scannedAtMs": result.get("scanned_at_ms", now_ms()),
    }


def build_batch_payload(
    *,
    attempts: list[dict[str, Any]],
    scan: dict[str, Any],
    shared_steam_profiles: int,
    roots: list[Any],
    state: dict[str, Any],
) -> dict[str, Any]:
    fingerprints = sorted(attempt_fingerprint(attempt) for attempt in attempts)
    basis = "|".join(
        [
            str(state.get("deviceId", "")),
            str(scan.get("coverageStartUtcMs")),
            str(scan.get("coverageEndUtcMs")),
            "1" if scan.get("fullScan") else "0",
            str(scan.get("rejectedCount", 0)),
            *fingerprints,
        ]
    )
    client_batch_id = "cli_" + hashlib.sha256(basis.encode("utf-8")).hexdigest()[:24]
    return {
        "clientBatchId": client_batch_id,
        "source": "sync-client",
        "scannedAtMs": scan.get("scannedAtMs", now_ms()),
        "fullScan": bool(scan.get("fullScan", True)),
        "coverageStartUtcMs": scan.get("coverageStartUtcMs"),
        "coverageEndUtcMs": scan.get("coverageEndUtcMs"),
        "filesScanned": int(scan.get("filesScanned", 0)),
        "sharedSteamProfiles": int(shared_steam_profiles),
        "appVersion": CLIENT_VERSION,
        "attempts": attempts,
        "rejectedCount": int(scan.get("rejectedCount", 0)),
        "rejectedSummary": scan.get("rejectedSummary", {}),
    }


def pair(args: argparse.Namespace) -> int:
    server = normalize_server(args.server)
    validate_timezone(args.timezone or DEFAULT_TIMEZONE)
    if not args.accept_consent:
        if sys.stdin.isatty():
            print(consent_text())
            answer = (
                input(
                    tr(
                        "¿Aceptas vincular esta computadora con el coach? [s/N]: ",
                        "Pair this computer with your coach? [y/N]: ",
                    )
                )
                .strip()
                .lower()
            )
            if answer not in {"s", "si", "sí", "y", "yes"}:
                print(tr("Vinculación cancelada.", "Pairing cancelled."))
                return 1
        else:
            raise ClientError(
                "consent_required",
                tr(
                    "Acepta explícitamente el consentimiento agregando --accept-consent.",
                    "Provide explicit consent with --accept-consent.",
                ),
            )
    roots = discover_roots_or_raise(args.root)
    steam_profiles = require_private_installation()
    response = http_json(
        "POST",
        f"{server}/api/device/pair",
        body={
            "code": args.code,
            "deviceName": args.name or "Sync PC",
            "platform": platform.system().lower(),
            "installId": install_id_for(roots),
            "sharedSteamProfiles": steam_profiles,
            "appVersion": CLIENT_VERSION,
        },
    )
    state = {
        "consentAcceptedAtMs": now_ms(),
        "serverUrl": server,
        "token": response["token"],
        "deviceId": response["deviceId"],
        "playerId": response["playerId"],
        "playerName": response.get("playerName", ""),
        "pairedAtMs": response.get("pairedAtMs", now_ms()),
        "lastSyncAtMs": None,
        "lastError": None,
        "uploaded": {},
        "pendingBatches": [],
        "timezone": args.timezone or DEFAULT_TIMEZONE,
        "roots": [str(root.game_dir) for root in roots],
        "sharedSteamProfiles": steam_profiles,
    }
    save_state(state)
    print(
        tr(
            f"Dispositivo vinculado a {state['playerName'] or state['playerId']}.",
            f"Device paired with {state['playerName'] or state['playerId']}.",
        )
    )
    print(tr(f"Carpetas de KovaaK's: {', '.join(state['roots'])}", f"KovaaK's folders: {', '.join(state['roots'])}"))
    write_log("paired")
    if not args.no_initial_sync:
        return sync(args, state_override=state)
    return 0


def sync(args: argparse.Namespace, state_override: dict[str, Any] | None = None) -> int:
    state = state_override if state_override is not None else load_state()
    if not state.get("token"):
        raise ClientError(
            "not_paired",
            tr(
                "Este dispositivo aún no está vinculado. Ejecuta 'pair' con el código del coach.",
                "Device not paired. Run 'pair' with your coach's code.",
            ),
        )
    require_private_installation(state)
    server = paired_server(state, args.server)
    roots = discover_roots_or_raise(getattr(args, "root", None) or state.get("roots"))
    timezone_name = getattr(args, "timezone", None) or state.get("timezone") or DEFAULT_TIMEZONE
    validate_timezone(timezone_name)
    pre_scanned = getattr(args, "pre_scanned", None)
    if pre_scanned is not None:
        scan = pre_scanned
    else:
        try:
            scan = scan_for_sync(
                roots,
                timezone_name=timezone_name,
                guard_ms=int(getattr(args, "guard_ms", 1500)),
            )
        except Exception as exc:
            raise ClientError(
                "scan_failed",
                tr(f"No se pudieron leer los archivos de KovaaK's: {exc}", f"Could not read KovaaK's results: {exc}"),
            ) from exc
    state["lastScan"] = {
        "filesScanned": scan.get("filesScanned", 0),
        "eligibleAttempts": len(scan.get("attempts", [])),
        "rejectedCount": scan.get("rejectedCount", 0),
        "rejectedSummary": scan.get("rejectedSummary", {}),
        "coverageStartUtcMs": scan.get("coverageStartUtcMs"),
        "coverageEndUtcMs": scan.get("coverageEndUtcMs"),
        "scannedAtMs": scan.get("scannedAtMs"),
    }

    uploaded: dict[str, Any] = state.get("uploaded") if isinstance(state.get("uploaded"), dict) else {}
    pending: list[dict[str, Any]] = state.get("pendingBatches") if isinstance(state.get("pendingBatches"), list) else []
    pending_fingerprints: set[str] = set()
    for batch in pending:
        for attempt in batch.get("attempts", []):
            if isinstance(attempt, dict):
                pending_fingerprints.add(str(attempt.get("_fingerprint", "")))

    new_attempts: list[dict[str, Any]] = []
    new_fingerprints: list[str] = []
    for attempt in scan["attempts"]:
        fingerprint = attempt_fingerprint(attempt)
        if fingerprint in uploaded or fingerprint in pending_fingerprints:
            continue
        enriched = dict(attempt)
        enriched["_fingerprint"] = fingerprint
        new_attempts.append(enriched)
        new_fingerprints.append(fingerprint)

    if new_attempts or not pending:
        # Send a batch when there is new data, or a first full-scan manifest so
        # the coach sees coverage even if the player has not trained yet.
        if new_attempts or not state.get("initialScanSent"):
            # Use bounded batches without discarding older offline results.
            for start in range(0, max(1, len(new_attempts)), 1000):
                batch = build_batch_payload(
                    attempts=new_attempts[start : start + 1000],
                    scan={**scan, "fullScan": scan.get("fullScan", True) and start + 1000 >= len(new_attempts)},
                    shared_steam_profiles=int(state.get("sharedSteamProfiles") or 0),
                    roots=roots,
                    state=state,
                )
                batch["_fingerprints"] = new_fingerprints[start : start + 1000]
                pending.append(batch)
            state["initialScanSent"] = True
            state["pendingBatches"] = pending
            save_state(state)

    sent = 0
    while pending:
        require_private_installation(state)
        batch = pending[0]
        require_private_installation(batch)
        wire_batch = {
            key: value
            for key, value in batch.items()
            if not key.startswith("_") and key not in {"kovaaksRoot", "kovaaks_root"}
        }
        wire_attempts = [
            {
                key: value
                for key, value in attempt.items()
                if not key.startswith("_") and key not in {"sourceFiles", "source_files"}
            }
            for attempt in wire_batch.get("attempts", [])
        ]
        wire_batch["attempts"] = wire_attempts
        try:
            response = http_json("POST", f"{server}/api/device/upload", body=wire_batch, token=state["token"])
        except ClientError as exc:
            state["lastError"] = {"code": exc.code, "message": exc.message, "atMs": now_ms()}
            state["pendingBatches"] = pending
            save_state(state)
            write_log(f"sync_error code={exc.code} status={exc.status} retryable={exc.retryable}")
            print(tr(f"No se pudo sincronizar: {exc.message}", f"Sync failed: {exc.message}"))
            if exc.retryable:
                return 2
            if exc.code in {
                "invalid_token",
                "device_revoked",
                "pairing_code_invalid",
                "pairing_code_expired",
                "pairing_code_used",
            }:
                state["revoked"] = True
                save_state(state)
            return 2
        for fingerprint in batch.get("_fingerprints", []):
            uploaded[str(fingerprint)] = now_ms()
        pending.pop(0)
        sent += 1
        state["uploaded"] = uploaded
        state["pendingBatches"] = pending
        state["lastSyncAtMs"] = now_ms()
        state["lastError"] = None
        state["coverageStartUtcMs"] = response.get("coverageStartUtcMs", state.get("coverageStartUtcMs"))
        state["coverageEndUtcMs"] = response.get("coverageEndUtcMs", state.get("coverageEndUtcMs"))
        state["lastResponse"] = {
            "batchId": response.get("batchId"),
            "accepted": response.get("accepted"),
            "updated": response.get("updated"),
            "duplicates": response.get("duplicates"),
            "rejected": response.get("rejected"),
            "replayed": response.get("replayed", False),
            "persistedTotal": response.get("persistedTotal"),
        }
        save_state(state)

    try:
        status = http_json(
            "POST", f"{server}/api/device/heartbeat", body={"appVersion": CLIENT_VERSION}, token=state["token"]
        )
        state["lastHeartbeatAtMs"] = status.get("serverTimeMs", now_ms())
        state["revoked"] = False
        save_state(state)
    except ClientError as exc:
        if exc.code in {"invalid_token", "device_revoked"}:
            state["revoked"] = True
            state["lastError"] = {"code": exc.code, "message": exc.message, "atMs": now_ms()}
            save_state(state)
            write_log(f"heartbeat_rejected code={exc.code}")
            print(
                tr(
                    f"El dispositivo fue revocado o el token ya no es válido: {exc.message}",
                    f"Device revoked or token invalid: {exc.message}",
                )
            )
            return 2
        if exc.retryable:
            state["lastError"] = {"code": exc.code, "message": exc.message, "atMs": now_ms()}
            save_state(state)
        print(
            tr(
                f"Aviso: heartbeat no disponible ({exc.message}). Los archivos siguen en cola local.",
                f"Heartbeat unavailable ({exc.message}). Files remain queued locally.",
            )
        )

    message = tr(
        f"Sincronización correcta: {sent} lote(s), {len(new_attempts)} intento(s) nuevo(s), "
        f"{scan['rejectedCount']} archivo(s) rechazado(s), {len(pending)} lote(s) pendiente(s).",
        f"Sync complete. Batches sent: {sent}, new attempts: {len(new_attempts)}, rejected files: {scan['rejectedCount']}, pending batches: {len(pending)}.",
    )
    state["lastSyncMessage"] = message
    save_state(state)
    write_log(f"sync_ok batches={sent} new={len(new_attempts)} rejected={scan['rejectedCount']} pending={len(pending)}")
    print(message)
    return 0


def status(args: argparse.Namespace) -> int:
    state = load_state()
    print(json.dumps(public_state(state), ensure_ascii=False, indent=2))
    if state.get("token") and not args.local_only:
        server = paired_server(state, args.server)
        try:
            remote = http_json("GET", f"{server}/api/device/status", token=state["token"])
            print(tr("Estado del receptor:", "Receiver status"))
            print(json.dumps(remote, ensure_ascii=False, indent=2))
        except ClientError as exc:
            print(tr(f"Receptor no disponible: {exc.message}", f"Receiver unavailable: {exc.message}"))
            return 2 if not exc.retryable else 0
    return 0


def revoke(args: argparse.Namespace) -> int:
    state = load_state()
    if not state.get("token"):
        print(tr("No hay dispositivo vinculado en esta computadora.", "No paired device on this computer."))
        return 1
    server = paired_server(state, args.server)
    try:
        http_json(
            "POST", f"{server}/api/device/revoke", body={"reason": "revocado desde el cliente"}, token=state["token"]
        )
    except ClientError as exc:
        if exc.status != 401:
            raise
    state["revoked"] = True
    state["token"] = ""
    state["pendingBatches"] = []
    save_state(state)
    print(tr("Dispositivo revocado. La vinculación local fue eliminada.", "Device revoked and local pairing removed."))
    write_log("device_revoked_from_client")
    return 0


def watch(args: argparse.Namespace) -> int:
    backoff = BACKOFF_MIN_SECONDS
    while True:
        try:
            code = sync(args)
            if code == 0:
                backoff = BACKOFF_MIN_SECONDS
            else:
                backoff = min(BACKOFF_MAX_SECONDS, max(backoff * 2, BACKOFF_MIN_SECONDS))
        except ClientError as exc:
            if exc.code == "not_paired":
                print(exc.message)
                return 2
            print(f"Error: {exc.message}")
            write_log(f"watch_error code={exc.code}")
            backoff = min(BACKOFF_MAX_SECONDS, max(backoff * 2, BACKOFF_MIN_SECONDS))
        except KeyboardInterrupt:
            print(tr("Sincronización detenida.", "Sync stopped."))
            return 0
        try:
            time.sleep(args.interval if backoff == BACKOFF_MIN_SECONDS else backoff)
        except KeyboardInterrupt:
            print(tr("Sincronización detenida.", "Sync stopped."))
            return 0


def startup_file() -> Path:
    appdata = os.getenv("APPDATA", "").strip() or str(Path.home() / "AppData" / "Roaming")
    return Path(appdata) / "Microsoft" / "Windows" / "Start Menu" / "Programs" / "Startup" / "AimTrackerSync.cmd"


def install_startup() -> int:
    if os.name != "nt":
        print(
            tr(
                "El inicio automático solo está disponible en Windows.",
                "Automatic startup is available only on Windows.",
            )
        )
        return 1
    if not state_path().is_file():
        print(tr("Primero vincula el dispositivo con 'pair'.", "Pair this device first using 'pair'."))
        return 1
    script = Path(__file__).resolve()
    python = Path(sys.executable).resolve()
    target = startup_file()
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(
        f'@echo off\r\nstart "" /min "{python}" "{script}" watch --interval 30\r\n',
        encoding="utf-8",
    )
    print(tr(f"Inicio automático instalado: {target}", f"Automatic startup installed: {target}"))
    print(
        tr(
            "Se ejecutará en segundo plano al iniciar sesión Windows (sin privilegios de administrador).",
            "Runs in the background at Windows sign-in without administrator privileges.",
        )
    )
    return 0


def remove_startup() -> int:
    target = startup_file()
    if target.exists():
        target.unlink()
        print(tr(f"Inicio automático eliminado: {target}", f"Automatic startup removed: {target}"))
    else:
        print(tr("No había inicio automático instalado.", "Automatic startup was not enabled."))
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description=tr("Cliente ligero de sincronización KovaaK's → AimTracker", "KovaaK's results sync for AimTracker")
    )
    parser.add_argument("--version", action="version", version=f"%(prog)s {CLIENT_VERSION}")
    parser.add_argument(
        "--install-startup",
        action="store_true",
        help=tr("Instala el inicio automático opcional en Windows", "Enable optional startup on Windows"),
    )
    parser.add_argument(
        "--remove-startup", action="store_true", help=tr("Quita el inicio automático", "Disable automatic startup")
    )
    sub = parser.add_subparsers(dest="command")

    pair_parser = sub.add_parser(
        "pair", help=tr("Vincula esta PC con un código de un solo uso", "Pair this PC with a single-use code")
    )
    pair_parser.add_argument("--server", required=True)
    pair_parser.add_argument("--code", required=True)
    pair_parser.add_argument("--name", default="")
    pair_parser.add_argument("--timezone", default=DEFAULT_TIMEZONE)
    pair_parser.add_argument("--root", action="append")
    pair_parser.add_argument("--accept-consent", action="store_true")
    pair_parser.add_argument("--no-initial-sync", action="store_true")

    sync_parser = sub.add_parser("sync", help=tr("Escanea y sube intentos nuevos", "Scan and upload new attempts"))
    sync_parser.add_argument("--server")
    sync_parser.add_argument("--timezone")
    sync_parser.add_argument("--root", action="append")
    sync_parser.add_argument("--guard-ms", type=int, default=1500)
    sync_parser.add_argument("--once", action="store_true")

    status_parser = sub.add_parser(
        "status", help=tr("Muestra estado local y del receptor", "Show device and receiver status")
    )
    status_parser.add_argument("--server")
    status_parser.add_argument("--local-only", action="store_true")

    revoke_parser = sub.add_parser("revoke", help=tr("Revoca este dispositivo", "Revoke this device"))
    revoke_parser.add_argument("--server")

    watch_parser = sub.add_parser(
        "watch", help=tr("Sincroniza periódicamente en segundo plano", "Sync periodically in the background")
    )
    watch_parser.add_argument("--server")
    watch_parser.add_argument("--timezone")
    watch_parser.add_argument("--root", action="append")
    watch_parser.add_argument("--guard-ms", type=int, default=1500)
    watch_parser.add_argument("--interval", type=float, default=30.0)
    watch_parser.add_argument("--once", action="store_true")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        if args.install_startup:
            return install_startup()
        if args.remove_startup:
            return remove_startup()
        if args.command == "pair":
            return pair(args)
        if args.command == "sync":
            return sync(args)
        if args.command == "status":
            return status(args)
        if args.command == "revoke":
            return revoke(args)
        if args.command == "watch":
            return watch(args)
        parser.print_help()
        return 0
    except ClientError as exc:
        print(f"Error: {exc.message}", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        print(tr("Cancelado.", "Cancelled."))
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
