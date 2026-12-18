"""Tests for the read-only KovaaK's CSV/PERF readers."""

from __future__ import annotations

import os
import struct
import sys
from datetime import UTC, datetime
from pathlib import Path

import pytest

from aimtracker.kovaaks import (
    CSV_SUFFIX,
    DEFAULT_TIMEZONE,
    PERF_SUFFIX,
    KovaaksParseError,
    KovaaksRoot,
    discover_kovaaks_roots,
    parse_csv_bytes,
    parse_perf_bytes,
    scan_kovaaks_root,
    scan_local_installation,
)


def _varint(value: int) -> bytes:
    if value < 0:
        value &= (1 << 64) - 1
    out = bytearray()
    while True:
        byte = value & 0x7F
        value >>= 7
        if value:
            out.append(byte | 0x80)
        else:
            out.append(byte)
            return bytes(out)


def _field_varint(number: int, value: int) -> bytes:
    return _varint((number << 3) | 0) + _varint(value)


def _field_bytes(number: int, value: bytes) -> bytes:
    return _varint((number << 3) | 2) + _varint(len(value)) + value


def _field_float(number: int, value: float) -> bytes:
    return _varint((number << 3) | 5) + struct.pack("<f", value)


def _perf_message(
    *,
    scenario_name: str = "Test Scenario",
    scenario_hash: str = "abc123hash",
    start_utc_ms: int = 1782950400000,
    schema_version: int = 1,
    time_limit: float = 60.0,
    events: list[tuple[float, int, float | int]] | None = None,
    extra_header: bytes = b"",
) -> bytes:
    profile = _field_float(1, time_limit) + _field_bytes(2, b"Test Profile") + _field_bytes(8, b"TestMap.json")
    header = (
        _field_bytes(1, scenario_name.encode("utf-8"))
        + _field_bytes(2, scenario_hash.encode("utf-8"))
        + _field_varint(3, start_utc_ms)
        + _field_varint(4, schema_version)
        + _field_bytes(5, profile)
        + extra_header
    )
    payload = _field_bytes(1, header)
    for timestamp, event_field, value in events or []:
        if event_field in {2, 3, 4, 8, 9, 12, 13}:
            sub = _field_varint(1, int(value))
        else:
            sub = _field_float(1, float(value))
        event = _field_float(1, timestamp) + _field_bytes(event_field, sub)
        payload += _field_bytes(2, event)
    return payload


def _csv_text(
    *,
    scenario: str = "Test Scenario",
    scenario_hash: str = "abc123hash",
    score: float = 123.4,
    kills: int = 3,
    hits: int = 8,
    misses: int = 2,
    start: str = "18:00:00.000",
    game_version: str = "3.9.16.test",
    kills_rows: bool = True,
    footer: bool = True,
    bom: bool = False,
    newline: str = "\r\n",
) -> bytes:
    lines = [
        "Kill #,Timestamp,Bot,Weapon,TTK,Shots,Hits,Accuracy,Damage Done,Damage Possible,Efficiency,Cheated,OverShots"
    ]
    if kills_rows:
        lines.append("1,18:00:05.000,Bot,Weapon,0.200000s,2,2,1.000000,50.0,100.0,0.5,0,0")
        lines.append("2,18:00:10.000,Bot,Weapon,0.300000s,3,3,1.000000,75.0,150.0,0.5,0,1")
    if footer:
        lines += [
            "",
            "Weapon,Shots,Hits,Damage Done,Damage Possible,,Sens Scale,Horiz Sens,Vert Sens,FOV,Hide Gun,Crosshair,Crosshair Scale,Crosshair Color,ADS Sens,ADS Zoom Scale,Avg Target Scale,Avg Time Dilation",
            f"Weapon,{hits + misses},{hits},300.0,500.0,",
            "",
            f"Kills:,{kills}",
            "Deaths:,0",
            "Fight Time:,1.0",
            "Avg TTK:,0.250000",
            "Damage Done:,300.0",
            "Total Overshots:,4",
            "Hit Count:," + str(hits),
            "Miss Count:," + str(misses),
            f"Score:,{score}",
            f"Scenario:,{scenario}",
            f"Hash:,{scenario_hash}",
            f"Game Version:,{game_version}",
            f"Challenge Start:,{start}",
            "Pause Count:,1",
            "Pause Duration:,2",
        ]
    text = newline.join(lines) + newline
    return text.encode("utf-16") if bom else text.encode("utf-8")


