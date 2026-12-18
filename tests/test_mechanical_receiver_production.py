"""Receiver production features: auth, cursor pagination, plans, backup/restore, limits, proxy."""

from __future__ import annotations

import socket
import threading
import time

import pytest
import uvicorn
from fastapi.testclient import TestClient

from aimtracker import api as main_api
from aimtracker.mechanical_receiver import create_app
from aimtracker.mechanical_store import (
    MechanicalStoreError,
    connect,
    create_pairing_code,
    export_receiver_backup,
    get_device_plan,
    list_received_attempts,
    pair_device,
    publish_plans,
    restore_receiver_backup,
    store_stats,
    store_upload,
)


def _attempt(start_ms: int, score: float = 100.0, scenario: str = "Scenario One") -> dict:
    return {
        "sourceKey": f"prod:{scenario}:{start_ms}:{score}:10",
        "scenarioName": scenario,
        "scenarioHash": "hash-one",
        "scenarioKey": "scenario-one",
        "challengeStartUtcMs": start_ms,
        "challengeEndUtcMs": start_ms + 60_000,
        "durationSeconds": 60,
        "score": score,
        "accuracy": 0.8,
        "kills": 20,
        "shotsFired": 100,
        "shotsHit": 80,
        "source": "csv+perf",
        "confidence": "confirmed",
        "eligible": True,
        "incomplete": False,
    }


def _free_port() -> int:
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return port


class _LiveServer:
    def __init__(self, app, port: int | None = None) -> None:
        self.port = port or _free_port()
        self.server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=self.port, log_level="error"))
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
            raise RuntimeError("server did not start")

    def stop(self) -> None:
        self.server.should_exit = True
        self.thread.join(timeout=5)


