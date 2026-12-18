"""Read-only readers for the official KovaaK's local statistics files.

Scope and sources
-----------------
KovaaK's writes two companion files for every completed challenge, documented
by the vendor at ``https://wiki.kovaaks.com/en/home/KovaaK's/PerformanceFiles``:

* ``stats/<stem> Stats.csv`` — one row per kill plus a footer summary
  (Score, Kills, Deaths, Damage, Hit/Miss Count, Overshots, Scenario, Hash,
  Game Version, Challenge Start local clock, Pause Count/Duration, settings).
* ``performances/<stem> Performance.perf`` — Protocol Buffers (proto3),
  schema version 1: ``PerformanceFile{ Header header = 1; repeated Event events = 2; }``
  with per-tick metrics and ``challenge_start_utc`` in Unix milliseconds UTC.

We read the documented schema with a small wire-format decoder instead of
depending on ``protobuf`` (no extra runtime dependency) and we never write to
the game folder.  The CSV footer is the authoritative source for the final
score; the .perf file supplies the exact UTC start, the scenario hash and the
per-tick total as a cross-check.

See README.md for supported formats and privacy boundaries.
"""

from __future__ import annotations

import os
import re
import struct
import time
import unicodedata
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from datetime import time as dt_time
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

DEFAULT_TIMEZONE = os.getenv("AIMTRACKER_TIMEZONE", "").strip() or "UTC"
CSV_SUFFIX = " Stats.csv"
PERF_SUFFIX = " Performance.perf"
CSV_HEADER = (
    "Kill #,Timestamp,Bot,Weapon,TTK,Shots,Hits,Accuracy,Damage Done,Damage Possible,Efficiency,Cheated,OverShots"
)
WEAPON_HEADER_PREFIX = "Weapon,Shots,Hits,Damage Done,Damage Possible"
FILENAME_TIMESTAMP_RE = re.compile(r" - (\d{4})\.(\d{2})\.(\d{2})-(\d{2})\.(\d{2})\.(\d{2})$")
CLOCK_RE = re.compile(r"^(\d{1,2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?$")
SUMMARY_LINE_RE = re.compile(r"^([^,:][^,]*):,(.*)$")

# Tolerance used to cross-check the .perf per-tick score sum against the CSV
# final score.  Small discrepancies arise from floating-point rounding
# on scores around 845 (float32 accumulation), so 0.05 is generous and still
# catches real inconsistencies.
SCORE_TOLERANCE_ABS = 0.05
SCORE_TOLERANCE_REL = 0.001
PAIR_START_TOLERANCE_MS = 3_000

# Event oneof field number -> (aggregate key, shape).  Mirrors performance.proto
# downloaded from the vendor wiki (schema version 1).  Fields 16..18 are
# instantaneous values that do not contribute to final totals.
_EVENT_FIELDS: dict[int, tuple[str, str]] = {
    2: ("shots_fired", "count"),
    3: ("shots_hit", "count"),
    4: ("shots_missed", "count"),
    5: ("damage_done", "delta"),
    6: ("damage_possible", "delta"),
    7: ("score", "delta"),
    8: ("kills", "count"),
    9: ("deaths", "count"),
    10: ("overshots", "count"),
    11: ("player_damage_taken", "delta"),
    12: ("reloads", "count"),
    13: ("pause_count", "count"),
    14: ("distance_traveled", "delta"),
    15: ("mbs_points", "delta"),
    16: ("target_size", "value"),
    17: ("target_speed", "value"),
    18: ("random_sens_scale", "value"),
}


class KovaaksParseError(ValueError):
    """A file cannot be interpreted with the documented format."""


def normalize_scenario_name(name: str) -> str:
    """Comparable scenario identity: Unicode-normalized, trimmed, case-folded."""
    normalized = unicodedata.normalize("NFKC", str(name or ""))
    normalized = " ".join(normalized.split())
    return normalized.casefold()


def scenario_key_for(name: str, scenario_hash: str | None = None) -> str:
    """Stable scenario key used by AimTracker (name first, optional hash)."""
    slug = re.sub(r"[^a-z0-9]+", "-", normalize_scenario_name(name)).strip("-")
    if slug:
        return slug[:120]
    if scenario_hash:
        return f"hash-{scenario_hash[:24]}"
    return "unknown-scenario"


# ---------------------------------------------------------------------------
# Minimal protobuf wire reader (schema documented by KovaaK's)
# ---------------------------------------------------------------------------


def _read_varint(data: bytes, pos: int) -> tuple[int, int]:
    result = 0
    shift = 0
    length = len(data)
    while True:
        if pos >= length:
            raise KovaaksParseError("truncated varint")
        byte = data[pos]
        pos += 1
        result |= (byte & 0x7F) << shift
        if not byte & 0x80:
            return result, pos
        shift += 7
        if shift > 70:
            raise KovaaksParseError("varint too long")


def _iter_fields(data: bytes) -> Iterable[tuple[int, int, Any]]:
    """Yield (field_number, wire_type, value) for one protobuf message."""
    pos = 0
    length = len(data)
    while pos < length:
        key, pos = _read_varint(data, pos)
        field_number = key >> 3
        wire_type = key & 0x07
        if field_number <= 0:
            raise KovaaksParseError("invalid field number 0")
        if wire_type == 0:
            value, pos = _read_varint(data, pos)
        elif wire_type == 1:
            if pos + 8 > length:
                raise KovaaksParseError("truncated fixed64")
            value = data[pos : pos + 8]
            pos += 8
        elif wire_type == 2:
            size, pos = _read_varint(data, pos)
            if pos + size > length:
                raise KovaaksParseError("truncated length-delimited field")
            value = data[pos : pos + size]
            pos += size
        elif wire_type == 5:
            if pos + 4 > length:
                raise KovaaksParseError("truncated fixed32")
            value = data[pos : pos + 4]
            pos += 4
        else:
            # Groups (3/4) are not used by performance.proto and are invalid in
            # proto3 messages emitted by the game.
            raise KovaaksParseError(f"unsupported wire type {wire_type}")
        yield field_number, wire_type, value


def _fixed32_float(raw: bytes) -> float:
    if len(raw) != 4:
        raise KovaaksParseError("fixed32 payload has wrong length")
    return struct.unpack("<f", raw)[0]


def _decode_text(raw: bytes) -> str:
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return raw.decode("utf-8", errors="replace")


