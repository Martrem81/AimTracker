"""Tests for mechanical training sync: SQLite store, receiver API and sync client."""

from __future__ import annotations

import json
import os
import socket
import struct
import sys
import threading
import time
from pathlib import Path

import pytest
import uvicorn
from fastapi.testclient import TestClient

from aimtracker import api as main_api
from aimtracker.mechanical_receiver import create_app
from aimtracker.mechanical_store import (
    MechanicalStoreError,
    authenticate_token,
    connect,
    create_pairing_code,
    heartbeat,
    list_devices,
    list_received_attempts,
    pair_device,
    revoke_device,
    store_upload,
)

_TOOLS = Path(__file__).resolve().parents[1] / "tools"
if str(_TOOLS) not in sys.path:
    sys.path.insert(0, str(_TOOLS))
import kovaaks_sync_client as client  # noqa: E402


def _write_csv(stats_dir: Path, stem: str, *, score: float = 100.0, start: str = "18:00:00.000") -> None:
    stats_dir.mkdir(parents=True, exist_ok=True)
    lines = [
        "Kill #,Timestamp,Bot,Weapon,TTK,Shots,Hits,Accuracy,Damage Done,Damage Possible,Efficiency,Cheated,OverShots",
        "1,18:00:05.000,Bot,Weapon,0.200000s,2,2,1.000000,50.0,100.0,0.5,0,0",
        "",
        "Weapon,Shots,Hits,Damage Done,Damage Possible,,Sens Scale",
        "Weapon,4,3,100.0,200.0,",
        "",
        "Kills:,1",
        "Deaths:,0",
        "Avg TTK:,0.200000",
        "Damage Done:,100.0",
        "Total Overshots:,1",
        "Hit Count:,3",
        "Miss Count:,1",
        f"Score:,{score}",
        "Scenario:,Test Scenario",
        "Hash:,testhash",
        "Game Version:,3.9.16.test",
        f"Challenge Start:,{start}",
        "Pause Count:,0",
        "Pause Duration:,0",
    ]
    (stats_dir / f"{stem} Stats.csv").write_bytes(("\r\n".join(lines) + "\r\n").encode("utf-8"))


def _varint(value: int) -> bytes:
    out = bytearray()
    while True:
        byte = value & 0x7F
        value >>= 7
        out.append(byte | 0x80 if value else byte)
        if not value:
            return bytes(out)


def _f_varint(n: int, v: int) -> bytes:
    return _varint((n << 3) | 0) + _varint(v)


def _f_bytes(n: int, v: bytes) -> bytes:
    return _varint((n << 3) | 2) + _varint(len(v)) + v


def _f_float(n: int, v: float) -> bytes:
    return _varint((n << 3) | 5) + struct.pack("<f", v)


def _write_perf(
    perf_dir: Path,
    stem: str,
    *,
    score: float = 100.0,
    start_ms: int = 1782950400000,
) -> None:
    perf_dir.mkdir(parents=True, exist_ok=True)
    header = (
        _f_bytes(1, b"Test Scenario")
        + _f_bytes(2, b"testhash")
        + _f_varint(3, start_ms)
        + _f_varint(4, 1)
        + _f_bytes(5, _f_float(1, 60.0))
    )
    event = _f_float(1, 1.0) + _f_bytes(7, _f_float(1, score))
    (perf_dir / f"{stem} Performance.perf").write_bytes(_f_bytes(1, header) + _f_bytes(2, event) * 1)


def _write_pair_root(tmp_path: Path, name: str = "install") -> Path:
    game = tmp_path / name / "FPSAimTrainer"
    _write_csv(game / "stats", "Test Scenario - Challenge - 2026.07.01-18.01.00")
    _write_perf(game / "performances", "Test Scenario - Challenge - 2026.07.01-18.01.00")
    return game