def test_parse_csv_complete_ascii_and_summary_fields():
    data = _csv_text(score=123.4, kills=3, hits=8, misses=2, start="18:00:00.000")
    parsed = parse_csv_bytes(
        data, timezone_name="America/Mexico_City", file_name="Test Scenario - Challenge - 2026.07.01-18.01.00 Stats.csv"
    )
    assert parsed["complete"] is True
    assert parsed["errors"] == []
    assert parsed["scenario_name"] == "Test Scenario"
    assert parsed["scenario_hash"] == "abc123hash"
    assert parsed["score"] == pytest.approx(123.4)
    assert parsed["kills"] == 3
    assert parsed["shots_fired"] == 10
    assert parsed["shots_hit"] == 8
    assert parsed["shots_missed"] == 2
    assert parsed["accuracy"] == pytest.approx(0.8)
    assert parsed["overshots"] == 4
    assert parsed["pauses"] == 1
    assert parsed["damage_done"] == 300.0
    assert parsed["game_version"] == "3.9.16.test"
    # 18:00 local in America/Mexico_City (UTC-6) = 2026-07-02T00:00:00Z
    assert parsed["challenge_start_utc_ms"] == int(datetime(2026, 7, 2, 0, 0, tzinfo=UTC).timestamp() * 1000)


def test_parse_csv_utf16_bom_matches_ascii():
    data = _csv_text(bom=True)
    parsed = parse_csv_bytes(
        data, timezone_name="America/Mexico_City", file_name="Test Scenario - Challenge - 2026.07.01-18.01.00 Stats.csv"
    )
    assert parsed["complete"] is True
    assert parsed["score"] == pytest.approx(123.4)
    assert parsed["scenario_name"] == "Test Scenario"


def test_parse_csv_crosses_midnight_uses_start_day():
    data = _csv_text(start="23:59:50.000")
    parsed = parse_csv_bytes(
        data, timezone_name="America/Mexico_City", file_name="Test Scenario - Challenge - 2026.07.02-00.00.50 Stats.csv"
    )
    assert parsed["complete"] is True
    start = datetime.fromtimestamp(parsed["challenge_start_utc_ms"] / 1000, tz=UTC)
    # 2026-07-01 23:59:50 local (UTC-6) = 2026-07-02 05:59:50 UTC.
    assert start == datetime(2026, 7, 2, 5, 59, 50, tzinfo=UTC)
    assert parsed["duration_seconds"] == pytest.approx(60.0)


def test_parse_csv_incomplete_footer_is_not_complete():
    parsed = parse_csv_bytes(
        _csv_text(footer=False),
        file_name="Test Scenario - Challenge - 2026.07.01-18.01.00 Stats.csv",
    )
    assert parsed["complete"] is False
    assert any("incomplete_footer" in error for error in parsed["errors"])


def test_parse_csv_truncated_score_marks_incomplete():
    full = _csv_text().decode("utf-8")
    truncated = full[: full.index("Score:,") + len("Score:,")]
    parsed = parse_csv_bytes(
        truncated.encode("utf-8"),
        file_name="Test Scenario - Challenge - 2026.07.01-18.01.00 Stats.csv",
    )
    assert parsed["complete"] is False


def test_parse_csv_missing_header_is_corrupt():
    parsed = parse_csv_bytes(b"not,a,kovaaks,file\r\n", file_name="x Stats.csv")
    assert parsed["complete"] is False
    assert "missing_kill_header" in parsed["errors"]


