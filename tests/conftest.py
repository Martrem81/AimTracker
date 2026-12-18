"""Synthetic storage and library boundaries for every test."""

import os

import pytest


@pytest.fixture(autouse=True)
def synthetic_environment(tmp_path, monkeypatch):
    for key in list(os.environ):
        if key.startswith("AIMTRACKER_"):
            monkeypatch.delenv(key)
    for key in [
        "AIMTRACKER_DATA_DIR",
        "AIMTRACKER_SYNC_STATE_DIR",
        "AIMTRACKER_KOVAAKS_ROOTS",
        "STEAM_PATH",
        "LOCALAPPDATA",
        "APPDATA",
        "USERPROFILE",
        "HOME",
    ]:
        monkeypatch.setenv(key, str(tmp_path / key))