def _attempt_payload(start_ms: int = 1782950400000, score: float = 100.0, **extra):
    base = {
        "sourceKey": f"kovaaks:testhash:{start_ms}:{score}:4",
        "scenarioName": "Test Scenario",
        "scenarioHash": "testhash",
        "scenarioKey": "test-scenario",
        "challengeStartUtcMs": start_ms,
        "challengeEndUtcMs": start_ms + 60000,
        "durationSeconds": 60,
        "score": score,
        "accuracy": 0.75,
        "kills": 1,
        "shotsFired": 4,
        "shotsHit": 3,
        "source": "csv+perf",
        "confidence": "confirmed",
        "eligible": True,
        "incomplete": False,
        "warnings": [],
        "sourceFiles": ["a Stats.csv", "a Performance.perf"],
    }
    base.update(extra)
    return base


def test_pairing_code_is_single_use_and_expires(tmp_path):
    db = tmp_path / "mech.sqlite3"
    code = create_pairing_code("ana", "Ana", db_path=db, now_ms=1_000)
    assert code["code"].count("-") == 1 and len(code["code"]) == 11
    # Stored hashed, never plaintext.
    connection = connect(db)
    row = connection.execute("SELECT code_hash FROM mechanical_pairing_codes").fetchone()
    connection.close()
    assert row["code_hash"] != code["code"]
    device = pair_device(code["code"], device_name="PC Ana", db_path=db, now_ms=2_000)
    assert device["playerId"] == "ana"
    assert len(device["token"]) >= 32
    with pytest.raises(MechanicalStoreError) as used:
        pair_device(code["code"], db_path=db, now_ms=2_100)
    assert used.value.code == "pairing_code_used"
    expired = create_pairing_code("beto", "Beto", db_path=db, now_ms=10_000, ttl_ms=500)
    with pytest.raises(MechanicalStoreError) as exp:
        pair_device(expired["code"], db_path=db, now_ms=11_000)
    assert exp.value.code == "pairing_code_expired"
    with pytest.raises(MechanicalStoreError) as invalid:
        pair_device("AAAAA-BBBBB", db_path=db, now_ms=11_000)
    assert invalid.value.code == "pairing_code_invalid"


def test_new_code_retires_previous_unused_code(tmp_path):
    db = tmp_path / "mech.sqlite3"
    first = create_pairing_code("ana", "Ana", db_path=db, now_ms=1_000)
    second = create_pairing_code("ana", "Ana", db_path=db, now_ms=2_000)
    with pytest.raises(MechanicalStoreError):
        pair_device(first["code"], db_path=db, now_ms=3_000)
    assert pair_device(second["code"], db_path=db, now_ms=3_000)["playerId"] == "ana"


def test_shared_install_is_refused_for_second_player(tmp_path):
    db = tmp_path / "mech.sqlite3"
    code_a = create_pairing_code("ana", "Ana", db_path=db, now_ms=1_000)
    pair_device(code_a["code"], device_name="PC Compartida", install_id="install_abc", db_path=db, now_ms=2_000)
    code_b = create_pairing_code("beto", "Beto", db_path=db, now_ms=3_000)
    with pytest.raises(MechanicalStoreError) as conflict:
        pair_device(code_b["code"], device_name="PC Compartida", install_id="install_abc", db_path=db, now_ms=4_000)
    assert conflict.value.code == "shared_install_conflict"
    assert conflict.value.status_code == 409
    # A second device for the same player on the same install is allowed.
    code_a2 = create_pairing_code("ana", "Ana", db_path=db, now_ms=5_000)
    assert (
        pair_device(code_a2["code"], device_name="PC 2", install_id="install_abc", db_path=db, now_ms=6_000)["playerId"]
        == "ana"
    )


def test_shared_steam_profiles_is_stored_as_count_only(tmp_path):
    db = tmp_path / "mech.sqlite3"
    code = create_pairing_code("ana", "Ana", db_path=db, now_ms=1_000)
    device = pair_device(code["code"], device_name="PC", shared_steam_profiles=2, db_path=db, now_ms=2_000)
    devices = list_devices(db_path=db)
    assert devices[0]["id"] == device["deviceId"]
    assert devices[0]["sharedSteamProfiles"] == 2