def test_parse_csv_legacy_derives_scenario_name_from_filename():
    data = _csv_text(scenario="", scenario_hash="", start="14:46:48.000", game_version="3.9.2.legacy")
    parsed = parse_csv_bytes(
        data, timezone_name="America/Mexico_City", file_name="Legacy Map - 2026.06.02-23.53.00 Stats.csv"
    )
    assert parsed["complete"] is True
    assert parsed["scenario_name"] == "Legacy Map"
    assert parsed["scenario_hash"] == ""
    assert "scenario_name_from_filename" in parsed["warnings"]
    assert "filename_end_mismatch" in parsed["warnings"]
    assert parsed["duration_seconds"] is None


def test_parse_csv_localized_decimal_comma_is_accepted():
    data = _csv_text().decode("utf-8").replace("Score:,123.4", "Score:,123,4")
    parsed = parse_csv_bytes(
        data.encode("utf-8"), file_name="Test Scenario - Challenge - 2026.07.01-18.01.00 Stats.csv"
    )
    assert parsed["complete"] is True
    assert parsed["score"] == pytest.approx(123.4)


def test_parse_perf_schema_v1_aggregates_events():
    events = [
        (1.0, 2, 2),
        (1.0, 3, 2),
        (1.0, 5, 50.0),
        (1.0, 6, 100.0),
        (1.0, 7, 25.5),
        (1.0, 8, 1),
        (2.0, 2, 3),
        (2.0, 3, 2),
        (2.0, 4, 1),
        (2.0, 7, 30.0),
        (2.0, 8, 2),
        (2.0, 13, 1),
        (2.0, 16, 0.75),  # instantaneous: ignored in totals
    ]
    parsed = parse_perf_bytes(_perf_message(events=events))
    assert parsed["complete"] is True
    assert parsed["scenario_name"] == "Test Scenario"
    assert parsed["scenario_hash"] == "abc123hash"
    assert parsed["schema_version"] == 1
    assert parsed["challenge_start_utc_ms"] == 1782950400000
    assert parsed["time_limit"] == pytest.approx(60.0)
    assert parsed["events_count"] == len(events)
    assert parsed["totals"]["score"] == pytest.approx(55.5, abs=1e-4)
    assert parsed["totals"]["shots_fired"] == 5
    assert parsed["totals"]["shots_hit"] == 4
    assert parsed["totals"]["shots_missed"] == 1
    assert parsed["totals"]["kills"] == 3
    assert parsed["totals"]["damage_done"] == pytest.approx(50.0)
    assert parsed["totals"]["pause_count"] == 1
    assert "target_size" not in parsed["totals"]


def test_parse_perf_schema_v2_unknown_fields_are_skipped():
    payload = _perf_message(
        schema_version=2,
        events=[(1.0, 7, 10.0), (1.0, 2, 1)],
        extra_header=_field_varint(99, 7),
    ) + _field_bytes(9, b"future-top-level")
    parsed = parse_perf_bytes(payload)
    assert parsed["complete"] is True
    assert parsed["schema_version"] == 2
    assert parsed["totals"]["score"] == pytest.approx(10.0)
    assert parsed["totals"]["shots_fired"] == 1
    assert 99 in parsed["unknown_fields"]


def test_parse_perf_rejects_truncated_or_empty_files():
    with pytest.raises(KovaaksParseError):
        parse_perf_bytes(b"")
    valid = _perf_message(events=[(1.0, 2, 1)])
    with pytest.raises(KovaaksParseError):
        parse_perf_bytes(valid[:-3])
    with pytest.raises(KovaaksParseError):
        parse_perf_bytes(b"\x08\x01")


def test_parse_perf_missing_header_or_start_is_incomplete():
    header_only_name = _field_bytes(1, _field_bytes(1, b"Only Name"))
    parsed = parse_perf_bytes(_field_bytes(1, header_only_name))
    assert parsed["complete"] is False
    assert parsed["challenge_start_utc_ms"] is None


