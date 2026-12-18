"""Per-user storage for the local application and standalone receiver."""

import os
from pathlib import Path


def data_root() -> Path:
    override = os.getenv("AIMTRACKER_DATA_DIR", "").strip()
    if override:
        root = Path(override).expanduser()
        if not root.is_absolute():
            raise ValueError("AIMTRACKER_DATA_DIR must be an absolute directory")
        return root
    base = os.getenv("LOCALAPPDATA" if os.name == "nt" else "XDG_DATA_HOME", "").strip()
    return (Path(base) if base else Path.home() / ".local" / "share") / "AimTracker"