def test_upload_is_bound_to_device_player_and_deduplicates(tmp_path):
    db = tmp_path / "mech.sqlite3"
    code_a = create_pairing_code("ana", "Ana", db_path=db, now_ms=1_000)
    device_a = pair_device(code_a["code"], db_path=db, now_ms=2_000)
    code_b = create_pairing_code("beto", "Beto", db_path=db, now_ms=3_000)
    device_b = pair_device(code_b["code"], db_path=db, now_ms=4_000)
    batch = {
        "clientBatchId": "batch-1",
        "source": "sync-client",
        "fullScan": True,
        "coverageStartUtcMs": 1782950400000,
        "coverageEndUtcMs": 1782950460000,
        "attempts": [_attempt_payload(), _attempt_payload(start_ms=1782950460000, score=90.0)],
    }
    result = store_upload(device_a["token"], batch, db_path=db, now_ms=10_000)
    assert result["accepted"] == 2
    assert result["duplicates"] == 0
    assert result["persistedTotal"] == 2
    # Idempotent replay: same client batch id returns stored summary with no writes.
    replay = store_upload(
        device_a["token"],
        {**batch, "attempts": batch["attempts"] + [_attempt_payload(start_ms=1782950520000)]},
        db_path=db,
        now_ms=11_000,
    )
    assert replay["replayed"] is True
    assert replay["accepted"] == 2
    assert list_received_attempts(player_id="ana", db_path=db)["totalStored"] == 2
    # New batch with an already uploaded attempt is a duplicate.
    second = store_upload(device_a["token"], {**batch, "clientBatchId": "batch-2"}, db_path=db, now_ms=12_000)
    assert second["accepted"] == 0
    assert second["duplicates"] == 2
    # Beta receives the same scenario/start under its own player (isolation).
    store_upload(device_b["token"], {**batch, "clientBatchId": "batch-1"}, db_path=db, now_ms=13_000)
    assert list_received_attempts(player_id="ana", db_path=db)["totalStored"] == 2
    assert list_received_attempts(player_id="beto", db_path=db)["totalStored"] == 2
    assert list_received_attempts(db_path=db)["count"] == 4


def test_upload_rejects_player_mismatch_and_ineligible_items(tmp_path):
    db = tmp_path / "mech.sqlite3"
    code = create_pairing_code("ana", "Ana", db_path=db, now_ms=1_000)
    device = pair_device(code["code"], db_path=db, now_ms=2_000)
    with pytest.raises(MechanicalStoreError) as mismatch:
        store_upload(device["token"], {"clientBatchId": "b", "playerId": "beto", "attempts": []}, db_path=db)
    assert mismatch.value.code == "player_mismatch"
    with pytest.raises(MechanicalStoreError):
        store_upload(
            device["token"], {"clientBatchId": "b", "attempts": [_attempt_payload(playerId="beto")]}, db_path=db
        )
    result = store_upload(
        device["token"],
        {
            "clientBatchId": "b2",
            "attempts": [
                _attempt_payload(),
                _attempt_payload(start_ms=1782950460000, score=None),
                _attempt_payload(start_ms=1782950520000, eligible=False),
                {"scenarioName": "Missing start", "sourceKey": "x", "score": 1},
            ],
        },
        db_path=db,
    )
    assert result["accepted"] == 1
    assert result["rejected"] == 3
    reasons = {item["reason"] for item in result["rejectedItems"]}
    assert "missing_score" in reasons
    assert "ineligible_attempt" in reasons
    assert "invalid_challenge_start" in reasons


def test_confirmed_companion_upgrades_probable_attempt(tmp_path):
    db = tmp_path / "mech.sqlite3"
    code = create_pairing_code("ana", "Ana", db_path=db, now_ms=1_000)
    device = pair_device(code["code"], db_path=db, now_ms=2_000)
    store_upload(
        device["token"],
        {"clientBatchId": "b1", "attempts": [_attempt_payload(confidence="probable", source="csv")]},
        db_path=db,
        now_ms=10_000,
    )
    upgraded = store_upload(
        device["token"],
        {"clientBatchId": "b2", "attempts": [_attempt_payload(confidence="confirmed", source="csv+perf")]},
        db_path=db,
        now_ms=20_000,
    )
    assert upgraded["updated"] == 1
    row = connect(db).execute("SELECT confidence, source FROM mechanical_attempts").fetchone()
    assert row["confidence"] == "confirmed"
    assert row["source"] == "csv+perf"