def test_schema_migrates_v1_to_v2_preserving_data(tmp_path):
    db = tmp_path / "migrate.sqlite3"
    code = create_pairing_code("ana", "Ana", db_path=db)
    device = pair_device(code["code"], db_path=db)
    store_upload(device["token"], {"clientBatchId": "b1", "attempts": [_attempt(1_780_000_000_000)]}, db_path=db)
    # Downgrade the test DB to the version-1 shape (no mechanical_plans table).
    connection = connect(db)
    connection.execute("DROP TABLE mechanical_plans")
    connection.execute("PRAGMA user_version = 1")
    connection.close()
    connection = connect(db)
    try:
        version = connection.execute("PRAGMA user_version").fetchone()[0]
        tables = {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        attempts = connection.execute("SELECT COUNT(*) FROM mechanical_attempts").fetchone()[0]
    finally:
        connection.close()
    assert version == 2
    assert "mechanical_plans" in tables
    assert attempts == 1
    assert store_stats(db_path=db)["attempts"] == 1


def test_rowid_cursor_paginates_without_duplicates_or_gaps(tmp_path):
    db = tmp_path / "cursor.sqlite3"
    code = create_pairing_code("ana", "Ana", db_path=db)
    device = pair_device(code["code"], db_path=db)
    now_ms = 1_790_000_000_000
    # All attempts share the same received timestamp: timestamp-only cursors would skip rows.
    store_upload(
        device["token"],
        {
            "clientBatchId": "batch-150",
            "attempts": [_attempt(1_780_000_000_000 + index * 1000, 100 + index) for index in range(150)],
        },
        db_path=db,
        now_ms=now_ms,
    )
    seen: list[str] = []
    cursor = 0
    pages = 0
    while True:
        page = list_received_attempts(player_id="ana", after_row_id=cursor, limit=40, db_path=db)
        pages += 1
        seen.extend(item["id"] for item in page["attempts"])
        assert page["count"] <= 40
        if not page["hasMore"]:
            break
        assert page["nextAfterRowId"] > cursor
        cursor = page["nextAfterRowId"]
        assert pages < 20
    assert len(seen) == 150
    assert len(set(seen)) == 150
    assert pages == 4
    # Legacy since_received_ms path still works for old clients.
    legacy = list_received_attempts(player_id="ana", since_received_ms=0, limit=50, db_path=db)
    assert legacy["count"] == 50
    assert legacy["truncated"] is True


def test_receiver_coach_auth_pairing_plan_isolation_and_revocation(tmp_path, monkeypatch):
    db = tmp_path / "prod.sqlite3"
    monkeypatch.setenv("AIMTRACKER_RECEIVER_COACH_TOKEN", "coach-secret-test-token")
    app = create_app(db_path=db)
    coach = TestClient(app)
    coach_headers = {"Authorization": "Bearer coach-secret-test-token"}

    # Coach endpoints require the separate coach token.
    assert coach.get("/api/coach/devices").status_code == 401
    assert (
        coach.get("/api/coach/devices", headers={"Authorization": "Bearer wrong"}).json()["code"]
        == "coach_unauthorized"
    )
    assert coach.get("/health").json()["contractVersion"] == 1

    # Two independent players and devices.
    for player_id, name in (("ana", "Ana"), ("beto", "Beto")):
        created = coach.post(
            "/api/coach/pairing-codes", headers=coach_headers, json={"playerId": player_id, "playerName": name}
        )
        assert created.status_code == 200
        code = created.json()["code"]
        paired = coach.post(
            "/api/device/pair", json={"code": code, "deviceName": f"PC {name}", "installId": f"install-{player_id}"}
        )
        assert paired.status_code == 200
        assert paired.json()["playerId"] == player_id
    devices = coach.get("/api/coach/devices", headers=coach_headers).json()["devices"]
    assert len(devices) == 2
    by_player = {device["playerId"]: device for device in devices}
    # Re-pair tokens to exercise device isolation: create fresh code/device for each in separate DB calls is not possible
    # once used, so reuse tokens through direct pairing API above? We stored no plaintext tokens. Pair new codes again.
    tokens: dict[str, str] = {}
    for player_id, name in (("ana", "Ana"), ("beto", "Beto")):
        created = coach.post(
            "/api/coach/pairing-codes", headers=coach_headers, json={"playerId": player_id, "playerName": name}
        ).json()
        paired = (
            TestClient(app)
            .post(
                "/api/device/pair",
                json={"code": created["code"], "deviceName": f"PC2 {name}", "installId": f"install2-{player_id}"},
            )
            .json()
        )
        tokens[player_id] = paired["token"]
    # Each device can only upload for its own player.
    bad = TestClient(app).post(
        "/api/device/upload",
        headers={"Authorization": f"Bearer {tokens['ana']}"},
        json={"clientBatchId": "cross", "playerId": "beto", "attempts": [_attempt(1_780_000_000_000)]},
    )
    assert bad.status_code == 403 and bad.json()["code"] == "player_mismatch"
    upload = TestClient(app).post(
        "/api/device/upload",
        headers={"Authorization": f"Bearer {tokens['ana']}"},
        json={"clientBatchId": "ana-b1", "attempts": [_attempt(1_780_000_000_000, 111.0, "Ana Drill")]},
    )
    assert upload.status_code == 200
    upload_b = TestClient(app).post(
        "/api/device/upload",
        headers={"Authorization": f"Bearer {tokens['beto']}"},
        json={"clientBatchId": "beto-b1", "attempts": [_attempt(1_780_000_000_000, 222.0, "Beto Drill")]},
    )
    assert upload_b.status_code == 200

    # Plans are scoped to each device's bound player.
    plans = [
        {
            "playerId": "ana",
            "playerName": "Ana",
            "teamName": "Equipo QA",
            "date": "2026-12-14",
            "timezone": "America/Mexico_City",
            "mode": "train",
            "routineName": "Rutina Ana",
            "routineVersionNumber": 1,
            "exercises": [{"order": 1, "scenarioName": "Ana Drill", "category": "Precision"}],
            "generatedAtMs": 1,
        },
        {
            "playerId": "beto",
            "playerName": "Beto",
            "teamName": "Equipo QA",
            "date": "2026-12-14",
            "timezone": "America/Mexico_City",
            "mode": "train",
            "routineName": "Rutina Beto",
            "routineVersionNumber": 1,
            "exercises": [{"order": 1, "scenarioName": "Beto Drill", "category": "Precision"}],
            "generatedAtMs": 1,
        },
    ]
    published = coach.post("/api/coach/plans", headers=coach_headers, json={"teamName": "Equipo QA", "plans": plans})
    assert published.status_code == 200 and published.json()["published"] == 2
    plan_ana = (
        TestClient(app).get("/api/device/plan", headers={"Authorization": f"Bearer {tokens['ana']}"}).json()["plan"]
    )
    plan_beto = (
        TestClient(app).get("/api/device/plan", headers={"Authorization": f"Bearer {tokens['beto']}"}).json()["plan"]
    )
    assert plan_ana["playerId"] == "ana" and plan_ana["routineName"] == "Rutina Ana"
    assert plan_beto["playerId"] == "beto" and plan_beto["routineName"] == "Rutina Beto"
    assert "Beto Drill" not in str(plan_ana)

    received = coach.get("/api/coach/received", headers=coach_headers, params={"afterRowId": 0, "limit": 10}).json()
    assert received["count"] == 2
    assert {item["playerId"] for item in received["attempts"]} == {"ana", "beto"}
    summary = coach.get("/api/coach/summary", headers=coach_headers).json()
    assert summary["contractVersion"] == 1
    assert len(summary["devices"]) == 4
    assert {batch["playerId"] for batch in summary["batches"]} == {"ana", "beto"}

    # Revoke Ana's device by id: immediate rejection while Beto keeps working.
    ana_device_id = devices[0]["id"] if devices[0]["playerId"] == "ana" else devices[1]["id"]
    revoked = coach.post(f"/api/coach/devices/{ana_device_id}/revoke", headers=coach_headers, json={"reason": "test"})
    assert revoked.status_code == 200
    assert by_player["ana"]["id"]
    # The fresh token for ana uses a different device id; revoke that specific one via list.
    ana_device = next(
        device
        for device in coach.get("/api/coach/devices", headers=coach_headers, params={"playerId": "ana"}).json()[
            "devices"
        ]
        if device["id"] != ana_device_id
    )
    assert coach.post(f"/api/coach/devices/{ana_device['id']}/revoke", headers=coach_headers).status_code == 200
    denied = TestClient(app).get("/api/device/status", headers={"Authorization": f"Bearer {tokens['ana']}"})
    assert denied.status_code == 401 and denied.json()["code"] == "device_revoked"
    still = TestClient(app).get("/api/device/status", headers={"Authorization": f"Bearer {tokens['beto']}"})
    assert still.status_code == 200


def test_receiver_coach_endpoints_disabled_without_env(tmp_path, monkeypatch):
    monkeypatch.delenv("AIMTRACKER_RECEIVER_COACH_TOKEN", raising=False)
    client = TestClient(create_app(db_path=tmp_path / "x.sqlite3"))
    response = client.get("/api/coach/devices", headers={"Authorization": "Bearer anything"})
    assert response.status_code == 503
    assert response.json()["code"] == "coach_auth_unconfigured"


def test_rate_limits_and_contract_version_rejection(tmp_path):
    app = create_app(db_path=tmp_path / "limits.sqlite3", rate_limits={"pair": 2, "upload": 2, "general": 50})
    client = TestClient(app)
    # Unsupported explicit contract version fails clearly.
    bad = client.get("/health", headers={"X-AimTracker-Contract": "99"})
    assert bad.status_code == 426 and bad.json()["code"] == "contract_unsupported"
    ok = client.get("/health", headers={"X-AimTracker-Contract": "1"})
    assert ok.status_code == 200
    assert ok.headers.get("X-AimTracker-Contract") == "1"
    assert ok.headers.get("X-Content-Type-Options") == "nosniff"
    # Pairing endpoint is rate limited.
    first = client.post("/api/device/pair", json={"code": "AAAAA-BBBBB"})
    second = client.post("/api/device/pair", json={"code": "AAAAA-BBBBB"})
    third = client.post("/api/device/pair", json={"code": "AAAAA-BBBBB"})
    assert first.status_code == 401 and second.status_code == 401
    assert third.status_code == 429
    assert third.json()["code"] == "rate_limited"
    assert third.headers.get("Retry-After") == "60"


def test_receiver_backup_restore_is_verified_and_preserves_device_tokens(tmp_path):
    db = tmp_path / "source.sqlite3"
    code = create_pairing_code("ana", "Ana", db_path=db)
    device = pair_device(code["code"], device_name="PC Ana", db_path=db)
    store_upload(device["token"], {"clientBatchId": "b1", "attempts": [_attempt(1_780_000_000_000, 123.0)]}, db_path=db)
    publish_plans(
        [
            {
                "playerId": "ana",
                "playerName": "Ana",
                "date": "2026-12-14",
                "timezone": "America/Mexico_City",
                "mode": "train",
                "exercises": [],
            }
        ],
        db_path=db,
    )
    snapshot = export_receiver_backup(db_path=db)
    assert snapshot["format"] == "aimtracker-receiver-backup"
    assert "token" not in str(snapshot["tables"]["mechanical_devices"][0].get("token_hash", ""))
    # Restore into a clean DB.
    target = tmp_path / "restored.sqlite3"
    result = restore_receiver_backup(snapshot, db_path=target)
    assert result["verified"] is True
    assert result["restored"]["mechanical_attempts"] == 1
    assert result["restored"]["mechanical_devices"] == 1
    # Restored token hash still authenticates the existing device token.
    assert store_stats(db_path=target)["attempts"] == 1
    assert get_device_plan("ana", db_path=target)["playerName"] == "Ana"
    from aimtracker.mechanical_store import authenticate_token

    assert authenticate_token(device["token"], db_path=target)["id"] == device["deviceId"]
    # Tampered backup is rejected and leaves the target untouched.
    tampered = {**snapshot, "tables": {**snapshot["tables"], "mechanical_attempts": []}}
    with pytest.raises(MechanicalStoreError) as exc:
        restore_receiver_backup(tampered, db_path=target)
    assert exc.value.code == "invalid_backup"
    assert store_stats(db_path=target)["attempts"] == 1
    # Restoring a valid backup over an existing populated DB replaces atomically.
    other = tmp_path / "other.sqlite3"
    code2 = create_pairing_code("beto", "Beto", db_path=other)
    pair_device(code2["code"], db_path=other)
    restore_receiver_backup(snapshot, db_path=other)
    assert store_stats(db_path=other)["attempts"] == 1
    assert store_stats(db_path=other)["devices"] == 1
    assert store_stats(db_path=other)["profiles"] == 1


def test_main_api_proxies_coach_operations_to_remote_receiver(tmp_path, monkeypatch):
    monkeypatch.setenv("AIMTRACKER_KOVAAKS_ROOTS", str(tmp_path / "missing"))
    db = tmp_path / "remote.sqlite3"
    monkeypatch.setenv("AIMTRACKER_RECEIVER_COACH_TOKEN", "proxy-coach-token")
    live = _LiveServer(create_app(db_path=db))
    live.start()
    try:
        monkeypatch.setenv("AIMTRACKER_RECEIVER_URL", live.url)
        monkeypatch.setenv("AIMTRACKER_RECEIVER_COACH_TOKEN", "proxy-coach-token")
        monkeypatch.setenv("AIMTRACKER_PUBLIC_RECEIVER_URL", "https://sync.example.test")
        client = TestClient(main_api.app)
        status = client.get("/api/mechanical/status")
        assert status.status_code == 200
        assert status.json()["receiverMode"] == "remote"
        pairing = client.post("/api/mechanical/devices/pairing", json={"playerId": "ana", "playerName": "Ana"})
        assert pairing.status_code == 200
        body = pairing.json()
        assert body["receiverUrl"] == "https://sync.example.test"
        assert body["invite"].startswith("ATSYNC1.")
        import base64

        encoded = body["invite"].split(".")[1]
        encoded += "=" * (-len(encoded) % 4)
        assert base64.urlsafe_b64decode(encoded).decode() == "https://sync.example.test"
        paired = TestClient(create_app(db_path=db)).post(
            "/api/device/pair", json={"code": body["code"], "deviceName": "PC Ana"}
        )
        assert paired.status_code == 200
        token = paired.json()["token"]
        upload = TestClient(create_app(db_path=db)).post(
            "/api/device/upload",
            headers={"Authorization": f"Bearer {token}"},
            json={"clientBatchId": "proxy-b1", "attempts": [_attempt(1_780_000_000_000)]},
        )
        assert upload.status_code == 200
        devices = client.get("/api/mechanical/devices").json()
        assert len(devices["devices"]) == 1
        received = client.get("/api/mechanical/received", params={"afterRowId": 0, "limit": 10}).json()
        assert received["count"] == 1
        summary = client.get("/api/mechanical/receiver-summary").json()
        assert summary["stats"]["attempts"] == 1
        plans = client.post(
            "/api/mechanical/plans",
            json={
                "teamName": "Equipo",
                "plans": [
                    {
                        "playerId": "ana",
                        "playerName": "Ana",
                        "date": "2026-12-14",
                        "timezone": "America/Mexico_City",
                        "mode": "train",
                        "exercises": [],
                    }
                ],
            },
        )
        assert plans.status_code == 200
        plan = (
            TestClient(create_app(db_path=db))
            .get("/api/device/plan", headers={"Authorization": f"Bearer {token}"})
            .json()["plan"]
        )
        assert plan["playerId"] == "ana"
        revoked = client.post(
            f"/api/mechanical/devices/{paired.json()['deviceId']}/revoke", json={"reason": "proxy test"}
        )
        assert revoked.status_code == 200
        assert (
            TestClient(create_app(db_path=db))
            .get("/api/device/status", headers={"Authorization": f"Bearer {token}"})
            .status_code
            == 401
        )
    finally:
        live.stop()
        monkeypatch.delenv("AIMTRACKER_RECEIVER_URL", raising=False)
        monkeypatch.delenv("AIMTRACKER_RECEIVER_COACH_TOKEN", raising=False)
        monkeypatch.delenv("AIMTRACKER_PUBLIC_RECEIVER_URL", raising=False)


def test_remote_receiver_unavailable_returns_clear_error(tmp_path, monkeypatch):
    monkeypatch.setenv("AIMTRACKER_RECEIVER_URL", "http://127.0.0.1:9")
    monkeypatch.setenv("AIMTRACKER_RECEIVER_COACH_TOKEN", "token")
    client = TestClient(main_api.app)
    response = client.get("/api/mechanical/devices")
    assert response.status_code == 503
    assert response.json()["code"] == "receiver_unavailable"


def test_receiver_backup_and_restore_over_http(tmp_path, monkeypatch):
    monkeypatch.setenv("AIMTRACKER_RECEIVER_COACH_TOKEN", "backup-coach-token")
    db = tmp_path / "http.sqlite3"
    app = create_app(db_path=db)
    coach = TestClient(app)
    headers = {"Authorization": "Bearer backup-coach-token"}
    pairing = coach.post(
        "/api/coach/pairing-codes", headers=headers, json={"playerId": "ana", "playerName": "Ana"}
    ).json()
    paired = coach.post(
        "/api/device/pair", json={"code": pairing["code"], "deviceName": "PC", "installId": "install-http"}
    ).json()
    upload = coach.post(
        "/api/device/upload",
        headers={"Authorization": f"Bearer {paired['token']}"},
        json={"clientBatchId": "http-b1", "attempts": [_attempt(1_780_000_000_000)]},
    )
    assert upload.status_code == 200
    assert coach.get("/api/coach/backup").status_code == 401
    backup = coach.get("/api/coach/backup", headers=headers)
    assert backup.status_code == 200
    snapshot = backup.json()
    assert snapshot["tables"]["mechanical_attempts"]
    # Restore over a clean DB served by another app instance.
    restored_app = create_app(db_path=tmp_path / "http-restored.sqlite3")
    restored_client = TestClient(restored_app)
    restored = restored_client.post("/api/coach/restore", headers=headers, json=snapshot)
    assert restored.status_code == 200
    assert restored.json()["verified"] is True
    assert restored.json()["restored"]["mechanical_attempts"] == 1
    # A corrupted body does not wipe the existing DB.
    corrupt = {**snapshot, "checksum": "0" * 64}
    rejected = restored_client.post("/api/coach/restore", headers=headers, json=corrupt)
    assert rejected.status_code == 422
    received = restored_client.get("/api/coach/received", headers=headers).json()
    assert received["count"] == 1


def test_pre_pairing_attempts_are_accepted_and_reinstall_deduplicates_history(tmp_path):
    db = tmp_path / "prepair.sqlite3"
    code = create_pairing_code("ana", "Ana", db_path=db)
    first = pair_device(code["code"], device_name="PC vieja", db_path=db)
    # Files created before the device existed (e.g. old KovaaK's history scanned on first sync).
    old_start = 1_690_000_000_000  # well before the pairing timestamp
    batch = {
        "clientBatchId": "pre-pairing",
        "fullScan": True,
        "coverageStartUtcMs": old_start,
        "coverageEndUtcMs": old_start + 86_400_000,
        "attempts": [_attempt(old_start, 321.0, "Old Drill")],
    }
    uploaded = store_upload(first["token"], batch, db_path=db)
    assert uploaded["accepted"] == 1
    page = list_received_attempts(player_id="ana", after_row_id=0, limit=10, db_path=db)
    assert page["attempts"][0]["challengeStartUtcMs"] == old_start
    # Reinstall: a second device for the same player scans the same historical file again.
    second_code = create_pairing_code("ana", "Ana", db_path=db)
    second = pair_device(second_code["code"], device_name="PC reinstalada", db_path=db)
    replayed = store_upload(second["token"], {**batch, "clientBatchId": "reinstall-full-scan"}, db_path=db)
    assert replayed["accepted"] == 0
    assert replayed["duplicates"] == 1
    assert replayed["persistedTotal"] == 1
    # A new attempt with a later start from the reinstalled device is accepted normally.
    fresh = store_upload(
        second["token"],
        {**batch, "clientBatchId": "reinstall-new", "attempts": [_attempt(old_start + 60_000, 400.0, "Old Drill")]},
        db_path=db,
    )
    assert fresh["accepted"] == 1
    assert store_stats(db_path=db)["attempts"] == 2
