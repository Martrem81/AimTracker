"""Five independent sync client processes + receiver process + coach API process."""

from __future__ import annotations

import json
import os
import socket
import struct
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TOOLS = ROOT / "tools"


def _free_port() -> int:
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return port


def _http_json(url: str, *, method: str = "GET", body: dict | None = None) -> dict:
    data = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(
        url,
        data=data,
        headers={"Content-Type": "application/json", "Accept": "application/json"},
        method=method,
    )
    with urllib.request.urlopen(request, timeout=10) as response:
        return json.loads(response.read().decode("utf-8"))


def _wait_health(url: str, timeout: float = 35.0) -> None:
    deadline = time.time() + timeout
    last_error: Exception | None = None
    while time.time() < deadline:
        try:
            payload = _http_json(url)
            if payload.get("status") == "ok":
                return
        except Exception as exc:  # noqa: BLE001
            last_error = exc
        time.sleep(0.25)
    raise AssertionError(f"service did not become healthy: {url}: {last_error}")


def _write_csv(stats_dir: Path, stem: str, scenario: str, score: float, start: str = "18:00:00.000") -> None:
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
        f"Scenario:,{scenario}",
        "Hash:,hash-mp",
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


def _write_perf(perf_dir: Path, stem: str, scenario: str, score: float, start_ms: int) -> None:
    perf_dir.mkdir(parents=True, exist_ok=True)
    header = (
        _f_bytes(1, scenario.encode())
        + _f_bytes(2, b"hash-mp")
        + _f_varint(3, start_ms)
        + _f_varint(4, 1)
        + _f_bytes(5, _f_float(1, 60.0))
    )
    event = _f_float(1, 1.0) + _f_bytes(7, _f_float(1, score))
    (perf_dir / f"{stem} Performance.perf").write_bytes(_f_bytes(1, header) + _f_bytes(2, event))


def _write_root(root: Path, player_key: str) -> None:
    game = root / f"game-{player_key}"
    stats = game / "stats"
    perf = game / "performances"
    for index, score in enumerate((120.0, 130.0)):
        scenario = f"{player_key} Drill {index + 1}"
        stem = f"{scenario} - Challenge - 2026.12.14-18.0{index}.00"
        start_ms = 1_797_290_400_000 + index * 60_000
        _write_csv(stats, stem, scenario, score)
        _write_perf(perf, stem, scenario, score, start_ms)
    return game


def _env_for(base: dict[str, str], extra: dict[str, str]) -> dict[str, str]:
    env = dict(base)
    env.update(extra)
    return env


def _wait_exit(process: subprocess.Popen, timeout: float = 10.0) -> None:
    if process.poll() is not None:
        return
    process.terminate()
    try:
        process.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait(timeout=5)