def test_revoked_device_is_rejected_and_token_hashed(tmp_path):
    db = tmp_path / "mech.sqlite3"
    code = create_pairing_code("ana", "Ana", db_path=db, now_ms=1_000)
    device = pair_device(code["code"], db_path=db, now_ms=2_000)
    connection = connect(db)
    stored = connection.execute("SELECT token_hash FROM mechanical_devices").fetchone()["token_hash"]
    connection.close()
    assert stored != device["token"]
    assert heartbeat(device["token"], db_path=db, now_ms=3_000)["status"] == "active"
    revoked = revoke_device(device["deviceId"], reason="fin de temporada", db_path=db, now_ms=4_000)
    assert revoked["status"] == "revoked"
    with pytest.raises(MechanicalStoreError) as auth:
        authenticate_token(device["token"], db_path=db)
    assert auth.value.code == "device_revoked"
    with pytest.raises(MechanicalStoreError):
        store_upload(device["token"], {"clientBatchId": "b", "attempts": []}, db_path=db)
    assert list_devices(db_path=db)[0]["status"] == "revoked"


def test_receiver_http_flow_and_error_envelope(tmp_path):
    db = tmp_path / "mech.sqlite3"
    code = create_pairing_code("ana", "Ana", db_path=db)
    app = create_app(db_path=db)
    client_http = TestClient(app)
    assert client_http.get("/health").json()["status"] == "ok"
    assert client_http.post("/api/device/pair", json={"code": "BAD"}).json()["code"] == "pairing_code_invalid"
    paired = client_http.post("/api/device/pair", json={"code": code["code"], "deviceName": "PC de Ana"})
    assert paired.status_code == 200
    token = paired.json()["token"]
    headers = {"Authorization": f"Bearer {token}"}
    upload = client_http.post(
        "/api/device/upload",
        headers=headers,
        json={"clientBatchId": "b-http", "attempts": [_attempt_payload()]},
    )
    assert upload.status_code == 200
    assert upload.json()["accepted"] == 1
    status = client_http.get("/api/device/status", headers=headers)
    assert status.status_code == 200
    assert status.json()["device"]["playerId"] == "ana"
    assert client_http.get("/api/device/status", headers={"Authorization": "Bearer nope"}).status_code == 401
    assert (
        client_http.get("/api/device/status", headers={"Authorization": "Bearer nope"}).json()["code"]
        == "invalid_token"
    )
    revoke = client_http.post("/api/device/revoke", headers=headers, json={"reason": "test"})
    assert revoke.status_code == 200
    assert client_http.get("/api/device/status", headers=headers).json()["code"] == "device_revoked"


def _free_port() -> int:
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return port


class _LiveReceiver:
    def __init__(self, db: Path) -> None:
        self.port = _free_port()
        self.server = uvicorn.Server(
            uvicorn.Config(create_app(db_path=db), host="127.0.0.1", port=self.port, log_level="error")
        )
        self.thread = threading.Thread(target=self.server.run, daemon=True)

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def start(self) -> None:
        self.thread.start()
        deadline = time.time() + 10
        while not self.server.started and time.time() < deadline:
            time.sleep(0.05)
        if not self.server.started:
            raise RuntimeError("receiver did not start")

    def stop(self) -> None:
        self.server.should_exit = True
        self.thread.join(timeout=5)


