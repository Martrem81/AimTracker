# AimTracker

**How well do you start before you warm up?** Track the first valid run separately from your best score. See which exercises you completed this week, which ones you missed and where you need more evidence. Use one profile or coach a group with different routines.

[Español](README.es.md) · [Installation, coaching and development](docs/guide.md) · [Security](SECURITY.md)

![Progress in the fictional training group](docs/screenshots/progress-en.png)

## Install from source on Windows x64

1. Install Python 3.12 and Node.js 24 with npm. In a new terminal check `python --version` and `npm --version`.
2. Extract the source into a new writable folder. Open **Start_AimTracker.bat**. First launch needs Internet access to install dependencies and build the interface.
3. Keep the console open and visit http://127.0.0.1:18971. Try the demo or import your local KovaaK’s CSV and PERF files. Press Ctrl+C to stop.

## Individual and team training

First-attempt tracking, custom practice routines and progress analytics work offline after setup. The local-first workspace requires no account or running game.

- Review attempts by day and scenario, compare rolling averages, set targets and download a weekly report.
- Start with 15 exercises or choose your own count. Reuse templates and compare players on shared exercises.
- A partial selection cannot establish the true first run. Check coverage before interpreting a score. Without revision identifiers, a name match alone cannot verify identical settings.

**Back up before clearing browser data.** Your workspace lives in the same browser profile at http://127.0.0.1:18971. Export JSON for recovery. CSV is for analysis. Optional receiver and player tools are source-only, with separate storage. Read the [guide](docs/guide.md) before using them.

Source 0.1.0-rc.1. [MIT License](LICENSE) · Copyright (c) 2026 Martrem. Independent project with no vendor affiliation. See [notices](THIRD_PARTY_NOTICES.md), [changes](CHANGELOG.md) and [contribution guidelines](CONTRIBUTING.md).