def _write_pair(
    root: Path, stem: str, *, csv_score: float = 100.0, perf_score: float = 100.0, start_ms: int = 1782950400000
):
    (root / "stats").mkdir(parents=True, exist_ok=True)
    (root / "performances").mkdir(parents=True, exist_ok=True)
    (root / "stats" / f"{stem}{CSV_SUFFIX}").write_bytes(_csv_text(score=csv_score))
    events = [(1.0, 7, perf_score)]
    (root / "performances" / f"{stem}{PERF_SUFFIX}").write_bytes(_perf_message(start_utc_ms=start_ms, events=events))


def _root(tmp_path: Path) -> KovaaksRoot:
    game = tmp_path / "FPSAimTrainer"
    (game / "stats").mkdir(parents=True, exist_ok=True)
    (game / "performances").mkdir(parents=True, exist_ok=True)
    return KovaaksRoot(game, game / "stats", game / "performances", "test")


def test_scan_pairs_csv_and_perf_and_reports_rejections(tmp_path):
    root = _root(tmp_path)
    stem = "Scenario One - Challenge - 2026.07.01-18.01.00"
    _write_pair(root.game_dir, stem)
    # Incomplete CSV and corrupt PERF are rejected without stopping the scan.
    (root.stats_dir / "Broken - Challenge - 2026.07.01-19.00.00 Stats.csv").write_bytes(_csv_text(footer=False))
    (root.perf_dir / "Corrupt - Challenge - 2026.07.01-19.00.00 Performance.perf").write_bytes(b"\xff\xff")
    result = scan_kovaaks_root(root, timezone_name="America/Mexico_City", now_ms=1783000000000 + 10_000_000)
    assert result["paired"] == 1
    assert len(result["attempts"]) == 1
    attempt = result["attempts"][0]
    assert attempt["source"] == "csv+perf"
    assert attempt["confidence"] == "confirmed"
    assert attempt["eligible"] is True
    assert attempt["scenario_name"] == "Test Scenario"
    assert attempt["score"] == pytest.approx(100.0)
    reasons = [item["reason"] for item in result["rejected"]]
    assert any(reason.startswith("incomplete:") for reason in reasons)
    assert any("unsupported wire type" in reason or "truncated" in reason or "invalid" in reason for reason in reasons)


def test_scan_guard_skips_still_writing_files_and_retries(tmp_path):
    root = _root(tmp_path)
    stem = "Scenario One - Challenge - 2026.07.01-18.01.00"
    _write_pair(root.game_dir, stem)
    for path in root.game_dir.rglob("*"):
        if path.is_file():
            os.utime(path, (1783000000, 1783000000))
    now_ms = 1783000000000
    skipped = scan_kovaaks_root(root, timezone_name="America/Mexico_City", guard_ms=5_000, now_ms=now_ms)
    assert skipped["attempts"] == []
    assert all(item["reason"] == "still_writing" for item in skipped["rejected"])
    later = scan_kovaaks_root(root, timezone_name="America/Mexico_City", guard_ms=5_000, now_ms=now_ms + 10_000)
    assert len(later["attempts"]) == 1
    assert later["rejected"] == []


def test_scan_score_mismatch_downgrades_confidence(tmp_path):
    root = _root(tmp_path)
    stem = "Scenario One - Challenge - 2026.07.01-18.01.00"
    _write_pair(root.game_dir, stem, csv_score=100.0, perf_score=140.0)
    result = scan_kovaaks_root(root, timezone_name="America/Mexico_City", now_ms=1783000000000 + 10_000_000)
    attempt = result["attempts"][0]
    assert attempt["confidence"] == "probable"
    assert "score_mismatch" in attempt["warnings"]
    assert attempt["eligible"] is True