def test_sync_client_end_to_end_offline_queue_restart_and_revoke(tmp_path, monkeypatch, capsys):
    db = tmp_path / "mech.sqlite3"
    monkeypatch.setenv("AIMTRACKER_SYNC_LANGUAGE", "es")
    state_dir = tmp_path / "client_state"
    game = _write_pair_root(tmp_path)
    monkeypatch.setenv("AIMTRACKER_SYNC_STATE_DIR", str(state_dir))
    monkeypatch.setenv("AIMTRACKER_KOVAAKS_ROOTS", str(game))
    monkeypatch.setattr(client, "count_local_steam_profiles", lambda: 1)
    code = create_pairing_code("ana", "Player A", db_path=db, now_ms=int(time.time() * 1000))

    live = _LiveReceiver(db)
    live.start()
    try:
        # Consent is explicit: without the flag in non-interactive mode it fails.
        assert client.main(["pair", "--server", live.url, "--code", code["code"], "--name", "PC Ana"]) == 2
        assert "consentimiento" in capsys.readouterr().err.lower()
        # Pairing performs the first full scan (guard 0 so freshly written test files are read).
        rc = client.main(
            [
                "pair",
                "--server",
                live.url,
                "--code",
                code["code"],
                "--name",
                "PC Ana",
                "--timezone",
                "America/Mexico_City",
                "--accept-consent",
            ]
        )
        # The pair command performs an initial scan; freshly created test files
        # are still inside the still-writing guard, so upload happens below.
        assert rc in (0, 2)
        os_old = time.time() - 60
        for path in game.rglob("*"):
            if path.is_file():
                os.utime(path, (os_old, os_old))
        rc = client.main(["sync", "--guard-ms", "0", "--once"])
        assert rc == 0
        out = capsys.readouterr().out
        assert "Sincronización correcta" in out
        stored = list_received_attempts(player_id="ana", db_path=db)
        assert stored["totalStored"] == 1
        # A second sync is a no-op (already uploaded).
        assert client.main(["sync", "--guard-ms", "0", "--once"]) == 0
        assert list_received_attempts(player_id="ana", db_path=db)["totalStored"] == 1

        # New attempt appears while the receiver is down: kept in the local queue.
        _write_csv(game / "stats", "Test Scenario - Challenge - 2026.07.02-18.01.00", score=150.0, start="18:00:00.000")
        _write_perf(
            game / "performances",
            "Test Scenario - Challenge - 2026.07.02-18.01.00",
            score=150.0,
            start_ms=1783036800000,
        )
        live.stop()
        rc = client.main(["sync", "--guard-ms", "0", "--once"])
        assert rc == 2
        state = json.loads((state_dir / "state.json").read_text(encoding="utf-8"))
        assert len(state["pendingBatches"]) == 1
        assert "token" not in client.public_state(state)

        # Receiver restarts: the queued batch is delivered and deduplicated.
        live2 = _LiveReceiver(db)
        live2.start()
        try:
            state["serverUrl"] = live2.url
            (state_dir / "state.json").write_text(json.dumps(state), encoding="utf-8")
            rc = client.main(["sync", "--guard-ms", "0", "--once"])
            assert rc == 0
            stored = list_received_attempts(player_id="ana", db_path=db)
            assert stored["totalStored"] == 2
            # Restart of the client preserves the uploaded ledger.
            rc = client.main(["sync", "--guard-ms", "0", "--once"])
            assert rc == 0
            assert list_received_attempts(player_id="ana", db_path=db)["totalStored"] == 2

            # Coach revokes the device: the next sync fails clearly.
            revoke_device(state["deviceId"], db_path=db)
            rc = client.main(["sync", "--guard-ms", "0", "--once"])
            assert rc == 2
            out = capsys.readouterr().out
            assert "revocado" in out.lower()
            final_state = json.loads((state_dir / "state.json").read_text(encoding="utf-8"))
            assert final_state.get("revoked") is True
        finally:
            live2.stop()
    finally:
        try:
            live.stop()
        except Exception:
            pass


