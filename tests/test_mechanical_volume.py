"""Volume check: the sync receiver stores 100,000 synthetic attempts (SQLite)."""

from __future__ import annotations

import time

from aimtracker.mechanical_store import (
    create_pairing_code,
    list_received_attempts,
    pair_device,
    store_stats,
    store_upload,
)


def test_receiver_stores_100k_attempts_with_idempotent_batches(tmp_path) -> None:
    db = tmp_path / "volume.sqlite3"
    code = create_pairing_code("p-vol", "Volume Player", db_path=db)
    device = pair_device(code["code"], device_name="Volume PC", db_path=db)
    total = 100_000
    batch_size = 5_000
    base = 1_780_000_000_000
    started = time.perf_counter()
    for batch_index in range(total // batch_size):
        attempts = []
        for index in range(batch_index * batch_size, (batch_index + 1) * batch_size):
            start_ms = base + index * 1_000
            attempts.append(
                {
                    "sourceKey": f"vol:scenario-{index % 150}:{start_ms}:{100 + index % 50}:10",
                    "scenarioName": f"Scenario {index % 150}",
                    "scenarioHash": f"hash-{index % 150}",
                    "scenarioKey": f"scenario-{index % 150}",
                    "challengeStartUtcMs": start_ms,
                    "challengeEndUtcMs": start_ms + 60_000,
                    "durationSeconds": 60,
                    "score": 100 + index % 50,
                    "accuracy": 0.8,
                    "kills": 30,
                    "shotsFired": 100,
                    "shotsHit": 80,
                    "damageDone": 500,
                    "source": "csv+perf",
                    "confidence": "confirmed",
                    "eligible": True,
                    "incomplete": False,
                }
            )
        result = store_upload(
            device["token"],
            {
                "clientBatchId": f"vol-batch-{batch_index}",
                "source": "sync-client",
                "fullScan": batch_index == 0,
                "coverageStartUtcMs": base,
                "coverageEndUtcMs": base + total * 1_000,
                "attempts": attempts,
            },
            db_path=db,
        )
        assert result["accepted"] == batch_size
    elapsed = time.perf_counter() - started
    assert store_stats(db_path=db)["attempts"] == total
    assert list_received_attempts(player_id="p-vol", limit=1, db_path=db)["totalStored"] == total
    # Replaying a batch is idempotent and fast (no second copy).
    replay = store_upload(
        device["token"],
        {"clientBatchId": "vol-batch-0", "source": "sync-client", "fullScan": True, "attempts": []},
        db_path=db,
    )
    assert replay["replayed"] is True
    assert store_stats(db_path=db)["attempts"] == total
    # Generous ceiling; observed ~8-12 s on the development machine.
    assert elapsed < 60, f"100k ingest took {elapsed:.1f}s"
    assert db.stat().st_size < 250 * 1024 * 1024