def test_scan_csv_only_and_perf_only_are_probable(tmp_path):
    root = _root(tmp_path)
    (root.stats_dir / "Csv Only - Challenge - 2026.07.01-18.01.00 Stats.csv").write_bytes(_csv_text())
    (root.perf_dir / "Perf Only - Challenge - 2026.07.01-18.02.00 Performance.perf").write_bytes(
        _perf_message(scenario_name="Perf Only", scenario_hash="perfhash", events=[(1.0, 7, 12.5), (1.0, 2, 1)])
    )
    result = scan_kovaaks_root(root, timezone_name="America/Mexico_City", now_ms=1783000000000 + 10_000_000)
    sources = {attempt["source"]: attempt for attempt in result["attempts"]}
    assert set(sources) == {"csv", "perf"}
    assert sources["csv"]["confidence"] == "probable"
    assert "perf_missing" in sources["csv"]["warnings"]
    assert sources["perf"]["confidence"] == "probable"
    assert "csv_missing" in sources["perf"]["warnings"]
    assert sources["perf"]["score"] == pytest.approx(12.5)


def test_scan_renamed_duplicate_files_count_once(tmp_path):
    root = _root(tmp_path)
    stem = "Scenario One - Challenge - 2026.07.01-18.01.00"
    _write_pair(root.game_dir, stem)
    renamed = "Scenario One - Challenge - 2026.07.01-18.05.00"
    (root.stats_dir / f"{renamed}{CSV_SUFFIX}").write_bytes((root.stats_dir / f"{stem}{CSV_SUFFIX}").read_bytes())
    (root.perf_dir / f"{renamed}{PERF_SUFFIX}").write_bytes((root.perf_dir / f"{stem}{PERF_SUFFIX}").read_bytes())
    result = scan_kovaaks_root(root, timezone_name="America/Mexico_City", now_ms=1783000000000 + 10_000_000)
    assert len(result["attempts"]) == 1
    assert result["duplicates_ignored"] == 1


def test_scan_legacy_pair_without_challenge_segment_and_wrong_start_clock(tmp_path):
    root = _root(tmp_path)
    csv_name = "Legacy Map - 2026.06.02-23.53.00 Stats.csv"
    perf_name = "Legacy Map - Challenge - 2026.06.02-23.53.00 Performance.perf"
    (root.stats_dir / csv_name).write_bytes(
        _csv_text(scenario="", scenario_hash="", score=768.0, start="14:46:48.000", game_version="3.9.2")
    )
    (root.perf_dir / perf_name).write_bytes(
        _perf_message(
            scenario_name="Legacy Map",
            scenario_hash="legacyhash",
            start_utc_ms=1780465916000,
            events=[(1.0, 7, 768.0)],
        )
    )
    result = scan_kovaaks_root(root, timezone_name="America/Mexico_City", now_ms=1783000000000 + 10_000_000)
    assert len(result["attempts"]) == 1
    attempt = result["attempts"][0]
    assert attempt["challenge_start_utc_ms"] == 1780465916000
    assert attempt["score"] == pytest.approx(768.0)
    assert attempt["confidence"] == "probable"
    assert "start_time_mismatch" in attempt["warnings"]
    assert attempt["scenario_name"] == "Legacy Map"


def test_synthetic_library_read_only(tmp_path, monkeypatch):
    library = str(tmp_path / "Steam Library á" / "steamapps" / "common" / "FPSAimTrainer" / "FPSAimTrainer")
    for i in range(32):
        _write_pair(Path(library), f"Scenario {i} - Challenge - 2026.07.01-18.{i + 1:02}.00")
    monkeypatch.setenv("AIMTRACKER_KOVAAKS_ROOTS", library)
    roots = discover_kovaaks_roots()
    if not roots:
        pytest.fail("No fixture library discovered")
    root = roots[0]
    before = {
        str(p): (p.stat().st_size, p.stat().st_mtime_ns)
        for p in list(root.stats_dir.glob("*"))[:30] + list(root.perf_dir.glob("*"))[:30]
        if p.is_file()
    }
    result = scan_local_installation(timezone_name="America/Mexico_City", guard_ms=0, now_ms=1800000000000)
    after = {
        str(p): (p.stat().st_size, p.stat().st_mtime_ns)
        for p in list(root.stats_dir.glob("*"))[:30] + list(root.perf_dir.glob("*"))[:30]
        if p.is_file()
    }
    assert before == after  # reader is read-only
    assert result["roots_found"] >= 1
    assert len(result["attempts"]) >= 1
    attempts = result["attempts"]
    assert all(a["challenge_start_utc_ms"] and a["challenge_start_utc_ms"] > 0 for a in attempts)
    assert all(a["scenario_name"] for a in attempts)
    assert all(a["score"] is not None for a in attempts)
    # Require a majority of confirmed pairs in the fixture library.
    confirmed = sum(1 for a in attempts if a["confidence"] == "confirmed")
    assert confirmed >= 0.9 * len(attempts)
    assert all(0.0 <= a["accuracy"] <= 1.0 for a in attempts if a["accuracy"] is not None)