def test_main_api_mechanical_endpoints(tmp_path, monkeypatch):
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    db = tmp_path / "mech.sqlite3"
    game = _write_pair_root(tmp_path)
    monkeypatch.setenv("AIMTRACKER_MECHANICAL_DB", str(db))
    monkeypatch.setenv("AIMTRACKER_KOVAAKS_ROOTS", str(game))
    client_http = TestClient(main_api.app)
    status = client_http.get("/api/mechanical/status")
    assert status.status_code == 200
    assert status.json()["localRootsFound"] == 1
    scan = client_http.post("/api/mechanical/scan-local", json={"timezone_name": "America/Mexico_City", "guard_ms": 0})
    assert scan.status_code == 200
    body = scan.json()
    assert body["roots"] == [{"source": "explicit"}]
    assert "player_profile" not in body["attempts"][0]
    assert "source_files" not in body["attempts"][0]
    assert len(body["attempts"]) == 1
    assert body["attempts"][0]["scenario_name"] == "Test Scenario"
    pairing = client_http.post("/api/mechanical/devices/pairing", json={"playerId": "ana", "playerName": "Ana"})
    assert pairing.status_code == 200
    device = pair_device(pairing.json()["code"], db_path=db)
    store_upload(device["token"], {"clientBatchId": "b-main", "attempts": [_attempt_payload()]}, db_path=db)
    devices = client_http.get("/api/mechanical/devices").json()
    assert devices["stats"]["attempts"] == 1
    assert devices["devices"][0]["playerId"] == "ana"
    received = client_http.get("/api/mechanical/received", params={"playerId": "ana"}).json()
    assert received["count"] == 1
    assert client_http.get("/api/mechanical/batches").json()["batches"][0]["new"] == 1
    revoke = client_http.post(f"/api/mechanical/devices/{device['deviceId']}/revoke", json={"reason": "prueba"})
    assert revoke.status_code == 200
    assert revoke.json()["status"] == "revoked"


def test_scan_local_endpoint_reports_missing_installation(tmp_path, monkeypatch):
    monkeypatch.setenv("AIMTRACKER_MECHANICAL_DB", str(tmp_path / "mech.sqlite3"))
    monkeypatch.setenv("AIMTRACKER_KOVAAKS_ROOTS", str(tmp_path / "missing"))
    client_http = TestClient(main_api.app)
    response = client_http.post("/api/mechanical/scan-local", json={})
    assert response.status_code == 404
    assert response.json()["code"] == "kovaaks_not_found"


def test_health_and_device_status_do_not_disclose_receiver_totals(tmp_path):
    db = tmp_path / "receiver.sqlite3"
    api = TestClient(create_app(db_path=db))
    assert set(api.get("/health").json()) == {"status", "service", "version", "contractVersion"}
    assert not db.exists()
    code = create_pairing_code("player-a", "Player A", db_path=db)
    device = pair_device(code["code"], db_path=db)
    headers = {"Authorization": f"Bearer {device['token']}"}
    assert "stats" not in api.get("/api/device/status", headers=headers).json()
    assert api.post("/api/device/pair", json={"code": "bad", "sharedSteamProfiles": "invalid"}).status_code == 422
    assert api.post("/api/device/upload", headers=headers, json={"filesScanned": "invalid"}).status_code == 422


def test_receiver_ignores_legacy_device_paths(tmp_path):
    db = tmp_path / "receiver.sqlite3"
    code = create_pairing_code("player-a", "Player A", db_path=db)
    device = pair_device(code["code"], db_path=db)
    store_upload(device["token"], {"kovaaksRoot": "sensitive", "attempts": [_attempt_payload()]}, db_path=db)
    assert list_devices(db_path=db)[0]["kovaaksRoot"] == ""
    assert list_received_attempts(db_path=db)["attempts"][0]["sourceFiles"] == []


def test_receiver_https_and_browser_guards(tmp_path, monkeypatch):
    api = TestClient(create_app(db_path=tmp_path / "receiver.sqlite3"))
    assert api.get("/health", headers={"Origin": "https://outside.invalid"}).status_code == 403
    monkeypatch.setenv("AIMTRACKER_REQUIRE_HTTPS", "1")
    assert api.get("/health", headers={"X-Forwarded-Proto": "https"}).status_code == 400
    assert TestClient(api.app, base_url="https://testserver").get("/health").status_code == 200


