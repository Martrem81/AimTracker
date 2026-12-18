"""SQLite store, pairing and upload ingestion for KovaaK's sync devices.

Sync receiver data layer.

This module is deliberately independent from the browser workspace: it is the
durable reception point for lightweight clients running on players' PCs, and
the main AimTracker API reads the same database to pull received attempts into
the local workspace.

Security and privacy rules:
* Pairing codes are high-entropy, single-use and expire after 15 minutes.
  Only their SHA-256 hash is stored; the plaintext is shown once to the coach.
* Device tokens are 256-bit random values returned once at pairing; only their
  SHA-256 hash is stored. Revocation takes effect on the next request.
* A device is bound to exactly one player id. Uploads that try to carry a
  different ``player_id`` are refused; the server always sets the player from
  the authenticated device.
* The server never stores Steam credentials, passwords, cookies, game
  executables, or unrelated files. Attempt fields mirror the documented
  KovaaK's statistics files (see ``kovaaks.py``).
* The database is local SQLite (WAL). No public listener is opened by this
  module; deployment notes live in README.md.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import secrets
import sqlite3
import threading
import time
from collections.abc import Iterable
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from .paths import data_root

DEFAULT_DB_FILENAME = "mechanical_training.sqlite3"
SCHEMA_VERSION = 2
PAIRING_TTL_MS = 15 * 60 * 1000
MAX_BATCH_ATTEMPTS = 5000
MAX_DEVICE_NAME_LENGTH = 80
MAX_PLAYER_ID_LENGTH = 120
PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
PAIRING_CODE_LENGTH = 10
_CONFIDENCE_RANK = {"unverified": 0, "probable": 1, "confirmed": 2}
_IN_PROCESS_LOCK = threading.RLock()


class MechanicalStoreError(Exception):
    """Domain error with a stable code and HTTP status for the receivers."""

    def __init__(self, code: str, message: str, status_code: int = 400) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code


def resolve_mechanical_db_path(explicit: str | Path | None = None) -> Path:
    """Resolve the SQLite path. ``AIMTRACKER_MECHANICAL_DB`` overrides."""
    if explicit is not None:
        return Path(explicit).expanduser()
    configured = os.getenv("AIMTRACKER_MECHANICAL_DB", "").strip()
    if configured:
        return Path(configured).expanduser()
    return data_root() / "data" / DEFAULT_DB_FILENAME


def _now_ms(now_ms: int | None = None) -> int:
    return int(now_ms if now_ms is not None else time.time() * 1000)


def _hash_secret(value: str) -> str:
    return hashlib.sha256(value.strip().encode("utf-8")).hexdigest()


def _normalize_pairing_code(code: str) -> str:
    return "".join(ch for ch in str(code or "").upper() if ch.isalnum())


def _generate_pairing_code() -> str:
    raw = "".join(secrets.choice(PAIRING_ALPHABET) for _ in range(PAIRING_CODE_LENGTH))
    return f"{raw[:5]}-{raw[5:]}"


def _generate_token() -> str:
    return secrets.token_urlsafe(32)


def _device_id() -> str:
    return "dev_" + secrets.token_hex(8)


def _batch_row_id() -> str:
    return "bat_" + secrets.token_hex(10)


def _sha256_text(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _clean_text(value: Any, max_length: int) -> str:
    if not isinstance(value, str):
        return ""
    return value.strip()[:max_length]


def _finite_or_none(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        number = float(value)
        if math.isfinite(number):
            return number
    return None


def _int_or_none(value: Any) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float) and math.isfinite(value) and value.is_integer():
        return int(value)
    return None


def connect(db_path: str | os.PathLike[str] | None = None) -> sqlite3.Connection:
    path = resolve_mechanical_db_path(db_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(str(path), timeout=10.0, isolation_level=None)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys = ON")
    connection.execute("PRAGMA busy_timeout = 5000")
    connection.execute("PRAGMA journal_mode = WAL")
    _ensure_schema(connection)
    return connection


def _ensure_schema(connection: sqlite3.Connection) -> None:
    current = int(connection.execute("PRAGMA user_version").fetchone()[0])
    if current > SCHEMA_VERSION:
        raise MechanicalStoreError(
            "db_version_future",
            f"La base de entrenamiento mecánico usa la versión {current}; esta app conoce la {SCHEMA_VERSION}.",
            500,
        )
    if current < 1:
        connection.executescript(
            """
            BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS mechanical_profiles (
            player_id TEXT PRIMARY KEY,
            player_name TEXT NOT NULL,
            created_at_ms INTEGER NOT NULL,
            updated_at_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS mechanical_pairing_codes (
            id TEXT PRIMARY KEY,
            code_hash TEXT NOT NULL UNIQUE,
            player_id TEXT NOT NULL REFERENCES mechanical_profiles(player_id),
            player_name TEXT NOT NULL,
            created_at_ms INTEGER NOT NULL,
            expires_at_ms INTEGER NOT NULL,
            used_at_ms INTEGER,
            used_by_device_id TEXT
        );
        CREATE TABLE IF NOT EXISTS mechanical_devices (
            id TEXT PRIMARY KEY,
            player_id TEXT NOT NULL REFERENCES mechanical_profiles(player_id),
            name TEXT NOT NULL,
            platform TEXT NOT NULL DEFAULT '',
            install_id TEXT NOT NULL DEFAULT '',
            shared_steam_profiles INTEGER NOT NULL DEFAULT 0,
            token_hash TEXT NOT NULL UNIQUE,
            status TEXT NOT NULL DEFAULT 'active',
            created_at_ms INTEGER NOT NULL,
            paired_at_ms INTEGER,
            last_seen_at_ms INTEGER,
            last_sync_at_ms INTEGER,
            coverage_start_utc_ms INTEGER,
            coverage_end_utc_ms INTEGER,
            kovaaks_root TEXT NOT NULL DEFAULT '',
            app_version TEXT NOT NULL DEFAULT '',
            revoked_at_ms INTEGER,
            note TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS mechanical_batches (
            id TEXT PRIMARY KEY,
            device_id TEXT REFERENCES mechanical_devices(id),
            player_id TEXT NOT NULL REFERENCES mechanical_profiles(player_id),
            source TEXT NOT NULL,
            client_batch_id TEXT NOT NULL,
            received_at_ms INTEGER NOT NULL,
            full_scan INTEGER NOT NULL DEFAULT 0,
            checksum TEXT NOT NULL,
            files_scanned INTEGER NOT NULL DEFAULT 0,
            count_received INTEGER NOT NULL DEFAULT 0,
            count_new INTEGER NOT NULL DEFAULT 0,
            count_updated INTEGER NOT NULL DEFAULT 0,
            count_duplicates INTEGER NOT NULL DEFAULT 0,
            count_rejected INTEGER NOT NULL DEFAULT 0,
            coverage_start_utc_ms INTEGER,
            coverage_end_utc_ms INTEGER,
            summary_json TEXT NOT NULL DEFAULT '{}'
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_mechanical_batches_idempotent
            ON mechanical_batches(device_id, client_batch_id)
            WHERE device_id IS NOT NULL;
        CREATE TABLE IF NOT EXISTS mechanical_attempts (
            dedupe_key TEXT PRIMARY KEY,
            player_id TEXT NOT NULL REFERENCES mechanical_profiles(player_id),
            device_id TEXT REFERENCES mechanical_devices(id),
            batch_id TEXT REFERENCES mechanical_batches(id),
            source_key TEXT NOT NULL,
            scenario_name TEXT NOT NULL,
            scenario_hash TEXT NOT NULL DEFAULT '',
            scenario_key TEXT NOT NULL,
            challenge_start_utc_ms INTEGER NOT NULL,
            challenge_end_utc_ms INTEGER,
            duration_seconds REAL,
            score REAL NOT NULL,
            accuracy REAL,
            kills REAL,
            deaths REAL,
            shots_fired REAL,
            shots_hit REAL,
            shots_missed REAL,
            damage_done REAL,
            damage_possible REAL,
            avg_ttk REAL,
            overshots REAL,
            pauses REAL,
            game_version TEXT NOT NULL DEFAULT '',
            source TEXT NOT NULL,
            confidence TEXT NOT NULL,
            eligible INTEGER NOT NULL DEFAULT 1,
            incomplete INTEGER NOT NULL DEFAULT 0,
            warnings_json TEXT NOT NULL DEFAULT '[]',
            source_files_json TEXT NOT NULL DEFAULT '[]',
            received_at_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_mechanical_attempts_player_start
            ON mechanical_attempts(player_id, challenge_start_utc_ms);
        CREATE INDEX IF NOT EXISTS idx_mechanical_attempts_received
            ON mechanical_attempts(received_at_ms);
        CREATE TABLE IF NOT EXISTS mechanical_audit (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            at_ms INTEGER NOT NULL,
            actor TEXT NOT NULL,
            event_type TEXT NOT NULL,
            player_id TEXT,
            device_id TEXT,
            detail_json TEXT NOT NULL DEFAULT '{}'
        );
        PRAGMA user_version = 1;
        COMMIT;
        """
        )
        current = 1
    if current < 2:
        connection.executescript(
            """
            BEGIN IMMEDIATE;
            CREATE TABLE IF NOT EXISTS mechanical_plans (
                player_id TEXT PRIMARY KEY REFERENCES mechanical_profiles(player_id),
                plan_json TEXT NOT NULL,
                updated_at_ms INTEGER NOT NULL
            );
            PRAGMA user_version = 2;
            COMMIT;
            """
        )


@contextmanager
def _transaction(connection: sqlite3.Connection):
    connection.execute("BEGIN IMMEDIATE")
    try:
        yield connection
    except Exception:
        connection.execute("ROLLBACK")
        raise
    else:
        connection.execute("COMMIT")


def _audit(
    connection: sqlite3.Connection,
    *,
    at_ms: int,
    actor: str,
    event_type: str,
    player_id: str | None = None,
    device_id: str | None = None,
    detail: dict[str, Any] | None = None,
) -> None:
    connection.execute(
        "INSERT INTO mechanical_audit(at_ms, actor, event_type, player_id, device_id, detail_json) VALUES (?,?,?,?,?,?)",
        (at_ms, actor, event_type, player_id, device_id, json.dumps(detail or {}, ensure_ascii=False)),
    )


def ensure_profile(
    connection: sqlite3.Connection,
    *,
    player_id: str,
    player_name: str,
    now_ms: int | None = None,
) -> None:
    player_id = _clean_text(player_id, MAX_PLAYER_ID_LENGTH)
    player_name = _clean_text(player_name, MAX_DEVICE_NAME_LENGTH) or player_id
    if not player_id:
        raise MechanicalStoreError("invalid_player", "Falta el identificador de la jugadora.", 422)
    now = _now_ms(now_ms)
    connection.execute(
        """
        INSERT INTO mechanical_profiles(player_id, player_name, created_at_ms, updated_at_ms)
        VALUES (?,?,?,?)
        ON CONFLICT(player_id) DO UPDATE SET
            player_name = excluded.player_name,
            updated_at_ms = excluded.updated_at_ms
        """,
        (player_id, player_name, now, now),
    )


def create_pairing_code(
    player_id: str,
    player_name: str,
    *,
    db_path: str | os.PathLike[str] | None = None,
    now_ms: int | None = None,
    ttl_ms: int = PAIRING_TTL_MS,
) -> dict[str, Any]:
    """Create a single-use pairing code for one player. Returns plaintext ONCE."""
    player_id = _clean_text(player_id, MAX_PLAYER_ID_LENGTH)
    player_name = _clean_text(player_name, MAX_DEVICE_NAME_LENGTH) or player_id
    if not player_id:
        raise MechanicalStoreError("invalid_player", "Selecciona una jugadora antes de crear el código.", 422)
    now = _now_ms(now_ms)
    with _IN_PROCESS_LOCK:
        connection = connect(db_path)
        try:
            with _transaction(connection):
                ensure_profile(connection, player_id=player_id, player_name=player_name, now_ms=now)
                # Retire previous unused codes for the same player to keep the
                # intended binding unambiguous.
                connection.execute(
                    "UPDATE mechanical_pairing_codes SET expires_at_ms = ? WHERE player_id = ? AND used_at_ms IS NULL AND expires_at_ms > ?",
                    (now, player_id, now),
                )
                code = _generate_pairing_code()
                code_id = "pair_" + secrets.token_hex(8)
                connection.execute(
                    """
                    INSERT INTO mechanical_pairing_codes
                        (id, code_hash, player_id, player_name, created_at_ms, expires_at_ms)
                    VALUES (?,?,?,?,?,?)
                    """,
                    (code_id, _hash_secret(_normalize_pairing_code(code)), player_id, player_name, now, now + ttl_ms),
                )
                _audit(
                    connection,
                    at_ms=now,
                    actor="coach",
                    event_type="pairing_code_created",
                    player_id=player_id,
                    detail={"codeId": code_id, "expiresAtMs": now + ttl_ms},
                )
            return {
                "codeId": code_id,
                "code": code,
                "playerId": player_id,
                "playerName": player_name,
                "createdAtMs": now,
                "expiresAtMs": now + ttl_ms,
            }
        finally:
            connection.close()


def pair_device(
    code: str,
    *,
    device_name: str = "",
    platform: str = "",
    install_id: str = "",
    shared_steam_profiles: int = 0,
    app_version: str = "",
    db_path: str | os.PathLike[str] | None = None,
    now_ms: int | None = None,
) -> dict[str, Any]:
    """Redeem a one-time code. Returns the device token ONCE."""
    normalized = _normalize_pairing_code(code)
    if not normalized:
        raise MechanicalStoreError("pairing_code_invalid", "El código de vinculación no es válido.", 401)
    now = _now_ms(now_ms)
    name = _clean_text(device_name, MAX_DEVICE_NAME_LENGTH) or "Sync PC"
    platform_name = _clean_text(platform, 40)
    install_key = _clean_text(install_id, 80)
    version = _clean_text(app_version, 40)
    profiles_count = max(0, min(99, int(shared_steam_profiles or 0)))
    with _IN_PROCESS_LOCK:
        connection = connect(db_path)
        try:
            with _transaction(connection):
                row = connection.execute(
                    "SELECT * FROM mechanical_pairing_codes WHERE code_hash = ?",
                    (_hash_secret(normalized),),
                ).fetchone()
                if row is None:
                    raise MechanicalStoreError(
                        "pairing_code_invalid", "El código de vinculación no existe o ya fue reemplazado.", 401
                    )
                if row["used_at_ms"] is not None:
                    raise MechanicalStoreError(
                        "pairing_code_used", "Este código ya fue utilizado. Genera uno nuevo en AimTracker.", 401
                    )
                if int(row["expires_at_ms"]) < now:
                    raise MechanicalStoreError(
                        "pairing_code_expired", "El código expiró. Genera uno nuevo en AimTracker.", 401
                    )
                if install_key:
                    conflict = connection.execute(
                        """
                        SELECT id, player_id, name FROM mechanical_devices
                        WHERE install_id = ? AND status = 'active' AND player_id <> ?
                        """,
                        (install_key, row["player_id"]),
                    ).fetchone()
                    if conflict is not None:
                        raise MechanicalStoreError(
                            "shared_install_conflict",
                            "Esta instalación de KovaaK's ya está vinculada a otra jugadora. "
                            "KovaaK's mezcla las estadísticas de perfiles en una misma instalación; "
                            "usa cuentas de Windows o instalaciones separadas.",
                            409,
                        )
                token = _generate_token()
                device_id = _device_id()
                connection.execute(
                    """
                    INSERT INTO mechanical_devices
                        (id, player_id, name, platform, install_id, shared_steam_profiles, token_hash, status,
                         created_at_ms, paired_at_ms, last_seen_at_ms, app_version)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
                    """,
                    (
                        device_id,
                        row["player_id"],
                        name,
                        platform_name,
                        install_key,
                        profiles_count,
                        _hash_secret(token),
                        "active",
                        now,
                        now,
                        now,
                        version,
                    ),
                )
                connection.execute(
                    "UPDATE mechanical_pairing_codes SET used_at_ms = ?, used_by_device_id = ? WHERE id = ?",
                    (now, device_id, row["id"]),
                )
                _audit(
                    connection,
                    at_ms=now,
                    actor="device",
                    event_type="device_paired",
                    player_id=row["player_id"],
                    device_id=device_id,
                    detail={"name": name, "platform": platform_name, "sharedSteamProfiles": profiles_count},
                )
            return {
                "deviceId": device_id,
                "playerId": row["player_id"],
                "playerName": row["player_name"],
                "token": token,
                "pairedAtMs": now,
                "serverTimeMs": now,
            }
        finally:
            connection.close()


def _device_public(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "playerId": row["player_id"],
        "playerName": row["player_name"] if "player_name" in row.keys() else "",
        "name": row["name"],
        "platform": row["platform"],
        "sharedSteamProfiles": int(row["shared_steam_profiles"]),
        "status": row["status"],
        "createdAtMs": row["created_at_ms"],
        "pairedAtMs": row["paired_at_ms"],
        "lastSeenAtMs": row["last_seen_at_ms"],
        "lastSyncAtMs": row["last_sync_at_ms"],
        "coverageStartUtcMs": row["coverage_start_utc_ms"],
        "coverageEndUtcMs": row["coverage_end_utc_ms"],
        "kovaaksRoot": row["kovaaks_root"],
        "appVersion": row["app_version"],
        "revokedAtMs": row["revoked_at_ms"],
        "note": row["note"],
    }


def authenticate_token(
    token: str,
    *,
    db_path: str | os.PathLike[str] | None = None,
) -> dict[str, Any]:
    if not token or not isinstance(token, str):
        raise MechanicalStoreError("invalid_token", "Token de dispositivo ausente.", 401)
    connection = connect(db_path)
    try:
        row = connection.execute(
            """
            SELECT d.*, p.player_name AS player_name
            FROM mechanical_devices d
            JOIN mechanical_profiles p ON p.player_id = d.player_id
            WHERE d.token_hash = ?
            """,
            (_hash_secret(token),),
        ).fetchone()
        if row is None:
            raise MechanicalStoreError("invalid_token", "Token de dispositivo no reconocido.", 401)
        if row["status"] != "active":
            raise MechanicalStoreError("device_revoked", "Este dispositivo fue revocado por el coach.", 401)
        return _device_public(row)
    finally:
        connection.close()


def heartbeat(
    token: str,
    *,
    app_version: str = "",
    db_path: str | os.PathLike[str] | None = None,
    now_ms: int | None = None,
) -> dict[str, Any]:
    device = authenticate_token(token, db_path=db_path)
    now = _now_ms(now_ms)
    connection = connect(db_path)
    try:
        with _transaction(connection):
            connection.execute(
                "UPDATE mechanical_devices SET last_seen_at_ms = ?, app_version = COALESCE(NULLIF(?, ''), app_version) WHERE id = ?",
                (now, _clean_text(app_version, 40), device["id"]),
            )
    finally:
        connection.close()
    return {"status": "active", "serverTimeMs": now, "device": device}


def _validate_upload_attempt(raw: Any, device: dict[str, Any]) -> tuple[str, dict[str, Any] | None, str | None]:
    """Return (dedupe_key, normalized_attempt, rejection_reason)."""
    if not isinstance(raw, dict):
        return "", None, "not_an_object"
    if "playerId" in raw or "player_id" in raw:
        supplied = raw.get("playerId", raw.get("player_id"))
        if supplied and str(supplied) != device["playerId"]:
            raise MechanicalStoreError(
                "player_mismatch",
                "El lote intenta atribuir intentos a otra jugadora; el dispositivo solo puede enviar datos de su jugadora vinculada.",
                403,
            )
    scenario_name = _clean_text(raw.get("scenarioName", raw.get("scenario_name")), 200)
    scenario_hash = _clean_text(raw.get("scenarioHash", raw.get("scenario_hash")), 128)
    scenario_key = _clean_text(raw.get("scenarioKey", raw.get("scenario_key")), 160)
    source_key = _clean_text(raw.get("sourceKey", raw.get("source_key")), 240)
    start_ms = _int_or_none(raw.get("challengeStartUtcMs", raw.get("challenge_start_utc_ms")))
    score = _finite_or_none(raw.get("score"))
    if not scenario_name:
        return "", None, "missing_scenario_name"
    if start_ms is None or start_ms <= 0:
        return "", None, "invalid_challenge_start"
    if not source_key:
        return "", None, "missing_source_key"
    if not scenario_key:
        scenario_key = scenario_name.casefold()
    eligible = raw.get("eligible", True)
    incomplete = raw.get("incomplete", False)
    confidence = raw.get("confidence", "probable")
    if confidence not in _CONFIDENCE_RANK:
        confidence = "unverified"
    source = _clean_text(raw.get("source"), 20) or "csv"
    if source not in {"csv", "perf", "csv+perf", "manual", "synthetic"}:
        source = "csv"
    if score is None:
        return "", None, "missing_score"
    if bool(incomplete) or eligible is False:
        return "", None, "ineligible_attempt"
    accuracy = _finite_or_none(raw.get("accuracy"))
    if accuracy is not None and not (0.0 <= accuracy <= 1.0):
        accuracy = None
    dedupe_basis = f"{device['playerId']}|{scenario_hash or scenario_key}|{start_ms}"
    dedupe_key = _sha256_text(dedupe_basis)
    warnings = raw.get("warnings") if isinstance(raw.get("warnings"), list) else []
    normalized = {
        "sourceKey": source_key,
        "scenarioName": scenario_name,
        "scenarioHash": scenario_hash,
        "scenarioKey": scenario_key,
        "challengeStartUtcMs": start_ms,
        "challengeEndUtcMs": _int_or_none(raw.get("challengeEndUtcMs", raw.get("challenge_end_utc_ms"))),
        "durationSeconds": _finite_or_none(raw.get("durationSeconds", raw.get("duration_seconds"))),
        "score": score,
        "accuracy": accuracy,
        "kills": _finite_or_none(raw.get("kills")),
        "deaths": _finite_or_none(raw.get("deaths")),
        "shotsFired": _finite_or_none(raw.get("shotsFired", raw.get("shots_fired"))),
        "shotsHit": _finite_or_none(raw.get("shotsHit", raw.get("shots_hit"))),
        "shotsMissed": _finite_or_none(raw.get("shotsMissed", raw.get("shots_missed"))),
        "damageDone": _finite_or_none(raw.get("damageDone", raw.get("damage_done"))),
        "damagePossible": _finite_or_none(raw.get("damagePossible", raw.get("damage_possible"))),
        "avgTtk": _finite_or_none(raw.get("avgTtk", raw.get("avg_ttk"))),
        "overshots": _finite_or_none(raw.get("overshots")),
        "pauses": _finite_or_none(raw.get("pauses")),
        "gameVersion": _clean_text(raw.get("gameVersion", raw.get("game_version")), 80),
        "source": source,
        "confidence": confidence,
        "eligible": True,
        "incomplete": False,
        "warnings": [str(item)[:80] for item in warnings[:12]],
        "sourceFiles": [],  # Older clients included local file names.
    }
    return dedupe_key, normalized, None


def store_upload(
    token: str,
    payload: Any,
    *,
    db_path: str | os.PathLike[str] | None = None,
    now_ms: int | None = None,
) -> dict[str, Any]:
    """Store one client batch idempotently for the device's bound player."""
    device = authenticate_token(token, db_path=db_path)
    if not isinstance(payload, dict):
        raise MechanicalStoreError("invalid_payload", "El cuerpo del lote debe ser un objeto JSON.", 422)
    attempts = payload.get("attempts")
    if attempts is None:
        attempts = []
    if not isinstance(attempts, list):
        raise MechanicalStoreError("invalid_payload", "El campo attempts debe ser una lista.", 422)
    if len(attempts) > MAX_BATCH_ATTEMPTS:
        raise MechanicalStoreError(
            "batch_too_large",
            f"El lote supera el máximo de {MAX_BATCH_ATTEMPTS} intentos; divide el historial en lotes.",
            413,
        )
    client_batch_id = _clean_text(payload.get("clientBatchId", payload.get("client_batch_id")), 120)
    if not client_batch_id:
        client_batch_id = "srv_" + secrets.token_hex(12)
    source = _clean_text(payload.get("source"), 30) or "sync-client"
    if source not in {"local-folder", "sync-client", "manual", "synthetic"}:
        source = "sync-client"
    full_scan = bool(payload.get("fullScan", payload.get("full_scan", False)))
    files_scanned = _int_or_none(payload.get("filesScanned", payload.get("files_scanned", 0)))
    profiles = _int_or_none(payload.get("sharedSteamProfiles", 0))
    if files_scanned is None or not 0 <= files_scanned <= 2**31 - 1 or profiles is None or not 0 <= profiles <= 99:
        raise MechanicalStoreError("invalid_payload", "Conteos de archivos o perfiles inválidos.", 422)
    coverage_start = _int_or_none(payload.get("coverageStartUtcMs", payload.get("coverage_start_utc_ms")))
    coverage_end = _int_or_none(payload.get("coverageEndUtcMs", payload.get("coverage_end_utc_ms")))
    now = _now_ms(now_ms)
    checksum = _sha256_text(json.dumps({"attempts": attempts}, sort_keys=True, ensure_ascii=False, default=str))
    rejected_items: list[dict[str, Any]] = []
    normalized_attempts: list[tuple[str, dict[str, Any]]] = []
    if payload.get("playerId") or payload.get("player_id"):
        supplied = payload.get("playerId", payload.get("player_id"))
        if str(supplied) != device["playerId"]:
            raise MechanicalStoreError(
                "player_mismatch",
                "El lote pertenece a otra jugadora; este dispositivo solo puede enviar datos de su jugadora vinculada.",
                403,
            )
    for index, raw in enumerate(attempts):
        try:
            dedupe_key, normalized, reason = _validate_upload_attempt(raw, device)
        except MechanicalStoreError:
            raise
        if reason is not None or normalized is None:
            rejected_items.append({"index": index, "reason": reason or "invalid_attempt"})
            continue
        normalized_attempts.append((dedupe_key, normalized))

    with _IN_PROCESS_LOCK:
        connection = connect(db_path)
        try:
            with _transaction(connection):
                current = connection.execute(
                    "SELECT * FROM mechanical_devices WHERE id = ?", (device["id"],)
                ).fetchone()
                if current is None or current["status"] != "active":
                    raise MechanicalStoreError("device_revoked", "Este dispositivo fue revocado por el coach.", 401)
                existing_batch = connection.execute(
                    "SELECT * FROM mechanical_batches WHERE device_id = ? AND client_batch_id = ?",
                    (device["id"], client_batch_id),
                ).fetchone()
                if existing_batch is not None:
                    return {
                        "batchId": existing_batch["id"],
                        "replayed": True,
                        "accepted": int(existing_batch["count_new"]),
                        "updated": int(existing_batch["count_updated"]),
                        "duplicates": int(existing_batch["count_duplicates"]),
                        "rejected": int(existing_batch["count_rejected"]),
                        "rejectedItems": rejected_items,
                        "persistedTotal": int(
                            connection.execute(
                                "SELECT COUNT(*) FROM mechanical_attempts WHERE player_id = ?",
                                (device["playerId"],),
                            ).fetchone()[0]
                        ),
                        "clientBatchId": client_batch_id,
                    }
                batch_id = _batch_row_id()
                # Insert the batch row first: attempts carry a foreign key to
                # it. Counts and summary are filled after the attempt loop.
                connection.execute(
                    """
                    INSERT INTO mechanical_batches(
                        id, device_id, player_id, source, client_batch_id, received_at_ms, full_scan, checksum,
                        files_scanned, count_received, count_new, count_updated, count_duplicates, count_rejected,
                        coverage_start_utc_ms, coverage_end_utc_ms, summary_json
                    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                    """,
                    (
                        batch_id,
                        device["id"],
                        device["playerId"],
                        source,
                        client_batch_id,
                        now,
                        1 if full_scan else 0,
                        checksum,
                        files_scanned,
                        len(attempts),
                        0,
                        0,
                        0,
                        0,
                        coverage_start,
                        coverage_end,
                        json.dumps(
                            {
                                "rejectedItems": rejected_items[:50],
                                "warnings": payload.get("warnings")
                                if isinstance(payload.get("warnings"), list)
                                else [],
                            },
                            ensure_ascii=False,
                        ),
                    ),
                )
                new_count = 0
                updated_count = 0
                duplicate_count = 0
                for dedupe_key, normalized in normalized_attempts:
                    existing = connection.execute(
                        "SELECT confidence, score FROM mechanical_attempts WHERE dedupe_key = ?",
                        (dedupe_key,),
                    ).fetchone()
                    if existing is None:
                        connection.execute(
                            """
                            INSERT INTO mechanical_attempts(
                                dedupe_key, player_id, device_id, batch_id, source_key, scenario_name, scenario_hash,
                                scenario_key, challenge_start_utc_ms, challenge_end_utc_ms, duration_seconds, score,
                                accuracy, kills, deaths, shots_fired, shots_hit, shots_missed, damage_done,
                                damage_possible, avg_ttk, overshots, pauses, game_version, source, confidence,
                                eligible, incomplete, warnings_json, source_files_json, received_at_ms
                            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                            """,
                            (
                                dedupe_key,
                                device["playerId"],
                                device["id"],
                                batch_id,
                                normalized["sourceKey"],
                                normalized["scenarioName"],
                                normalized["scenarioHash"],
                                normalized["scenarioKey"],
                                normalized["challengeStartUtcMs"],
                                normalized["challengeEndUtcMs"],
                                normalized["durationSeconds"],
                                normalized["score"],
                                normalized["accuracy"],
                                normalized["kills"],
                                normalized["deaths"],
                                normalized["shotsFired"],
                                normalized["shotsHit"],
                                normalized["shotsMissed"],
                                normalized["damageDone"],
                                normalized["damagePossible"],
                                normalized["avgTtk"],
                                normalized["overshots"],
                                normalized["pauses"],
                                normalized["gameVersion"],
                                normalized["source"],
                                normalized["confidence"],
                                1,
                                0,
                                json.dumps(normalized["warnings"], ensure_ascii=False),
                                json.dumps(normalized["sourceFiles"], ensure_ascii=False),
                                now,
                            ),
                        )
                        new_count += 1
                    else:
                        old_rank = _CONFIDENCE_RANK.get(str(existing["confidence"]), 0)
                        new_rank = _CONFIDENCE_RANK.get(str(normalized["confidence"]), 0)
                        if new_rank > old_rank or (new_rank == old_rank and normalized["score"] != existing["score"]):
                            # A late companion file can upgrade confidence; never downgrade.
                            connection.execute(
                                """
                                UPDATE mechanical_attempts
                                SET score = ?, confidence = ?, source = ?, source_key = ?, device_id = ?, batch_id = ?,
                                    warnings_json = ?
                                WHERE dedupe_key = ?
                                """,
                                (
                                    normalized["score"],
                                    normalized["confidence"],
                                    normalized["source"],
                                    normalized["sourceKey"],
                                    device["id"],
                                    batch_id,
                                    json.dumps(normalized["warnings"], ensure_ascii=False),
                                    dedupe_key,
                                ),
                            )
                            updated_count += 1
                        else:
                            duplicate_count += 1
                connection.execute(
                    """
                    UPDATE mechanical_batches SET
                        count_new = ?, count_updated = ?, count_duplicates = ?, count_rejected = ?
                    WHERE id = ?
                    """,
                    (new_count, updated_count, duplicate_count, len(rejected_items), batch_id),
                )
                connection.execute(
                    """
                    UPDATE mechanical_devices SET
                        last_seen_at_ms = ?, last_sync_at_ms = ?,
                        coverage_start_utc_ms = CASE
                            WHEN ? IS NULL THEN coverage_start_utc_ms
                            WHEN coverage_start_utc_ms IS NULL THEN ?
                            ELSE MIN(coverage_start_utc_ms, ?) END,
                        coverage_end_utc_ms = CASE
                            WHEN ? IS NULL THEN coverage_end_utc_ms
                            WHEN coverage_end_utc_ms IS NULL THEN ?
                            ELSE MAX(coverage_end_utc_ms, ?) END,
                        kovaaks_root = '',
                        shared_steam_profiles = MAX(shared_steam_profiles, ?)
                    WHERE id = ?
                    """,
                    (
                        now,
                        now,
                        coverage_start,
                        coverage_start,
                        coverage_start,
                        coverage_end,
                        coverage_end,
                        coverage_end,
                        profiles,
                        device["id"],
                    ),
                )
                _audit(
                    connection,
                    at_ms=now,
                    actor="device",
                    event_type="batch_received",
                    player_id=device["playerId"],
                    device_id=device["id"],
                    detail={
                        "batchId": batch_id,
                        "clientBatchId": client_batch_id,
                        "new": new_count,
                        "updated": updated_count,
                        "duplicates": duplicate_count,
                        "rejected": len(rejected_items),
                    },
                )
                persisted_total = int(
                    connection.execute(
                        "SELECT COUNT(*) FROM mechanical_attempts WHERE player_id = ?",
                        (device["playerId"],),
                    ).fetchone()[0]
                )
            return {
                "batchId": batch_id,
                "replayed": False,
                "accepted": new_count,
                "updated": updated_count,
                "duplicates": duplicate_count,
                "rejected": len(rejected_items),
                "rejectedItems": rejected_items[:50],
                "persistedTotal": persisted_total,
                "clientBatchId": client_batch_id,
                "serverTimeMs": now,
            }
        finally:
            connection.close()


def revoke_device(
    device_id: str,
    *,
    own_token: str | None = None,
    reason: str = "",
    db_path: str | os.PathLike[str] | None = None,
    now_ms: int | None = None,
) -> dict[str, Any]:
    """Revoke by device id (coach/main API) or by the device's own token."""
    now = _now_ms(now_ms)
    with _IN_PROCESS_LOCK:
        connection = connect(db_path)
        try:
            with _transaction(connection):
                if own_token is not None:
                    device = authenticate_token(own_token, db_path=db_path)
                    target_id = device["id"]
                else:
                    target_id = device_id
                row = connection.execute("SELECT * FROM mechanical_devices WHERE id = ?", (target_id,)).fetchone()
                if row is None:
                    raise MechanicalStoreError("device_not_found", "El dispositivo no existe.", 404)
                if row["status"] == "revoked":
                    return {
                        "id": row["id"],
                        "status": "revoked",
                        "alreadyRevoked": True,
                        "revokedAtMs": row["revoked_at_ms"],
                    }
                connection.execute(
                    "UPDATE mechanical_devices SET status = 'revoked', revoked_at_ms = ? WHERE id = ?",
                    (now, target_id),
                )
                _audit(
                    connection,
                    at_ms=now,
                    actor="device" if own_token is not None else "coach",
                    event_type="device_revoked",
                    player_id=row["player_id"],
                    device_id=target_id,
                    detail={"reason": _clean_text(reason, 200)},
                )
            return {"id": target_id, "status": "revoked", "alreadyRevoked": False, "revokedAtMs": now}
        finally:
            connection.close()


def list_devices(
    *,
    player_id: str | None = None,
    db_path: str | os.PathLike[str] | None = None,
) -> list[dict[str, Any]]:
    connection = connect(db_path)
    try:
        if player_id:
            rows = connection.execute(
                """
                SELECT d.*, p.player_name AS player_name FROM mechanical_devices d
                JOIN mechanical_profiles p ON p.player_id = d.player_id
                WHERE d.player_id = ? ORDER BY d.created_at_ms DESC
                """,
                (player_id,),
            ).fetchall()
        else:
            rows = connection.execute(
                """
                SELECT d.*, p.player_name AS player_name FROM mechanical_devices d
                JOIN mechanical_profiles p ON p.player_id = d.player_id
                ORDER BY d.created_at_ms DESC
                """
            ).fetchall()
        result: list[dict[str, Any]] = []
        for row in rows:
            item = _device_public(row)
            counts = connection.execute(
                """
                SELECT COUNT(*) AS total, COUNT(DISTINCT batch_id) AS batches,
                       MAX(received_at_ms) AS last_received
                FROM mechanical_attempts WHERE device_id = ?
                """,
                (row["id"],),
            ).fetchone()
            item["attemptsReceived"] = int(counts["total"])
            item["batchesReceived"] = int(counts["batches"])
            item["lastAttemptReceivedAtMs"] = counts["last_received"]
            result.append(item)
        return result
    finally:
        connection.close()


def list_pairing_codes(
    *,
    player_id: str | None = None,
    db_path: str | os.PathLike[str] | None = None,
    now_ms: int | None = None,
) -> list[dict[str, Any]]:
    """List code metadata (never plaintext codes) for diagnostics."""
    now = _now_ms(now_ms)
    connection = connect(db_path)
    try:
        rows = connection.execute(
            """
            SELECT id, player_id, player_name, created_at_ms, expires_at_ms, used_at_ms, used_by_device_id
            FROM mechanical_pairing_codes WHERE (? IS NULL OR player_id = ?)
            ORDER BY created_at_ms DESC LIMIT 50
            """,
            (player_id, player_id),
        ).fetchall()
        return [
            {
                "id": row["id"],
                "playerId": row["player_id"],
                "playerName": row["player_name"],
                "createdAtMs": row["created_at_ms"],
                "expiresAtMs": row["expires_at_ms"],
                "usedAtMs": row["used_at_ms"],
                "usedByDeviceId": row["used_by_device_id"],
                "expired": int(row["expires_at_ms"]) < now,
            }
            for row in rows
        ]
    finally:
        connection.close()


def _attempt_row_public(row: sqlite3.Row) -> dict[str, Any]:
    keys = row.keys()
    return {
        **({"rowId": row["_row_id"]} if "_row_id" in keys else {}),
        "id": row["dedupe_key"],
        "playerId": row["player_id"],
        "deviceId": row["device_id"],
        "batchId": row["batch_id"],
        "sourceKey": row["source_key"],
        "scenarioName": row["scenario_name"],
        "scenarioHash": row["scenario_hash"],
        "scenarioKey": row["scenario_key"],
        "challengeStartUtcMs": row["challenge_start_utc_ms"],
        "challengeEndUtcMs": row["challenge_end_utc_ms"],
        "durationSeconds": row["duration_seconds"],
        "score": row["score"],
        "accuracy": row["accuracy"],
        "kills": row["kills"],
        "deaths": row["deaths"],
        "shotsFired": row["shots_fired"],
        "shotsHit": row["shots_hit"],
        "shotsMissed": row["shots_missed"],
        "damageDone": row["damage_done"],
        "damagePossible": row["damage_possible"],
        "avgTtk": row["avg_ttk"],
        "overshots": row["overshots"],
        "pauses": row["pauses"],
        "gameVersion": row["game_version"],
        "source": row["source"],
        "confidence": row["confidence"],
        "eligible": bool(row["eligible"]),
        "incomplete": bool(row["incomplete"]),
        "warnings": json.loads(row["warnings_json"] or "[]"),
        "sourceFiles": json.loads(row["source_files_json"] or "[]"),
        "receivedAtMs": row["received_at_ms"],
    }


def list_received_attempts(
    *,
    player_id: str | None = None,
    since_received_ms: int = 0,
    after_row_id: int | None = None,
    limit: int = 2000,
    db_path: str | os.PathLike[str] | None = None,
) -> dict[str, Any]:
    """Read attempts received from player clients for the coach workspace.

    ``after_row_id`` is the stable incremental cursor (SQLite rowid order):
    rows are returned oldest-first and the client advances only after the
    batch is durably stored. ``since_received_ms`` remains supported for
    backwards compatibility with older clients/tests.
    """
    limit = max(1, min(int(limit), 5000))
    connection = connect(db_path)
    try:
        if after_row_id is not None:
            clauses = ["rowid > ?"]
            params: list[Any] = [int(after_row_id)]
            if player_id:
                clauses.append("player_id = ?")
                params.append(player_id)
            where = " AND ".join(clauses)
            rows_all = connection.execute(
                f"SELECT rowid AS _row_id, * FROM mechanical_attempts WHERE {where} ORDER BY rowid ASC LIMIT ?",
                (*params, limit + 1),
            ).fetchall()
            has_more = len(rows_all) > limit
            rows = rows_all[:limit]
            attempts = [_attempt_row_public(row) for row in rows]
            next_after = int(rows[-1]["_row_id"]) if rows else int(after_row_id)
            max_received = max((row["received_at_ms"] for row in rows), default=int(since_received_ms))
            if player_id:
                total = int(
                    connection.execute(
                        "SELECT COUNT(*) FROM mechanical_attempts WHERE player_id = ?", (player_id,)
                    ).fetchone()[0]
                )
            else:
                total = int(connection.execute("SELECT COUNT(*) FROM mechanical_attempts").fetchone()[0])
            return {
                "attempts": attempts,
                "count": len(attempts),
                "nextSinceReceivedMs": max_received,
                "nextAfterRowId": next_after,
                "hasMore": has_more,
                "truncated": has_more,
                "totalStored": total,
            }
        clauses = ["received_at_ms > ?"]
        params = [int(since_received_ms)]
        if player_id:
            clauses.append("player_id = ?")
            params.append(player_id)
        where = " AND ".join(clauses)
        rows_all = connection.execute(
            f"SELECT rowid AS _row_id, * FROM mechanical_attempts WHERE {where} ORDER BY received_at_ms ASC, dedupe_key ASC LIMIT ?",
            (*params, limit + 1),
        ).fetchall()
        has_more = len(rows_all) > limit
        rows = rows_all[:limit]
        attempts = [_attempt_row_public(row) for row in rows]
        max_received = max((row["received_at_ms"] for row in rows), default=int(since_received_ms))
        if player_id:
            total = int(
                connection.execute(
                    "SELECT COUNT(*) FROM mechanical_attempts WHERE player_id = ?", (player_id,)
                ).fetchone()[0]
            )
        else:
            total = int(connection.execute("SELECT COUNT(*) FROM mechanical_attempts").fetchone()[0])
        return {
            "attempts": attempts,
            "count": len(attempts),
            "nextSinceReceivedMs": max_received,
            "nextAfterRowId": int(rows[-1]["_row_id"]) if rows else None,
            "hasMore": has_more,
            "truncated": has_more,
            "totalStored": total,
        }
    finally:
        connection.close()


def _batch_row_public(row: sqlite3.Row) -> dict[str, Any]:
    keys = row.keys()
    return {
        "id": row["id"],
        "deviceId": row["device_id"],
        "deviceName": row["device_name"] if "device_name" in keys and row["device_name"] is not None else "",
        "playerId": row["player_id"],
        "source": row["source"],
        "clientBatchId": row["client_batch_id"],
        "receivedAtMs": row["received_at_ms"],
        "fullScan": bool(row["full_scan"]),
        "filesScanned": row["files_scanned"],
        "received": row["count_received"],
        "new": row["count_new"],
        "updated": row["count_updated"],
        "duplicates": row["count_duplicates"],
        "rejected": row["count_rejected"],
        "coverageStartUtcMs": row["coverage_start_utc_ms"],
        "coverageEndUtcMs": row["coverage_end_utc_ms"],
        "summary": json.loads(row["summary_json"] or "{}"),
    }


def list_batches(
    *,
    player_id: str | None = None,
    limit: int = 50,
    db_path: str | os.PathLike[str] | None = None,
) -> list[dict[str, Any]]:
    limit = max(1, min(int(limit), 200))
    connection = connect(db_path)
    try:
        rows = connection.execute(
            """
            SELECT b.*, d.name AS device_name FROM mechanical_batches b
            LEFT JOIN mechanical_devices d ON d.id = b.device_id
            WHERE (? IS NULL OR b.player_id = ?)
            ORDER BY b.received_at_ms DESC LIMIT ?
            """,
            (player_id, player_id, limit),
        ).fetchall()
        return [
            {
                "id": row["id"],
                "deviceId": row["device_id"],
                "deviceName": row["device_name"] or "",
                "playerId": row["player_id"],
                "source": row["source"],
                "clientBatchId": row["client_batch_id"],
                "receivedAtMs": row["received_at_ms"],
                "fullScan": bool(row["full_scan"]),
                "filesScanned": row["files_scanned"],
                "received": row["count_received"],
                "new": row["count_new"],
                "updated": row["count_updated"],
                "duplicates": row["count_duplicates"],
                "rejected": row["count_rejected"],
                "coverageStartUtcMs": row["coverage_start_utc_ms"],
                "coverageEndUtcMs": row["coverage_end_utc_ms"],
                "summary": json.loads(row["summary_json"] or "{}"),
            }
            for row in rows
        ]
    finally:
        connection.close()


def store_stats(
    *,
    db_path: str | os.PathLike[str] | None = None,
) -> dict[str, Any]:
    connection = connect(db_path)
    try:
        return {
            "profiles": int(connection.execute("SELECT COUNT(*) FROM mechanical_profiles").fetchone()[0]),
            "devices": int(connection.execute("SELECT COUNT(*) FROM mechanical_devices").fetchone()[0]),
            "activeDevices": int(
                connection.execute("SELECT COUNT(*) FROM mechanical_devices WHERE status = 'active'").fetchone()[0]
            ),
            "attempts": int(connection.execute("SELECT COUNT(*) FROM mechanical_attempts").fetchone()[0]),
            "batches": int(connection.execute("SELECT COUNT(*) FROM mechanical_batches").fetchone()[0]),
            "schemaVersion": SCHEMA_VERSION,
        }
    finally:
        connection.close()


def export_receiver_snapshot(
    *,
    db_path: str | os.PathLike[str] | None = None,
) -> dict[str, Any]:
    """Minimal JSON snapshot for backup/diagnostics (no tokens or code hashes)."""
    devices = list_devices(db_path=db_path)
    connection = connect(db_path)
    try:
        attempts = [
            _attempt_row_public(row)
            for row in connection.execute(
                "SELECT * FROM mechanical_attempts ORDER BY player_id, challenge_start_utc_ms"
            ).fetchall()
        ]
        return {
            "format": "aimtracker-mechanical-receiver",
            "version": 1,
            "exportedAtMs": _now_ms(),
            "devices": devices,
            "attempts": attempts,
            "stats": store_stats(db_path=db_path),
        }
    finally:
        connection.close()


def iter_player_attempts(
    connection: sqlite3.Connection,
    player_id: str,
) -> Iterable[sqlite3.Row]:
    return connection.execute(
        "SELECT * FROM mechanical_attempts WHERE player_id = ? ORDER BY challenge_start_utc_ms ASC",
        (player_id,),
    )


def receiver_coverage_batches(
    *,
    db_path: str | os.PathLike[str] | None = None,
) -> list[dict[str, Any]]:
    """Latest two batches per player: enough to mirror coverage and last sync."""
    connection = connect(db_path)
    try:
        rows = connection.execute(
            """
            SELECT b.*, d.name AS device_name FROM mechanical_batches b
            LEFT JOIN mechanical_devices d ON d.id = b.device_id
            WHERE b.id IN (
                SELECT b2.id FROM mechanical_batches b2
                WHERE b2.player_id = b.player_id
                ORDER BY b2.received_at_ms DESC, b2.id DESC
                LIMIT 2
            )
            """
        ).fetchall()
        return [_batch_row_public(row) for row in rows]
    finally:
        connection.close()


def receiver_summary(
    *,
    player_id: str | None = None,
    db_path: str | os.PathLike[str] | None = None,
) -> dict[str, Any]:
    devices = list_devices(player_id=player_id, db_path=db_path)
    stats = store_stats(db_path=db_path)
    batches = receiver_coverage_batches(db_path=db_path)
    if player_id:
        batches = [batch for batch in batches if batch["playerId"] == player_id]
    return {
        "devices": devices,
        "batches": batches,
        "stats": stats,
        "serverTimeMs": _now_ms(),
        "contractVersion": 1,
    }


def publish_plans(
    plans: Any,
    *,
    db_path: str | os.PathLike[str] | None = None,
    now_ms: int | None = None,
) -> dict[str, Any]:
    """Publish the coach's current daily plan per player for their client UI."""
    if not isinstance(plans, list) or len(plans) > 500:
        raise MechanicalStoreError("invalid_plans", "El formato de los planes no es válido.", 422)
    now = _now_ms(now_ms)
    parsed: list[tuple[str, str]] = []
    for raw in plans:
        if not isinstance(raw, dict):
            raise MechanicalStoreError("invalid_plans", "Cada plan debe ser un objeto JSON.", 422)
        player_id = _clean_text(raw.get("playerId"), MAX_PLAYER_ID_LENGTH)
        if not player_id:
            raise MechanicalStoreError("invalid_plans", "Cada plan necesita playerId.", 422)
        encoded = json.dumps(raw, ensure_ascii=False, sort_keys=True)
        if len(encoded) > 200_000:
            raise MechanicalStoreError("invalid_plans", "Un plan individual supera el tamaño permitido.", 413)
        parsed.append((player_id, encoded))
    total_size = sum(len(encoded) for _, encoded in parsed)
    if total_size > 5 * 1024 * 1024:
        raise MechanicalStoreError("invalid_plans", "El conjunto de planes supera el tamaño permitido.", 413)
    with _IN_PROCESS_LOCK:
        connection = connect(db_path)
        try:
            with _transaction(connection):
                for player_id, encoded in parsed:
                    plan = json.loads(encoded)
                    player_name = _clean_text(plan.get("playerName"), MAX_DEVICE_NAME_LENGTH) or player_id
                    ensure_profile(connection, player_id=player_id, player_name=player_name, now_ms=now)
                    connection.execute(
                        """
                        INSERT INTO mechanical_plans(player_id, plan_json, updated_at_ms) VALUES (?,?,?)
                        ON CONFLICT(player_id) DO UPDATE SET
                            plan_json = excluded.plan_json,
                            updated_at_ms = excluded.updated_at_ms
                        """,
                        (player_id, encoded, now),
                    )
            return {"published": len(parsed), "updatedAtMs": now}
        finally:
            connection.close()


def get_device_plan(
    player_id: str,
    *,
    db_path: str | os.PathLike[str] | None = None,
) -> dict[str, Any] | None:
    if not player_id:
        return None
    connection = connect(db_path)
    try:
        row = connection.execute(
            "SELECT plan_json, updated_at_ms FROM mechanical_plans WHERE player_id = ?",
            (player_id,),
        ).fetchone()
        if row is None:
            return None
        plan = json.loads(row["plan_json"])
        if isinstance(plan, dict):
            plan["updatedAtMs"] = row["updated_at_ms"]
        return plan
    finally:
        connection.close()


_RECEIVER_BACKUP_TABLES = (
    "mechanical_profiles",
    "mechanical_pairing_codes",
    "mechanical_devices",
    "mechanical_batches",
    "mechanical_attempts",
    "mechanical_plans",
    "mechanical_audit",
)


def _receiver_table_rows(connection: sqlite3.Connection) -> dict[str, list[dict[str, Any]]]:
    tables: dict[str, list[dict[str, Any]]] = {}
    for table in _RECEIVER_BACKUP_TABLES:
        rows = connection.execute(f"SELECT * FROM {table} ORDER BY rowid ASC").fetchall()
        tables[table] = [dict(row) for row in rows]
    return tables


def _backup_checksum(tables: dict[str, list[dict[str, Any]]]) -> str:
    return hashlib.sha256(
        json.dumps({"tables": tables}, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    ).hexdigest()


def export_receiver_backup(
    *,
    db_path: str | os.PathLike[str] | None = None,
    now_ms: int | None = None,
) -> dict[str, Any]:
    """Full receiver backup including hashed device tokens (never plaintext)."""
    connection = connect(db_path)
    try:
        connection.execute("BEGIN")  # One consistent read snapshot, including concurrent uploads.
        tables = _receiver_table_rows(connection)
        counts = {name: len(rows) for name, rows in tables.items()}
        return {
            "format": "aimtracker-receiver-backup",
            "version": 1,
            "createdAtMs": _now_ms(now_ms),
            "schemaVersion": SCHEMA_VERSION,
            "tables": tables,
            "counts": counts,
            "checksum": _backup_checksum(tables),
        }
    finally:
        connection.close()


def restore_receiver_backup(
    snapshot: Any,
    *,
    db_path: str | os.PathLike[str] | None = None,
    now_ms: int | None = None,
) -> dict[str, Any]:
    """Verify and restore a receiver backup atomically into an empty or existing DB."""
    if not isinstance(snapshot, dict) or snapshot.get("format") != "aimtracker-receiver-backup":
        raise MechanicalStoreError("invalid_backup", "El archivo no es un respaldo del receptor de AimTracker.", 422)
    if snapshot.get("version") != 1:
        raise MechanicalStoreError("unsupported_backup", "La versión del respaldo del receptor no es compatible.", 422)
    tables = snapshot.get("tables")
    if not isinstance(tables, dict):
        raise MechanicalStoreError("invalid_backup", "El respaldo no contiene las tablas esperadas.", 422)
    if set(tables.keys()) != set(_RECEIVER_BACKUP_TABLES):
        raise MechanicalStoreError("invalid_backup", "Las tablas del respaldo no coinciden con este receptor.", 422)
    for table in _RECEIVER_BACKUP_TABLES:
        if not isinstance(tables[table], list) or not all(isinstance(row, dict) for row in tables[table]):
            raise MechanicalStoreError("invalid_backup", f"La tabla {table} del respaldo no es válida.", 422)
    computed = _backup_checksum({table: tables[table] for table in _RECEIVER_BACKUP_TABLES})
    if snapshot.get("checksum") != computed:
        raise MechanicalStoreError("invalid_backup", "La verificación de integridad del respaldo falló.", 422)
    with _IN_PROCESS_LOCK:
        connection = connect(db_path)
        try:
            with _transaction(connection):
                for table in reversed(_RECEIVER_BACKUP_TABLES):
                    connection.execute(f"DELETE FROM {table}")
                for table in _RECEIVER_BACKUP_TABLES:
                    expected_columns = [
                        row["name"] for row in connection.execute(f"PRAGMA table_info({table})").fetchall()
                    ]
                    columns = set(expected_columns)
                    rows = tables[table]
                    for row in rows:
                        unknown = set(row.keys()) - columns
                        if unknown:
                            raise MechanicalStoreError(
                                "invalid_backup", f"La tabla {table} contiene columnas desconocidas.", 422
                            )
                    for row in rows:
                        cols = [column for column in expected_columns if column in row]
                        placeholders = ",".join("?" for _ in cols)
                        connection.execute(
                            f"INSERT INTO {table}({','.join(cols)}) VALUES ({placeholders})",
                            tuple(row[column] for column in cols),
                        )
                restored_tables = _receiver_table_rows(connection)
                if _backup_checksum(restored_tables) != computed:
                    raise MechanicalStoreError(
                        "restore_failed", "La verificación posterior a la restauración falló.", 500
                    )
                _audit(
                    connection,
                    at_ms=_now_ms(now_ms),
                    actor="coach",
                    event_type="receiver_restored",
                    detail={"counts": {name: len(rows) for name, rows in restored_tables.items()}},
                )
            return {
                "restored": {name: len(tables[name]) for name in _RECEIVER_BACKUP_TABLES},
                "verified": True,
                "checksum": computed,
            }
        except MechanicalStoreError:
            raise
        except Exception as exc:
            raise MechanicalStoreError("restore_failed", f"No se pudo restaurar el respaldo: {exc}", 500) from exc
        finally:
            connection.close()