def test_discover_roots_accepts_explicit_and_respects_missing(tmp_path):
    root = _root(tmp_path)
    roots = discover_kovaaks_roots([tmp_path / "does-not-exist", root.game_dir])
    assert any(r.stats_dir == root.stats_dir for r in roots)


def test_default_timezone_uses_configuration_or_utc():
    assert DEFAULT_TIMEZONE == (os.getenv("AIMTRACKER_TIMEZONE", "").strip() or "UTC")
    assert sys.version_info >= (3, 12)


def test_explicit_root_is_not_merged_with_environment(tmp_path, monkeypatch):
    first, second = _root(tmp_path / "a"), _root(tmp_path / "b")
    monkeypatch.setenv("AIMTRACKER_KOVAAKS_ROOTS", str(second.game_dir))
    assert [r.game_dir for r in discover_kovaaks_roots([first.game_dir])] == [first.game_dir]
    assert not discover_kovaaks_roots([tmp_path / "missing"])


@pytest.mark.parametrize("date", ["2026.03.29", "2026.10.25"])
def test_csv_clock_does_not_invent_utc_for_skipped_or_repeated_hour(date):
    row = parse_csv_bytes(
        _csv_text(start="02:25:00.000"), file_name=f"Test - {date}-02.26.00 Stats.csv", timezone_name="Europe/Madrid"
    )
    assert row["challenge_start_utc_ms"] is None
    assert "ambiguous_local_time" in row["warnings"]


def test_steam_index_and_non_ascii_library(tmp_path, monkeypatch):
    steam = tmp_path / "Steam"
    (steam / "steamapps").mkdir(parents=True)
    folder = tmp_path / "Juegos á & b"
    _root(folder / "steamapps" / "common" / "FPSAimTrainer")
    (steam / "steamapps" / "libraryfolders.vdf").write_text(f'"path" "{folder.as_posix()}"', encoding="utf-8")
    monkeypatch.setenv("STEAM_PATH", str(steam))
    monkeypatch.delenv("AIMTRACKER_KOVAAKS_ROOTS", raising=False)
    assert discover_kovaaks_roots()[0].game_dir.is_relative_to(folder)


def test_mixed_perf_profiles_in_one_folder_are_rejected(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from aimtracker.api import app

    game = _root(tmp_path).game_dir
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "empty"))
    monkeypatch.setenv("AIMTRACKER_KOVAAKS_ROOTS", str(game))
    for i in range(2):
        stem = f"Test Scenario - Challenge - 2026.07.01-18.0{i}.00"
        _write_pair(game, stem, start_ms=1782950400000 + i * 60000)
    perf = game / "performances" / f"{stem}{PERF_SUFFIX}"
    perf.write_bytes(perf.read_bytes().replace(b"Test Profile", b"Fake Profile"))
    result = TestClient(app).post("/api/mechanical/scan-local", json={"guard_ms": 0})
    assert result.status_code == 409 and result.json()["code"] == "shared_profiles"
    assert "Fake Profile" not in result.text and "Test Profile" not in result.text


def test_missing_configured_root_never_falls_back_to_steam(tmp_path, monkeypatch):
    from aimtracker import kovaaks

    monkeypatch.setenv("AIMTRACKER_KOVAAKS_ROOTS", str(tmp_path / "missing"))
    monkeypatch.setattr(kovaaks, "_steam_library_paths", lambda: pytest.fail("Unexpected fallback"))
    assert discover_kovaaks_roots() == []