def _read_header_mapping(header_bytes: bytes) -> dict[str, Any]:
    header: dict[str, Any] = {
        "scenario_name": "",
        "scenario_hash": "",
        "challenge_start_utc_ms": None,
        "schema_version": None,
        "time_limit": None,
        "player_profile": "",
        "added_bots": [],
        "map_name": "",
        "unknown_fields": [],
    }
    for field_number, wire_type, value in _iter_fields(header_bytes):
        if field_number == 1 and wire_type == 2:
            header["scenario_name"] = _decode_text(value)
        elif field_number == 2 and wire_type == 2:
            header["scenario_hash"] = _decode_text(value)
        elif field_number == 3 and wire_type == 0:
            header["challenge_start_utc_ms"] = int(value)
        elif field_number == 4 and wire_type == 0:
            header["schema_version"] = int(value)
        elif field_number == 5 and wire_type == 2:
            for cf, cw, cv in _iter_fields(value):
                if cf == 1 and cw == 5:
                    header["time_limit"] = _fixed32_float(cv)
                elif cf == 2 and cw == 2:
                    header["player_profile"] = _decode_text(cv)
                elif cf == 3 and cw == 2:
                    header["added_bots"].append(_decode_text(cv))
                elif cf == 8 and cw == 2:
                    header["map_name"] = _decode_text(cv)
        else:
            header["unknown_fields"].append(field_number)
    return header


def _event_payload_value(payload: bytes, shape: str) -> float | int | None:
    """Read the single scalar field of an event payload submessage."""
    value: float | int | None = None
    for field_number, wire_type, raw in _iter_fields(payload):
        if field_number != 1:
            continue
        if shape == "count":
            if wire_type != 0:
                raise KovaaksParseError("event count is not a varint")
            count = int(raw)
            # int32 negative values are sign-extended to ten bytes by protobuf.
            if count >= 1 << 63:
                count -= 1 << 64
            value = count
        else:
            if wire_type != 5:
                raise KovaaksParseError("event delta/value is not fixed32")
            value = _fixed32_float(raw)
    return value


def parse_perf_bytes(data: bytes) -> dict[str, Any]:
    """Parse a .perf file.  Never mutates input; raises KovaaksParseError on corruption."""
    if not data:
        raise KovaaksParseError("empty performance file")
    header_bytes: bytes | None = None
    event_bytes: list[bytes] = []
    unknown_top_level: list[int] = []
    for field_number, wire_type, value in _iter_fields(data):
        if field_number == 1 and wire_type == 2:
            if header_bytes is not None:
                raise KovaaksParseError("duplicate performance header")
            header_bytes = value
        elif field_number == 2 and wire_type == 2:
            event_bytes.append(value)
        else:
            unknown_top_level.append(field_number)
    if header_bytes is None:
        raise KovaaksParseError("performance header missing")

    header = _read_header_mapping(header_bytes)
    schema_version = header["schema_version"]

    totals: dict[str, float] = {}
    event_type_counts: dict[str, int] = {}
    max_timestamp = 0.0
    parse_errors: list[str] = []

    for raw_event in event_bytes:
        try:
            timestamp_raw: bytes | None = None
            payloads: list[tuple[int, int, bytes]] = []
            for field_number, wire_type, value in _iter_fields(raw_event):
                if field_number == 1 and wire_type == 5:
                    timestamp_raw = value
                elif field_number in _EVENT_FIELDS and wire_type == 2:
                    payloads.append((field_number, wire_type, value))
            if timestamp_raw is not None:
                timestamp = _fixed32_float(timestamp_raw)
                if timestamp == timestamp:  # ignore NaN
                    max_timestamp = max(max_timestamp, timestamp)
            for field_number, _wire_type, payload in payloads:
                aggregate_key, shape = _EVENT_FIELDS[field_number]
                event_type_counts[aggregate_key] = event_type_counts.get(aggregate_key, 0) + 1
                if shape == "value":
                    continue
                value = _event_payload_value(payload, shape)
                if value is None:
                    continue
                totals[aggregate_key] = totals.get(aggregate_key, 0.0) + float(value)
        except KovaaksParseError as exc:
            parse_errors.append(str(exc))

    if schema_version is None:
        parse_errors.append("schema_version missing")
    start = header["challenge_start_utc_ms"]
    if start is None or start <= 0:
        parse_errors.append("challenge_start_utc missing")
    time_limit = header["time_limit"]
    duration = float(time_limit) if time_limit and time_limit > 0 else (max_timestamp if max_timestamp > 0 else None)

    def _rounded(key: str) -> float | None:
        if key not in totals:
            return None
        value = totals[key]
        if key == "score":
            return round(value, 4)
        if key in {"damage_done", "damage_possible", "player_damage_taken"}:
            return round(value, 4)
        return value

    return {
        "scenario_name": header["scenario_name"].strip(),
        "scenario_hash": header["scenario_hash"].strip(),
        "challenge_start_utc_ms": int(start) if start is not None else None,
        "schema_version": schema_version,
        "time_limit": duration,
        "max_event_timestamp": max_timestamp,
        "events_count": len(event_bytes),
        "event_type_counts": event_type_counts,
        "totals": {
            key: _rounded(key)
            for key in (
                "score",
                "shots_fired",
                "shots_hit",
                "shots_missed",
                "damage_done",
                "damage_possible",
                "kills",
                "deaths",
                "overshots",
                "pause_count",
                "reloads",
                "player_damage_taken",
            )
            if key in totals
        },
        "player_profile": header["player_profile"],
        "added_bots": header["added_bots"],
        "map_name": header["map_name"],
        "unknown_fields": sorted(set(unknown_top_level + header["unknown_fields"])),
        "parse_errors": parse_errors,
        "complete": len(parse_errors) == 0 and header["scenario_name"] != "" and start is not None,
    }


# ---------------------------------------------------------------------------
# CSV reader
# ---------------------------------------------------------------------------


def _decode_csv_bytes(data: bytes) -> str:
    if data.startswith(b"\xff\xfe") or data.startswith(b"\xfe\xff"):
        return data.decode("utf-16")
    if data.startswith(b"\xef\xbb\xbf"):
        return data.decode("utf-8-sig")
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return data.decode("cp1252", errors="replace")


def _parse_number(raw: str | None) -> float | None:
    if raw is None:
        return None
    text = raw.strip()
    if not text:
        return None
    # Some locales write decimals with a comma.  Accept it only when there is
    # no dot and the shape is unambiguous (e.g. "55,5168").
    if "," in text and "." not in text and re.fullmatch(r"-?\d+,\d+", text):
        text = text.replace(",", ".")
    try:
        value = float(text)
    except ValueError:
        return None
    if value != value or value in (float("inf"), float("-inf")):
        return None
    return value


