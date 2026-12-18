"""Run against the built UI using disposable browser, game and data directories."""

import os
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "tests"), str(ROOT / "src")]


def main():
    with tempfile.TemporaryDirectory(prefix="aim-qa-") as t:
        root = Path(t)
        env = os.environ.copy()
        # Keep the installed browser accessible when replacing the Windows test profile.
        if os.name == "nt" and env.get("LOCALAPPDATA"):
            env.setdefault("PLAYWRIGHT_BROWSERS_PATH", str(Path(env["LOCALAPPDATA"]) / "ms-playwright"))
        for key in (
            "HOME",
            "USERPROFILE",
            "LOCALAPPDATA",
            "APPDATA",
            "TEMP",
            "TMP",
            "STEAM_PATH",
            "AIMTRACKER_DATA_DIR",
            "AIMTRACKER_KOVAAKS_ROOTS",
        ):
            path = root / key
            path.mkdir()
            env[key] = str(path)
            os.environ[key] = str(path)
        from test_kovaaks import _write_pair

        game = Path(env["AIMTRACKER_KOVAAKS_ROOTS"]) / "FPSAimTrainer"
        _write_pair(game, "Test Scenario - Challenge - 2026.07.01-18.01.00")
        env.update(AIMTRACKER_NO_BROWSER="1", AIMTRACKER_STOP_ON_EOF="1", AIM_FIXTURE=str(game))
        app = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else ROOT
        env["AIM_APP"] = str(app)
        env["AIM_PYTHON"] = sys.executable
        subprocess.run(["node", "e2e/acceptance.mjs"], cwd=ROOT / "frontend", env=env, check=True)


if __name__ == "__main__":
    main()