@pytest.mark.parametrize("directory", ["stats", "performances", ""])
def test_api_selects_only_explicit_folder(tmp_path, monkeypatch, directory):
    from fastapi.testclient import TestClient

    from aimtracker.api import app

    game = tmp_path / "Trainer á & 1"
    _write_pair(game, "Test Scenario - Challenge - 2026.07.01-18.00.00")
    monkeypatch.setenv("AIMTRACKER_KOVAAKS_ROOTS", str(tmp_path / "missing"))
    response = TestClient(app).post("/api/mechanical/scan-local", json={"root": str(game / directory), "guard_ms": 0})
    assert response.status_code == 200 and len(response.json()["attempts"]) == 1
    assert str(tmp_path.name) not in response.text
    assert TestClient(app).post("/api/mechanical/scan-local", json={}).status_code == 404


@pytest.mark.parametrize("directory", ["relative", "", "//file.invalid/share", r"\\server\share"])
def test_invalid_root_does_not_fall_back(tmp_path, monkeypatch, directory):
    from fastapi.testclient import TestClient

    from aimtracker.api import app

    monkeypatch.setenv("AIMTRACKER_KOVAAKS_ROOTS", str(_root(tmp_path).game_dir))
    response = TestClient(app).post("/api/mechanical/scan-local", json={"root": directory})
    assert response.status_code == 422 and response.json()["code"] == "invalid_root"


def _upload(files):
    from base64 import b64encode

    from fastapi.testclient import TestClient

    from aimtracker.api import app

    return TestClient(app).post(
        "/api/mechanical/import-files",
        json={"files": [{"name": n, "base64": b64encode(data).decode()} for n, data in files]},
    )


def test_import_selected_files_marks_partial_and_discards_paths(tmp_path, monkeypatch):
    from aimtracker import kovaaks

    monkeypatch.setattr(kovaaks, "_steam_library_paths", lambda: pytest.fail("Unexpected Steam lookup"))
    game = tmp_path / "private"
    _write_pair(game, "Test Scenario - Challenge - 2026.07.01-18.00.00")
    files = [(path.name, path.read_bytes()) for path in game.rglob("*") if path.is_file()]
    response = _upload([*files, ("private-fixture.Perf", b"bad")])
    assert response.status_code == 200
    assert response.json()["full_scan"] is False
    assert response.json()["paired"] == 1 and len(response.json()["rejected"]) == 1
    assert all(
        term not in response.text
        for term in ("source_files", "player_profile", "private-fixture", "Test Profile", "aim-import-")
    )
    assert _upload([*files, *files]).status_code == 409


@pytest.mark.parametrize(
    "name",
    ["..\\escape.csv", "../escape.perf", "/etc/file.csv", "a.txt", "CON.csv", "x:evil.perf", "file.csv:evil.csv"],
)
def test_upload_rejects_invalid_names(name):
    response = _upload([(name, b"bad")])
    assert response.status_code == 422 and response.json()["code"] == "invalid_file"


def test_selection_mixed_profiles_are_rejected(tmp_path):
    game = tmp_path / "private"
    for i in range(2):
        _write_pair(game, f"Test Scenario - Challenge - 2026.07.01-18.0{i}.00", start_ms=1782950400000 + i * 60000)
    files = [
        (
            path.name,
            path.read_bytes().replace(b"Test Profile", b"Fake Profile")
            if "18.01.00" in path.name
            else path.read_bytes(),
        )
        for path in game.rglob("*")
        if path.is_file()
    ]
    response = _upload(files)
    assert response.status_code == 409 and response.json()["code"] == "shared_profiles"


def test_missing_half_of_game_cannot_certify_coverage(tmp_path):
    root = tmp_path / "archive"
    (root / "stats").mkdir(parents=True)
    result = scan_local_installation(explicit_roots=[root])
    assert result["roots_found"] == 1 and result["full_scan"] is False and result["warnings"]