def _parse_clock(raw: str) -> dt_time | None:
    match = CLOCK_RE.match(raw.strip())
    if not match:
        return None
    hours, minutes, seconds, fraction = match.groups()
    micro = int((fraction or "").ljust(6, "0")[:6])
    try:
        return dt_time(int(hours), int(minutes), int(seconds), micro)
    except ValueError:
        return None


def _filename_end_local(filename: str) -> tuple[datetime | None, str | None]:
    """Extract the local end timestamp from a KovaaK's filename stem.

    Verified on 1,184 paired files: the filename clock equals the challenge
    END (start + duration), while the vendor wiki describes it as the start.
    The exact UTC start always comes from the .perf header; the filename clock
    is only a fallback for CSV-only files.
    """
    stem = filename
    for suffix in (CSV_SUFFIX, PERF_SUFFIX, ".csv", ".perf"):
        if stem.endswith(suffix):
            stem = stem[: -len(suffix)]
            break
    match = FILENAME_TIMESTAMP_RE.search(stem)
    if not match:
        return None, None
    year, month, day, hour, minute, second = (int(part) for part in match.groups())
    try:
        return datetime(year, month, day, hour, minute, second), stem[: match.start()]
    except ValueError:
        return None, None


def _timezone(timezone_name: str) -> ZoneInfo:
    try:
        return ZoneInfo(timezone_name)
    except (ZoneInfoNotFoundError, ValueError) as exc:
        raise KovaaksParseError(f"unknown IANA timezone: {timezone_name}") from exc


def infer_utc_from_local_clock(
    start_clock: dt_time,
    filename_end_local: datetime,
    timezone_name: str,
) -> tuple[int | None, float | None, str | None]:
    """Combine the CSV local clock with the filename date.

    Returns (start_utc_ms, duration_seconds, warning).  The training day uses
    the challenge START clock, never the end clock: a challenge crossing
    midnight belongs to the day it started.  If the start clock is later than
    the end clock the challenge began the previous local day.
    """
    end_dt = filename_end_local
    same_day_start = datetime.combine(end_dt.date(), start_clock)
    if same_day_start > end_dt + timedelta(seconds=1):
        start_local = same_day_start - timedelta(days=1)
    else:
        start_local = same_day_start
    tz = _timezone(timezone_name)
    try:
        start_aware = start_local.replace(tzinfo=tz)
        end_aware = end_dt.replace(tzinfo=tz)
    except ValueError:
        return None, None, "ambiguous_local_time"
    if start_aware.utcoffset() != start_aware.replace(fold=1).utcoffset():
        # A repeated or skipped wall clock cannot determine a UTC instant.
        return None, None, "ambiguous_local_time"
    duration = (end_aware.astimezone(UTC) - start_aware.astimezone(UTC)).total_seconds()
    if duration < 0:
        duration += 86400
    warning = None
    if duration > 3600:
        # A legacy 2026-05-26 file had an unrelated filename clock.  Keep the
        # start instant but refuse to call that nine-hour gap a duration.
        warning = "filename_end_mismatch"
        duration = None
    return int(start_aware.astimezone(UTC).timestamp() * 1000), duration, warning