@pytest.mark.parametrize(
    "url",
    [
        "http://coach.invalid",
        "https://a@coach.invalid",
        "https://a.invalid?x=1",
        "https://host.invalid:99999",
        "http://127.0.0.1.example.invalid",
        "http://[::1",
    ],
)
def test_sync_refuses_unsafe_server_urls(url):
    with pytest.raises(client.ClientError):
        client.normalize_server(url)


def test_sync_credentials_are_bound_to_pairing(monkeypatch):
    monkeypatch.setenv("AIMTRACKER_SYNC_LANGUAGE", "es")
    assert client.normalize_server("127.0.0.1:18972") == "http://127.0.0.1:18972"
    assert client.normalize_server("https://coach.invalid/") == "https://coach.invalid"
    with pytest.raises(client.ClientError, match="vincular"):
        client.paired_server({"serverUrl": "https://coach.invalid"}, "https://other.invalid")


def test_queued_attempts_survive_more_than_eight_offline_batches(tmp_path, monkeypatch):
    import argparse

    monkeypatch.setenv("AIMTRACKER_SYNC_STATE_DIR", str(tmp_path / "client"))
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "app"))
    game = _write_pair_root(tmp_path)
    state = {"serverUrl": "http://127.0.0.1:9", "roots": [str(game)], "token": "fixture", "deviceId": "a"}

    def offline(*args, **kwargs):
        raise client.ClientError("offline", "offline", retryable=True)

    monkeypatch.setattr(client, "http_json", offline)
    attempts = [_attempt_payload(start_ms=1782950400000 + i * 1000) for i in range(1001)]
    for i in range(9):
        if i:
            attempts = [_attempt_payload(start_ms=1783000400000 + i * 1000)]
        args = argparse.Namespace(server=None, pre_scanned={"attempts": attempts, "filesScanned": len(attempts)})
        assert client.sync(args, state_override=state) == 2
    saved = client.load_state()
    assert [len(batch["attempts"]) for batch in saved["pendingBatches"]] == [1000] + [1] * 9
    assert all("kovaaksRoot" not in batch for batch in saved["pendingBatches"])


def test_sync_gui_self_test_does_not_overwrite_player_state(tmp_path, monkeypatch):
    import kovaaks_sync_gui as gui

    monkeypatch.setenv("AIMTRACKER_SYNC_STATE_DIR", str(tmp_path))
    client.state_path().write_text("sentinel", encoding="utf-8")
    gui.run_self_test()
    assert client.state_path().read_text(encoding="utf-8") == "sentinel"
    scan = {"attempts": [{"challengeStartUtcMs": 1782950400000, "scenarioName": "Example", "score": 3}]}
    assert (
        gui.todays_attempts_from_scan(scan, {"date": "2026-07-02", "timezone": "UTC"})[0]["scenarioName"] == "Example"
    )


def test_main_api_rejects_unknown_host_and_cross_site_form():
    api = TestClient(main_api.app)
    assert api.get("/health", headers={"Host": "external.invalid"}).status_code == 403
    assert (
        api.post("/api/mechanical/scan-local", headers={"Origin": "https://external.invalid"}, json={}).status_code
        == 403
    )
    assert api.get("/health", headers={"Host": "127.0.0.1:8201", "Origin": "http://127.0.0.1:8201"}).status_code == 200


@pytest.mark.parametrize(("language", "expected"), [("en", "consent"), ("es", "CONSENTIMIENTO")])
def test_sync_language_and_consent(tmp_path, monkeypatch, language, expected):
    monkeypatch.setenv("AIMTRACKER_SYNC_STATE_DIR", str(tmp_path))
    monkeypatch.delenv("AIMTRACKER_SYNC_LANGUAGE", raising=False)
    (tmp_path / "language.txt").write_text(language, encoding="utf-8")
    assert client.language() == language
    assert expected in client.consent_text()
    assert "KovaaK" in client.build_parser().format_help()


def test_same_steam_path_is_independent_across_client_installations(tmp_path, monkeypatch):
    roots = client.discover_roots_or_raise([str(_write_pair_root(tmp_path))])
    monkeypatch.setenv("AIMTRACKER_SYNC_STATE_DIR", str(tmp_path / "a"))
    first = client.install_id_for(roots)
    assert first == client.install_id_for(roots)
    monkeypatch.setenv("AIMTRACKER_SYNC_STATE_DIR", str(tmp_path / "b"))
    assert first != client.install_id_for(roots)