def test_receiver_coach_and_five_independent_client_processes(tmp_path: Path) -> None:
    # Skip if the long-lived uvicorn processes can't bind in this environment.
    try:
        socket.create_connection(("127.0.0.1", 1), timeout=0.1).close()
    except OSError:
        pass
    db = tmp_path / "shared.sqlite3"
    receiver_port = _free_port()
    coach_port = _free_port()
    receiver_url = f"http://127.0.0.1:{receiver_port}"
    coach_url = f"http://127.0.0.1:{coach_port}"
    base_env = os.environ.copy()
    base_env["LOCALAPPDATA"] = str(tmp_path / "appdata")
    base_env["AIMTRACKER_TIMEZONE"] = "America/Mexico_City"
    base_env["AIMTRACKER_SYNC_LANGUAGE"] = "es"
    base_env["PYTHONPATH"] = str(ROOT / "src")
    base_env["PYTHONDONTWRITEBYTECODE"] = "1"
    receiver_env = _env_for(
        base_env,
        {
            "AIMTRACKER_MECHANICAL_DB": str(db),
            "AIMTRACKER_RECEIVER_HOST": "127.0.0.1",
            "AIMTRACKER_RECEIVER_PORT": str(receiver_port),
            "AIMTRACKER_RECEIVER_COACH_TOKEN": "multiprocess-coach-token",
        },
    )
    coach_env = _env_for(base_env, {"AIMTRACKER_MECHANICAL_DB": str(db)})
    receiver = subprocess.Popen(
        [
            sys.executable,
            "-m",
            "uvicorn",
            "aimtracker.mechanical_receiver:app",
            "--host",
            "127.0.0.1",
            "--port",
            str(receiver_port),
            "--log-level",
            "error",
        ],
        cwd=ROOT,
        env=receiver_env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    coach = subprocess.Popen(
        [
            sys.executable,
            "-m",
            "uvicorn",
            "aimtracker.api:app",
            "--host",
            "127.0.0.1",
            "--port",
            str(coach_port),
            "--log-level",
            "error",
        ],
        cwd=ROOT,
        env=coach_env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        _wait_health(f"{receiver_url}/health")
        _wait_health(f"{coach_url}/health")
        players = [f"jugadora-{index}" for index in range(5)]
        roots = {player: _write_root(tmp_path / "roots", player) for player in players}
        devices: dict[str, str] = {}
        for index, player in enumerate(players):
            pairing = _http_json(
                f"{coach_url}/api/mechanical/devices/pairing",
                method="POST",
                body={"playerId": player, "playerName": f"Jugadora {index + 1}"},
            )
            state_dir = tmp_path / "client-states" / player
            client_env = _env_for(
                base_env,
                {
                    "AIMTRACKER_SYNC_STATE_DIR": str(state_dir),
                    "AIMTRACKER_KOVAAKS_ROOTS": str(roots[player]),
                },
            )
            pair = subprocess.run(
                [
                    sys.executable,
                    str(TOOLS / "kovaaks_sync_client.py"),
                    "pair",
                    "--server",
                    receiver_url,
                    "--code",
                    pairing["code"],
                    "--name",
                    f"PC {index + 1}",
                    "--accept-consent",
                    "--no-initial-sync",
                ],
                cwd=ROOT,
                env=client_env,
                capture_output=True,
                text=True,
                timeout=30,
            )
            assert pair.returncode == 0, pair.stdout + pair.stderr
            sync = subprocess.run(
                [sys.executable, str(TOOLS / "kovaaks_sync_client.py"), "sync", "--once", "--guard-ms", "0"],
                cwd=ROOT,
                env=client_env,
                capture_output=True,
                text=True,
                timeout=30,
            )
            assert sync.returncode == 0, sync.stdout + sync.stderr
            state = json.loads((state_dir / "state.json").read_text(encoding="utf-8"))
            assert "token" not in state, "DPAPI-protected state must not contain a plaintext token"
            assert "tokenProtected" in state
            devices[player] = state["deviceId"]

        device_list = _http_json(f"{coach_url}/api/mechanical/devices")
        assert len(device_list["devices"]) == 5
        assert all(device["status"] == "active" for device in device_list["devices"])
        received = _http_json(f"{coach_url}/api/mechanical/received?afterRowId=0&limit=100")
        assert received["count"] == 10
        by_player: dict[str, list[str]] = {}
        for attempt in received["attempts"]:
            by_player.setdefault(attempt["playerId"], []).append(attempt["scenarioName"])
        assert set(by_player) == set(players)
        for index, player in enumerate(players):
            names = sorted(by_player[player])
            assert names == [f"jugadora-{index} Drill 1", f"jugadora-{index} Drill 2"]
            assert all(name.startswith(player) for name in names), "no cross-player attribution"

        # Revoke one device through the coach API; its next client sync is rejected while others continue.
        revoke = _http_json(
            f"{coach_url}/api/mechanical/devices/{devices[players[0]]}/revoke",
            method="POST",
            body={"reason": "prueba multiproceso"},
        )
        assert revoke["status"] == "revoked"
        revoked_env = _env_for(
            base_env,
            {
                "AIMTRACKER_SYNC_STATE_DIR": str(tmp_path / "client-states" / players[0]),
                "AIMTRACKER_KOVAAKS_ROOTS": str(roots[players[0]]),
            },
        )
        # Add one fresh file to prove the client attempts a new upload, not just a cached heartbeat.
        _write_csv(
            roots[players[0]] / "stats",
            "jugadora-0 Drill 3 - Challenge - 2026.12.14-19.00.00",
            "jugadora-0 Drill 3",
            200.0,
        )
        _write_perf(
            roots[players[0]] / "performances",
            "jugadora-0 Drill 3 - Challenge - 2026.12.14-19.00.00",
            "jugadora-0 Drill 3",
            200.0,
            1_797_294_000_000,
        )
        denied = subprocess.run(
            [sys.executable, str(TOOLS / "kovaaks_sync_client.py"), "sync", "--once", "--guard-ms", "0"],
            cwd=ROOT,
            env=revoked_env,
            capture_output=True,
            text=True,
            timeout=30,
        )
        assert denied.returncode == 2
        assert "revocado" in (denied.stdout + denied.stderr).lower()
        # Other player's client still works after receiver restart.
        _wait_health(f"{receiver_url}/health")
        healthy_env = _env_for(
            base_env,
            {
                "AIMTRACKER_SYNC_STATE_DIR": str(tmp_path / "client-states" / players[1]),
                "AIMTRACKER_KOVAAKS_ROOTS": str(roots[players[1]]),
            },
        )
        ok_again = subprocess.run(
            [sys.executable, str(TOOLS / "kovaaks_sync_client.py"), "status", "--local-only"],
            cwd=ROOT,
            env=healthy_env,
            capture_output=True,
            text=True,
            timeout=30,
        )
        assert ok_again.returncode == 0
        assert players[1] in ok_again.stdout
    finally:
        _wait_exit(coach)
        _wait_exit(receiver)