def parse_csv_bytes(
    data: bytes,
    *,
    file_name: str | None = None,
    timezone_name: str = DEFAULT_TIMEZONE,
) -> dict[str, Any]:
    """Parse a ``Stats.csv`` file (UTF-8 or UTF-16LE with BOM).

    The returned dict always carries ``complete`` and ``errors``/``warnings``;
    callers must not treat an incomplete footer as a completed attempt.
    """
    errors: list[str] = []
    warnings: list[str] = []
    if not data:
        return {
            "complete": False,
            "errors": ["empty_file"],
            "warnings": [],
            "summary": {},
            "weapon_rows": [],
            "kill_rows": 0,
        }
    text = _decode_csv_bytes(data)
    if "\ufffd" in text and data[:2] not in (b"\xff\xfe", b"\xfe\xff"):
        warnings.append("replacement_characters")
    lines = text.splitlines()
    header_index = None
    for index, line in enumerate(lines):
        if line.strip().startswith("Kill #,Timestamp,"):
            header_index = index
            break
    if header_index is None:
        return {
            "complete": False,
            "errors": ["missing_kill_header"],
            "warnings": warnings,
            "summary": {},
            "weapon_rows": [],
            "kill_rows": 0,
        }
    header_cells = [cell.strip() for cell in lines[header_index].split(",")]
    expected_cells = [cell.strip() for cell in CSV_HEADER.split(",")]
    if header_cells[: len(expected_cells)] != expected_cells:
        warnings.append("unexpected_csv_header")

    kill_rows = 0
    malformed_kill_rows = 0
    index = header_index + 1
    # Kill rows: until the first blank line.  A file still being written can
    # end here with no footer; that is detected below as an incomplete file.
    while index < len(lines):
        line = lines[index]
        if not line.strip():
            break
        cells = line.split(",")
        kill_rows += 1
        if len(cells) < 9 or not cells[0].strip().isdigit():
            malformed_kill_rows += 1
        index += 1

    # Skip blank lines, then optional weapon table(s), then footer key/value.
    summary: dict[str, str] = {}
    weapon_rows: list[dict[str, float | str | None]] = []
    while index < len(lines):
        stripped = lines[index].strip()
        if not stripped:
            index += 1
            continue
        if stripped.startswith("Weapon,Shots,Hits"):
            index += 1
            while index < len(lines):
                row_line = lines[index]
                if not row_line.strip() or row_line.startswith("Kills:,"):
                    break
                if SUMMARY_LINE_RE.match(row_line) and not row_line.split(",")[0].startswith("Weapon"):
                    break
                cells = [cell.strip() for cell in row_line.split(",")]
                if len(cells) >= 5 and cells[0]:
                    weapon_rows.append(
                        {
                            "weapon": cells[0],
                            "shots": _parse_number(cells[1]),
                            "hits": _parse_number(cells[2]),
                            "damage_done": _parse_number(cells[3]),
                            "damage_possible": _parse_number(cells[4]),
                        }
                    )
                index += 1
            continue
        match = SUMMARY_LINE_RE.match(lines[index])
        if match:
            key = match.group(1).strip()
            value = match.group(2).strip()
            # Keep the first occurrence; the footer keys are unique.
            summary.setdefault(key, value)
        index += 1

    if malformed_kill_rows:
        warnings.append(f"malformed_kill_rows:{malformed_kill_rows}")

    required_keys = ("Score", "Kills", "Hit Count", "Challenge Start", "Scenario", "Hash")
    missing = [key for key in required_keys if key not in summary]
    if missing:
        errors.append("incomplete_footer:" + ",".join(missing))
        return {
            "complete": False,
            "errors": errors,
            "warnings": warnings,
            "summary": summary,
            "weapon_rows": weapon_rows,
            "kill_rows": kill_rows,
        }

    score = _parse_number(summary.get("Score"))
    if score is None:
        errors.append("invalid_score")
    challenge_start_clock = _parse_clock(summary.get("Challenge Start", ""))
    if challenge_start_clock is None:
        errors.append("invalid_challenge_start")

    scenario_name = summary.get("Scenario", "").strip()
    scenario_hash = summary.get("Hash", "").strip()
    derived_name = ""
    filename_end_local = None
    if file_name:
        filename_end_local, derived_name = _filename_end_local(file_name)
        if not scenario_name and derived_name:
            # Legacy 2026-05 file (Game Version 3.9.2) has empty Scenario/Hash.
            scenario_name = re.split(r" - Challenge", derived_name)[0].strip()
            warnings.append("scenario_name_from_filename")
    if not scenario_name:
        errors.append("scenario_missing")

    start_utc_ms: int | None = None
    duration_seconds: float | None = None
    if challenge_start_clock is not None and filename_end_local is not None:
        try:
            start_utc_ms, duration_seconds, warning = infer_utc_from_local_clock(
                challenge_start_clock, filename_end_local, timezone_name
            )
            if warning:
                warnings.append(warning)
        except KovaaksParseError as exc:
            errors.append(str(exc))
    elif file_name:
        warnings.append("filename_timestamp_missing")

    shots_from_weapons = sum(row["shots"] for row in weapon_rows if isinstance(row.get("shots"), (int, float)))
    shots_hit_from_weapons = sum(row["hits"] for row in weapon_rows if isinstance(row.get("hits"), (int, float)))
    damage_possible_from_weapons = sum(
        row["damage_possible"] for row in weapon_rows if isinstance(row.get("damage_possible"), (int, float))
    )
    hit_count = _parse_number(summary.get("Hit Count"))
    miss_count = _parse_number(summary.get("Miss Count"))
    shots_fired = (
        shots_from_weapons
        if weapon_rows
        else ((hit_count or 0) + (miss_count or 0) if (hit_count is not None or miss_count is not None) else None)
    )
    shots_hit = hit_count if hit_count is not None else (shots_hit_from_weapons if weapon_rows else None)
    accuracy = None
    if shots_hit is not None and shots_fired is not None and shots_fired > 0:
        accuracy = max(0.0, min(1.0, shots_hit / shots_fired))
    elif shots_hit is not None and hit_count is not None and miss_count is not None and (hit_count + miss_count) > 0:
        accuracy = hit_count / (hit_count + miss_count)

    complete = len(errors) == 0 and start_utc_ms is not None
    return {
        "complete": complete,
        "errors": errors,
        "warnings": warnings,
        "kill_rows": kill_rows,
        "summary": summary,
        "weapon_rows": weapon_rows,
        "scenario_name": scenario_name,
        "scenario_hash": scenario_hash,
        "challenge_start_utc_ms": start_utc_ms,
        "duration_seconds": duration_seconds,
        "score": score,
        "kills": _parse_number(summary.get("Kills")),
        "deaths": _parse_number(summary.get("Deaths")),
        "shots_fired": shots_fired,
        "shots_hit": shots_hit,
        "shots_missed": miss_count,
        "accuracy": accuracy,
        "damage_done": _parse_number(summary.get("Damage Done")),
        "damage_possible": damage_possible_from_weapons if weapon_rows else None,
        "avg_ttk": _parse_number(summary.get("Avg TTK")),
        "overshots": _parse_number(summary.get("Total Overshots")),
        "pauses": _parse_number(summary.get("Pause Count")),
        "pause_duration": _parse_number(summary.get("Pause Duration")),
        "game_version": summary.get("Game Version", "").strip(),
    }


# ---------------------------------------------------------------------------
# Roots discovery and directory scan
# ---------------------------------------------------------------------------


@dataclass
class KovaaksRoot:
    game_dir: Path
    stats_dir: Path
    perf_dir: Path
    source: str

    def to_public_dict(self) -> dict[str, str]:
        return {"source": self.source}


def steam_profile_count() -> int:
    """Count candidate SaveGames folders without reading Steam IDs or contents."""
    local_app = os.getenv("LOCALAPPDATA", "").strip()
    if not local_app:
        return 0
    folder = Path(local_app) / "FPSAimTrainer" / "Saved" / "SaveGames"
    try:
        return sum(1 for entry in folder.iterdir() if entry.name.isdigit())
    except FileNotFoundError:
        return 0


def mixed_profile_results(result: dict[str, Any]) -> bool:
    return len({row["player_profile"] for row in result["attempts"] if row.get("player_profile")}) > 1


def _normalize_candidate_root(candidate: Path) -> KovaaksRoot | None:
    """Accept a library root, common folder, FPSAimTrainer folder or game folder."""
    candidate = candidate.expanduser()
    variants = [
        candidate / "steamapps" / "common" / "FPSAimTrainer" / "FPSAimTrainer",
        candidate / "common" / "FPSAimTrainer" / "FPSAimTrainer",
        candidate / "FPSAimTrainer" / "FPSAimTrainer",
        candidate / "FPSAimTrainer",
        candidate,
    ]
    for variant in variants:
        stats_dir = variant / "stats"
        perf_dir = variant / "performances"
        if stats_dir.is_dir() or perf_dir.is_dir():
            return KovaaksRoot(variant, stats_dir, perf_dir, "auto")
    return None