def test_per_user_storage_paths_do_not_depend_on_checkout(tmp_path, monkeypatch):
    from aimtracker.mechanical_store import resolve_mechanical_db_path

    monkeypatch.delenv("AIMTRACKER_MECHANICAL_DB", raising=False)
    monkeypatch.setenv("AIMTRACKER_DATA_DIR", str(tmp_path))
    assert resolve_mechanical_db_path() == tmp_path / "data" / "mechanical_training.sqlite3"
    monkeypatch.setenv("AIMTRACKER_DATA_DIR", "relative")
    with pytest.raises(ValueError, match="absolute"):
        resolve_mechanical_db_path()


def test_shared_profiles_block_cli_gui_and_retries_before_transmission(tmp_path, monkeypatch):
    import argparse
    import queue
    from types import SimpleNamespace

    import kovaaks_sync_gui as gui

    game = _write_pair_root(tmp_path)
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    monkeypatch.setenv("AIMTRACKER_SYNC_STATE_DIR", str(tmp_path / "state"))
    monkeypatch.setenv("AIMTRACKER_KOVAAKS_ROOTS", str(game))
    profiles = tmp_path / "FPSAimTrainer" / "Saved" / "SaveGames"
    for profile in ("100", "200"):
        (profiles / profile).mkdir(parents=True)
    monkeypatch.setattr(client, "http_json", lambda *a, **k: pytest.fail("No network allowed"))
    monkeypatch.setattr(client, "scan_local_installation", lambda *a, **k: pytest.fail("No scan allowed"))
    server = "http://127.0.0.1:9"
    assert client.main(["pair", "--server", server, "--code", "fixture", "--accept-consent"]) == 2
    assert not client.state_path().exists()
    fake = SimpleNamespace(ui_queue=queue.Queue())
    gui.SyncApp._pair_worker(fake, server, "fixture", "Sync PC", "UTC")
    event = fake.ui_queue.get_nowait()
    assert not event["ok"] and "Steam" in event["message"]
    with pytest.raises(client.ClientError, match="Steam"):
        client.scan_for_sync(client.discover_roots_or_raise())
    state = {"serverUrl": server, "token": "fixture", "pendingBatches": [{"sharedSteamProfiles": 2}]}
    args = argparse.Namespace(server=None, pre_scanned={"attempts": [], "rejectedCount": 0})
    with pytest.raises(client.ClientError, match="Steam"):
        client.sync(args, state_override=state)
    monkeypatch.setattr(client, "count_local_steam_profiles", lambda: 1)
    with pytest.raises(client.ClientError, match="Steam"):
        client.sync(args, state_override=state)
    assert len(state["pendingBatches"]) == 1


def test_scan_local_rejects_multiple_steam_libraries_and_profiles(tmp_path, monkeypatch):
    first = _write_pair_root(tmp_path, "a")
    second = _write_pair_root(tmp_path, "b")
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    monkeypatch.setenv("AIMTRACKER_KOVAAKS_ROOTS", os.pathsep.join([str(first), str(second)]))
    monkeypatch.setattr(main_api, "scan_local_installation", lambda **k: pytest.fail("No scan allowed"))
    local = TestClient(main_api.app)
    response = local.post("/api/mechanical/scan-local", json={})
    assert response.status_code == 409 and response.json()["code"] == "multiple_installations"
    with pytest.raises(client.ClientError) as failure:
        client.discover_roots_or_raise()
    assert failure.value.code == "multiple_installations"
    monkeypatch.setenv("AIMTRACKER_KOVAAKS_ROOTS", str(first))
    for profile in ("100", "200"):
        (tmp_path / "FPSAimTrainer" / "Saved" / "SaveGames" / profile).mkdir(parents=True)
    response = local.post("/api/mechanical/scan-local", json={})
    assert response.status_code == 409 and response.json()["code"] == "shared_profiles"