def _steam_library_paths() -> list[Path]:
    """Read Steam's own library index from standard locations (read-only)."""
    candidates: list[Path] = []
    env_steam = os.getenv("STEAM_PATH", "").strip()
    if env_steam:
        candidates.append(Path(env_steam))
    if not env_steam and os.name == "nt":
        try:
            import winreg  # type: ignore[import-not-found]

            for hive, key_path in (
                (winreg.HKEY_CURRENT_USER, r"Software\Valve\Steam"),
                (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\WOW6432Node\Valve\Steam"),
                (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Valve\Steam"),
            ):
                try:
                    with winreg.OpenKey(hive, key_path) as key:
                        for value_name in ("SteamPath", "InstallPath"):
                            try:
                                value, _kind = winreg.QueryValueEx(key, value_name)
                            except OSError:
                                continue
                            if value:
                                candidates.append(Path(value))
                except OSError:
                    continue
        except ImportError:
            pass
    # Common defaults; checking existence only, never traversing whole drives.
    if not env_steam:
        for base in (Path("C:/Program Files (x86)/Steam"), Path("C:/Program Files/Steam")):
            candidates.append(base)
        for drive in "CDEFGHIJKLMNOPQRSTUVWXYZ":
            candidates.append(Path(f"{drive}:/Steam"))
            candidates.append(Path(f"{drive}:/SteamLibrary"))
    libraries: list[Path] = []
    seen: set[str] = set()
    for steam_dir in candidates:
        try:
            steam_dir = steam_dir.resolve()
        except OSError:
            continue
        key = str(steam_dir).casefold()
        if key in seen or not steam_dir.is_dir():
            continue
        seen.add(key)
        libraries.append(steam_dir)
        vdf = steam_dir / "steamapps" / "libraryfolders.vdf"
        if vdf.is_file():
            try:
                text = vdf.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            for match in re.finditer(r'"path"\s+"([^"]+)"', text):
                path = Path(match.group(1).replace("\\\\", "\\"))
                lib_key = str(path).casefold()
                if lib_key not in seen:
                    seen.add(lib_key)
                    libraries.append(path)
    return libraries


def discover_kovaaks_roots(explicit_roots: Iterable[str | Path] | None = None) -> list[KovaaksRoot]:
    """Locate KovaaK's install folders without scanning entire drives.

    Priority: explicit roots, then ``AIMTRACKER_KOVAAKS_ROOTS`` (os.pathsep
    separated), then Steam's library index and common install folders.
    """
    roots: list[KovaaksRoot] = []
    seen: set[str] = set()

    def _add(candidate: Path | str, source: str) -> None:
        discovered = _normalize_candidate_root(Path(candidate))
        if discovered is None:
            return
        resolved_key = str(discovered.game_dir.resolve()).casefold()
        if resolved_key in seen:
            return
        seen.add(resolved_key)
        discovered.source = source
        roots.append(discovered)

    explicit_list = list(explicit_roots or [])
    env_value = os.getenv("AIMTRACKER_KOVAAKS_ROOTS", "").strip()
    if env_value and not explicit_list:
        explicit_list.extend(part for part in env_value.split(os.pathsep) if part.strip())
    for item in explicit_list:
        _add(item, "explicit")
    # An explicit configuration wins even when it resolves to nothing: falling
    # back silently to another Steam library would scan folders the user did
    # not authorise for this call.
    if not explicit_list and not roots:
        for library in _steam_library_paths():
            _add(library, "steam-library")
    return roots


def _file_signature(path: Path) -> tuple[int, int] | None:
    try:
        stat = path.stat()
    except OSError:
        return None
    return stat.st_size, stat.st_mtime_ns


def _safe_reason(exc: Exception) -> str:
    if isinstance(exc, OSError):
        return "unreadable"
    text = str(exc).strip() or exc.__class__.__name__
    return text[:200]


def _read_file_guarded(path: Path, guard_ms: int, now_ms: int) -> tuple[bytes | None, str | None]:
    """Read once; refuse clearly-empty or still-changing files."""
    signature_before = _file_signature(path)
    if signature_before is None:
        return None, "unreadable"
    size, mtime_ns = signature_before
    if size == 0:
        return None, "empty_file"
    if guard_ms > 0 and now_ms - (mtime_ns // 1_000_000) < guard_ms:
        return None, "still_writing"
    try:
        data = path.read_bytes()
    except OSError as exc:
        return None, _safe_reason(exc)
    if len(data) != size:
        return None, "still_writing"
    if _file_signature(path) != signature_before:
        return None, "still_writing"
    return data, None


def _pair_files(
    csv_entries: list[tuple[str, dict[str, Any]]],
    perf_entries: list[tuple[str, dict[str, Any]]],
) -> tuple[
    list[tuple[str, dict[str, Any], str, dict[str, Any]]],
    list[tuple[str, dict[str, Any]]],
    list[tuple[str, dict[str, Any]]],
]:
    """One-to-one pairing: exact filename stem first, then hash+start proximity."""
    pairs: list[tuple[str, dict[str, Any], str, dict[str, Any]]] = []
    perf_by_stem = {stem: (stem, perf) for stem, perf in perf_entries}
    used_perf: set[str] = set()
    used_csv: set[str] = set()
    for csv_stem, csv_data in csv_entries:
        if csv_stem in perf_by_stem and csv_stem not in used_perf:
            used_perf.add(csv_stem)
            used_csv.add(csv_stem)
            pairs.append((csv_stem, csv_data, csv_stem, perf_by_stem[csv_stem][1]))

    def _end_stamp(stem: str) -> datetime | None:
        """Local filename end clock; legacy CSV stems omit ' - Challenge'."""
        candidate = stem
        if " - Challenge - " not in candidate:
            match = re.match(r"^(.*) - (\d{4}\.\d{2}\.\d{2}-\d{2}\.\d{2}\.\d{2})$", candidate)
            if match:
                candidate = f"{match.group(1)} - Challenge - {match.group(2)}"
        parsed_end, _name = _filename_end_local(candidate + CSV_SUFFIX)
        return parsed_end

    for csv_stem, csv_data in csv_entries:
        if csv_stem in used_csv:
            continue
        csv_start = csv_data.get("challenge_start_utc_ms")
        csv_name = normalize_scenario_name(csv_data.get("scenario_name", ""))
        csv_hash = str(csv_data.get("scenario_hash") or "")
        csv_end = _end_stamp(csv_stem)
        best: tuple[int, str, dict[str, Any]] | None = None
        best_end: tuple[float, str, dict[str, Any]] | None = None
        for perf_stem, perf_data in perf_entries:
            if perf_stem in used_perf:
                continue
            perf_name = normalize_scenario_name(perf_data.get("scenario_name", ""))
            perf_hash = str(perf_data.get("scenario_hash") or "")
            if csv_hash and perf_hash and csv_hash != perf_hash:
                continue
            if csv_name and perf_name and csv_name != perf_name:
                continue
            perf_start = perf_data.get("challenge_start_utc_ms")
            if csv_start is not None and perf_start is not None:
                delta = abs(int(perf_start) - int(csv_start))
                if delta <= PAIR_START_TOLERANCE_MS and (best is None or delta < best[0]):
                    best = (delta, perf_stem, perf_data)
            # Legacy format: CSV has no Scenario/Hash and its Challenge Start
            # clock disagrees with the .perf header, but the filename end stamp
            # and the scenario name (derived from the CSV filename) match.
            if csv_end is not None:
                perf_end = _end_stamp(perf_stem)
                if perf_end is not None:
                    end_delta = abs((perf_end - csv_end).total_seconds())
                    if end_delta <= 2 and (best_end is None or end_delta < best_end[0]):
                        best_end = (end_delta, perf_stem, perf_data)
        if best is not None:
            used_csv.add(csv_stem)
            used_perf.add(best[1])
            pairs.append((csv_stem, csv_data, best[1], best[2]))
        elif best_end is not None:
            used_csv.add(csv_stem)
            used_perf.add(best_end[1])
            pairs.append((csv_stem, csv_data, best_end[1], best_end[2]))
    csv_only = [(stem, data) for stem, data in csv_entries if stem not in used_csv]
    perf_only = [(stem, data) for stem, data in perf_entries if stem not in used_perf]
    return pairs, csv_only, perf_only


def _public_attempt(
    *,
    scenario_name: str,
    scenario_hash: str,
    scenario_key: str,
    challenge_start_utc_ms: int | None,
    duration_seconds: float | None,
    score: float | None,
    accuracy: float | None,
    kills: float | None,
    deaths: float | None,
    shots_fired: float | None,
    shots_hit: float | None,
    shots_missed: float | None,
    damage_done: float | None,
    damage_possible: float | None,
    avg_ttk: float | None,
    overshots: float | None,
    pauses: float | None,
    game_version: str,
    source: str,
    confidence: str,
    warnings: list[str],
    errors: list[str],
    source_files: list[str],
    perf_score: float | None = None,
    schema_version: int | None = None,
    player_profile: str = "",
    map_name: str = "",
    time_limit: float | None = None,
) -> dict[str, Any]:
    incomplete = score is None or challenge_start_utc_ms is None
    eligible = not incomplete and confidence != "unverified"
    end_ms = None
    if challenge_start_utc_ms is not None and duration_seconds is not None:
        end_ms = int(challenge_start_utc_ms + round(duration_seconds * 1000))
    source_key = (
        f"kovaaks:{scenario_hash or scenario_key}:{challenge_start_utc_ms}:"
        f"{round(score, 4) if score is not None else 'na'}:"
        f"{int(round(shots_fired)) if shots_fired is not None else 'na'}"
    )
    return {
        "source_key": source_key,
        "scenario_name": scenario_name,
        "scenario_hash": scenario_hash,
        "scenario_key": scenario_key,
        "challenge_start_utc_ms": challenge_start_utc_ms,
        "challenge_end_utc_ms": end_ms,
        "duration_seconds": round(duration_seconds, 3) if duration_seconds is not None else None,
        "score": round(score, 4) if score is not None else None,
        "accuracy": round(accuracy, 6) if accuracy is not None else None,
        "kills": kills,
        "deaths": deaths,
        "shots_fired": shots_fired,
        "shots_hit": shots_hit,
        "shots_missed": shots_missed,
        "damage_done": damage_done,
        "damage_possible": damage_possible,
        "avg_ttk": avg_ttk,
        "overshots": overshots,
        "pauses": pauses,
        "game_version": game_version,
        "source": source,
        "confidence": confidence,
        "incomplete": incomplete,
        "eligible": eligible,
        "warnings": sorted(set(warnings)),
        "errors": errors,
        "source_files": source_files,
        "perf_score": perf_score,
        "schema_version": schema_version,
        "player_profile": player_profile,
        "map_name": map_name,
        "time_limit": time_limit,
    }


def _build_attempts_from_pairs(
    pairs: list[tuple[str, dict[str, Any], str, dict[str, Any]]],
) -> list[dict[str, Any]]:
    attempts: list[dict[str, Any]] = []
    for csv_stem, csv_data, perf_stem, perf_data in pairs:
        warnings = list(csv_data.get("warnings", [])) + list(perf_data.get("parse_errors", []))
        errors = list(csv_data.get("errors", []))
        csv_name = csv_data.get("scenario_name", "")
        perf_name = perf_data.get("scenario_name", "")
        csv_hash = str(csv_data.get("scenario_hash") or "")
        perf_hash = str(perf_data.get("scenario_hash") or "")
        if csv_name and perf_name and normalize_scenario_name(csv_name) != normalize_scenario_name(perf_name):
            warnings.append("scenario_name_mismatch")
        if csv_hash and perf_hash and csv_hash != perf_hash:
            warnings.append("scenario_hash_mismatch")
        start_perf = perf_data.get("challenge_start_utc_ms")
        start_csv = csv_data.get("challenge_start_utc_ms")
        confidence = "confirmed"
        if start_perf is None or start_csv is None:
            confidence = "probable"
            warnings.append("start_time_incomplete")
        elif abs(int(start_perf) - int(start_csv)) > PAIR_START_TOLERANCE_MS:
            confidence = "probable"
            warnings.append("start_time_mismatch")
        csv_score = csv_data.get("score")
        perf_score = perf_data.get("totals", {}).get("score")
        if csv_score is not None and perf_score is not None:
            tolerance = max(SCORE_TOLERANCE_ABS, abs(csv_score) * SCORE_TOLERANCE_REL)
            if abs(csv_score - perf_score) > tolerance:
                confidence = "probable"
                warnings.append("score_mismatch")
        elif csv_score is None:
            confidence = "unverified"
        if not csv_data.get("complete"):
            errors.extend(csv_data.get("errors", ["csv_incomplete"]))
            confidence = "unverified"
        if errors:
            confidence = "unverified"

        scenario_name = csv_name or perf_name
        scenario_hash = csv_hash or perf_hash
        scenario_key = scenario_key_for(scenario_name, scenario_hash or None)
        start_ms = int(start_perf) if start_perf is not None else start_csv
        duration = csv_data.get("duration_seconds")
        if duration is None:
            duration = perf_data.get("time_limit")
        if duration is None and start_ms is not None and perf_data.get("max_event_timestamp"):
            duration = float(perf_data["max_event_timestamp"])

        # CSV footer is authoritative for the final score and summary stats.
        shots_fired = csv_data.get("shots_fired")
        if shots_fired is None:
            shots_fired = perf_data.get("totals", {}).get("shots_fired")
        shots_hit = csv_data.get("shots_hit")
        if shots_hit is None:
            shots_hit = perf_data.get("totals", {}).get("shots_hit")
        accuracy = csv_data.get("accuracy")
        if accuracy is None and shots_fired and shots_hit is not None and shots_fired > 0:
            accuracy = max(0.0, min(1.0, shots_hit / shots_fired))
        kills = csv_data.get("kills")
        if kills is None:
            kills = perf_data.get("totals", {}).get("kills")
        deaths = csv_data.get("deaths")
        if deaths is None:
            deaths = perf_data.get("totals", {}).get("deaths")
        damage_done = csv_data.get("damage_done")
        if damage_done is None:
            damage_done = perf_data.get("totals", {}).get("damage_done")
        damage_possible = csv_data.get("damage_possible")
        if damage_possible is None:
            damage_possible = perf_data.get("totals", {}).get("damage_possible")

        attempts.append(
            _public_attempt(
                scenario_name=scenario_name,
                scenario_hash=scenario_hash,
                scenario_key=scenario_key,
                challenge_start_utc_ms=start_ms,
                duration_seconds=duration,
                score=csv_score,
                accuracy=accuracy,
                kills=kills,
                deaths=deaths,
                shots_fired=shots_fired,
                shots_hit=shots_hit,
                shots_missed=csv_data.get("shots_missed"),
                damage_done=damage_done,
                damage_possible=damage_possible,
                avg_ttk=csv_data.get("avg_ttk"),
                overshots=csv_data.get("overshots"),
                pauses=csv_data.get("pauses"),
                game_version=str(csv_data.get("game_version") or ""),
                source="csv+perf",
                confidence=confidence,
                warnings=warnings,
                errors=errors,
                source_files=[csv_stem + CSV_SUFFIX, perf_stem + PERF_SUFFIX],
                perf_score=perf_score,
                schema_version=perf_data.get("schema_version"),
                player_profile=str(perf_data.get("player_profile") or ""),
                map_name=str(perf_data.get("map_name") or ""),
                time_limit=perf_data.get("time_limit"),
            )
        )
    return attempts


def scan_kovaaks_root(
    root: KovaaksRoot,
    *,
    timezone_name: str = DEFAULT_TIMEZONE,
    guard_ms: int = 0,
    now_ms: int | None = None,
) -> dict[str, Any]:
    """Read every CSV/PERF file of one root, pair them and return attempts.

    Read-only: only ``stat`` and ``read_bytes`` are used on the game folder.
    Rejected files are reported with a stable reason code so the client can
    retry incomplete/still-writing files on the next sync without creating an
    official result from them.
    """
    now = int(now_ms if now_ms is not None else time.time() * 1000)
    rejected: list[dict[str, str]] = []
    warnings: list[str] = []
    csv_entries: list[tuple[str, dict[str, Any]]] = []
    perf_entries: list[tuple[str, dict[str, Any]]] = []
    csv_files = 0
    perf_files = 0

    def _list(directory: Path, suffix: str) -> list[Path]:
        try:
            return sorted(p for p in directory.iterdir() if p.is_file() and p.name.endswith(suffix))
        except OSError as exc:
            warnings.append(f"directory_unreadable:{_safe_reason(exc)}")
            return []

    for path in _list(root.stats_dir, CSV_SUFFIX):
        csv_files += 1
        data, reason = _read_file_guarded(path, guard_ms, now)
        if data is None:
            rejected.append({"file": path.name, "kind": "csv", "reason": reason or "unreadable"})
            continue
        try:
            parsed = parse_csv_bytes(data, file_name=path.name, timezone_name=timezone_name)
        except KovaaksParseError as exc:
            rejected.append({"file": path.name, "kind": "csv", "reason": _safe_reason(exc)})
            continue
        except Exception as exc:  # defensive: one damaged file never stops a scan
            rejected.append({"file": path.name, "kind": "csv", "reason": "parser_error:" + _safe_reason(exc)})
            continue
        if not parsed.get("complete"):
            rejected.append(
                {
                    "file": path.name,
                    "kind": "csv",
                    "reason": "incomplete:" + ";".join(parsed.get("errors", []))[:180],
                }
            )
            continue
        csv_entries.append((path.name[: -len(CSV_SUFFIX)], parsed))

    for path in _list(root.perf_dir, PERF_SUFFIX):
        perf_files += 1
        data, reason = _read_file_guarded(path, guard_ms, now)
        if data is None:
            rejected.append({"file": path.name, "kind": "perf", "reason": reason or "unreadable"})
            continue
        try:
            parsed = parse_perf_bytes(data)
        except KovaaksParseError as exc:
            rejected.append({"file": path.name, "kind": "perf", "reason": _safe_reason(exc)})
            continue
        except Exception as exc:
            rejected.append({"file": path.name, "kind": "perf", "reason": "parser_error:" + _safe_reason(exc)})
            continue
        # A PERF with readable header but damaged events still produces a
        # probable attempt when the score could be aggregated; parse_errors are
        # surfaced as warnings and downgrade confidence in pairing.
        perf_entries.append((path.name[: -len(PERF_SUFFIX)], parsed))

    pairs, csv_only, perf_only = _pair_files(csv_entries, perf_entries)
    attempts: list[dict[str, Any]] = []
    attempts.extend(_build_attempts_from_pairs(pairs))

    for csv_stem, csv_data in csv_only:
        warnings_list = list(csv_data.get("warnings", []))
        scenario_name = csv_data.get("scenario_name", "")
        scenario_hash = str(csv_data.get("scenario_hash") or "")
        attempts.append(
            _public_attempt(
                scenario_name=scenario_name,
                scenario_hash=scenario_hash,
                scenario_key=scenario_key_for(scenario_name, scenario_hash or None),
                challenge_start_utc_ms=csv_data.get("challenge_start_utc_ms"),
                duration_seconds=csv_data.get("duration_seconds"),
                score=csv_data.get("score"),
                accuracy=csv_data.get("accuracy"),
                kills=csv_data.get("kills"),
                deaths=csv_data.get("deaths"),
                shots_fired=csv_data.get("shots_fired"),
                shots_hit=csv_data.get("shots_hit"),
                shots_missed=csv_data.get("shots_missed"),
                damage_done=csv_data.get("damage_done"),
                damage_possible=csv_data.get("damage_possible"),
                avg_ttk=csv_data.get("avg_ttk"),
                overshots=csv_data.get("overshots"),
                pauses=csv_data.get("pauses"),
                game_version=str(csv_data.get("game_version") or ""),
                source="csv",
                confidence="probable",
                warnings=warnings_list + ["perf_missing"],
                errors=[],
                source_files=[csv_stem + CSV_SUFFIX],
            )
        )

    for perf_stem, perf_data in perf_only:
        warnings_list = list(perf_data.get("parse_errors", []))
        totals = perf_data.get("totals", {})
        score = totals.get("score")
        shots_fired = totals.get("shots_fired")
        shots_hit = totals.get("shots_hit")
        accuracy = shots_hit / shots_fired if shots_fired and shots_hit is not None and shots_fired > 0 else None
        has_events = int(perf_data.get("events_count") or 0) > 0
        perf_complete = bool(perf_data.get("complete")) and has_events
        confidence = "probable" if perf_complete and score is not None else "unverified"
        if not perf_complete:
            warnings_list.append("perf_incomplete")
        attempts.append(
            _public_attempt(
                scenario_name=str(perf_data.get("scenario_name") or ""),
                scenario_hash=str(perf_data.get("scenario_hash") or ""),
                scenario_key=scenario_key_for(
                    str(perf_data.get("scenario_name") or ""), str(perf_data.get("scenario_hash") or "") or None
                ),
                challenge_start_utc_ms=perf_data.get("challenge_start_utc_ms"),
                duration_seconds=perf_data.get("time_limit"),
                score=score if perf_complete else None,
                accuracy=accuracy,
                kills=totals.get("kills"),
                deaths=totals.get("deaths"),
                shots_fired=shots_fired,
                shots_hit=shots_hit,
                shots_missed=totals.get("shots_missed"),
                damage_done=totals.get("damage_done"),
                damage_possible=totals.get("damage_possible"),
                avg_ttk=None,
                overshots=totals.get("overshots"),
                pauses=totals.get("pause_count"),
                game_version="",
                source="perf",
                confidence=confidence,
                warnings=warnings_list + ["csv_missing"],
                errors=[],
                source_files=[perf_stem + PERF_SUFFIX],
                perf_score=score,
                schema_version=perf_data.get("schema_version"),
                player_profile=str(perf_data.get("player_profile") or ""),
                map_name=str(perf_data.get("map_name") or ""),
                time_limit=perf_data.get("time_limit"),
            )
        )

    # Deterministic order plus duplicate removal by source_key (renamed copies).
    deduped: dict[str, dict[str, Any]] = {}
    duplicates = 0
    for attempt in sorted(attempts, key=lambda a: (a["challenge_start_utc_ms"] or 0, a["source_key"])):
        key = attempt["source_key"]
        if key in deduped:
            duplicates += 1
            continue
        deduped[key] = attempt
    ordered = sorted(deduped.values(), key=lambda a: (a["challenge_start_utc_ms"] or 0, a["source_key"]))
    starts = [a["challenge_start_utc_ms"] for a in ordered if a["challenge_start_utc_ms"] is not None]
    ends = [a["challenge_end_utc_ms"] for a in ordered if a["challenge_end_utc_ms"] is not None] or [
        a["challenge_start_utc_ms"] for a in ordered if a["challenge_start_utc_ms"] is not None
    ]
    return {
        "root": root.to_public_dict(),
        "timezone": timezone_name,
        "scanned_at_ms": now,
        "csv_files": csv_files,
        "perf_files": perf_files,
        "paired": len(pairs),
        "csv_only": len(csv_only),
        "perf_only": len(perf_only),
        "duplicates_ignored": duplicates,
        "attempts": ordered,
        "rejected": rejected,
        "warnings": warnings,
        "coverage_start_utc_ms": min(starts) if starts else None,
        "coverage_end_utc_ms": max(ends) if ends else None,
        "full_scan": not warnings and not rejected,
    }


def scan_local_installation(
    *,
    explicit_roots: Iterable[str | Path] | None = None,
    timezone_name: str = DEFAULT_TIMEZONE,
    guard_ms: int = 0,
    now_ms: int | None = None,
) -> dict[str, Any]:
    """Discover and scan every authorised KovaaK's installation on this PC."""
    roots = discover_kovaaks_roots(explicit_roots)
    results = [scan_kovaaks_root(root, timezone_name=timezone_name, guard_ms=guard_ms, now_ms=now_ms) for root in roots]
    attempts: list[dict[str, Any]] = []
    rejected: list[dict[str, str]] = []
    warnings: list[str] = []
    for result in results:
        attempts.extend(result["attempts"])
        rejected.extend(result["rejected"])
        warnings.extend(result["warnings"])
    deduped: dict[str, dict[str, Any]] = {}
    duplicates = 0
    for attempt in sorted(attempts, key=lambda a: (a["challenge_start_utc_ms"] or 0, a["source_key"])):
        key = attempt["source_key"]
        if key in deduped:
            duplicates += 1
            continue
        deduped[key] = attempt
    ordered = sorted(deduped.values(), key=lambda a: (a["challenge_start_utc_ms"] or 0, a["source_key"]))
    starts = [a["challenge_start_utc_ms"] for a in ordered if a["challenge_start_utc_ms"] is not None]
    ends = [a["challenge_end_utc_ms"] for a in ordered if a["challenge_end_utc_ms"] is not None] or [
        a["challenge_start_utc_ms"] for a in ordered if a["challenge_start_utc_ms"] is not None
    ]
    return {
        "roots": [root.to_public_dict() for root in roots],
        "timezone": timezone_name,
        "scanned_at_ms": int(now_ms if now_ms is not None else time.time() * 1000),
        "attempts": ordered,
        "rejected": rejected,
        "warnings": warnings,
        "duplicates_ignored": duplicates + sum(int(r.get("duplicates_ignored", 0)) for r in results),
        "coverage_start_utc_ms": min(starts) if starts else None,
        "coverage_end_utc_ms": max(ends) if ends else None,
        "full_scan": bool(results) and all(item["full_scan"] for item in results),
        "roots_found": len(results),
        "files_scanned": sum(int(r["csv_files"]) + int(r["perf_files"]) for r in results),
        "paired": sum(int(r["paired"]) for r in results),
    }
