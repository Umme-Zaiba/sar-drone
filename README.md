# SAR Drone: companion + ground station software

Search-and-rescue quadcopter software (F450 + Pixhawk 2.4.8 + Raspberry Pi 3B + Pi Camera V2).
Full guide, documentation, simulators and the Windows command book: [`docs/`](docs/index.html)
(deployed as a Render static site).

```
sar.py   one launcher: sim | sitl | drone | edge | check
edge/    runs on the Raspberry Pi (or on the laptop in simulation): camera + MAVLink telemetry
         + live stream + black box; includes a simulated Pixhawk that speaks real MAVLink
ground/  runs on the rescuer's laptop (Windows 11 / macOS): detection + GPS geolocation
         + incidents + storage + optional cloud AI check + dashboard
tests/   pytest
docs/    documentation website (static HTML)
```

## Quick start on Windows 11 (no hardware needed)

```powershell
D:
cd D:\
git clone https://github.com/Umme-Zaiba/sar-drone.git
cd D:\sar-drone
py -3.12 sar.py setup
py sar.py sim
```

`setup` creates `.venv` if missing, installs only missing packages, creates the `.env` files if
missing and runs the tests; it is safe to run again. `py sar.py update` = `git pull` + the same.
No activation needed: every `sar.py` command switches to `.venv` by itself. On the Pi:
`python3 sar.py update` (pulls, installs, restarts `sar-edge`). macOS: `python3.12 sar.py setup`.

`python sar.py sim` starts a simulated drone (simulated Pixhawk sending real MAVLink over UDP +
synthetic camera) and the ground station, then opens http://127.0.0.1:8000. Within about two
minutes three incidents appear. The dashboard's Simulation controls inject faults (Wi-Fi drop,
telemetry loss, GPS loss, camera freeze, low battery).

The dashboard has four tabs: **Overview** (video, telemetry, map, incidents), **Logs** (every
pipeline step with level, source and numbers; saved as `data/flights/<id>/events.jsonl`),
**Analytics** (KPIs and charts) and **Snapshots** (every detection photo with its box and
confidence). APIs: `GET /api/state`, `/api/events?after=N`, `/api/analytics`, `/api/snapshots`.

The website (https://sar-drone.onrender.com) is one app (`docs/index.html`) with light and dark
themes: **Home**, **Documentation** (every guide chapter plus the sourced research chapter),
**Simulation** (the whole pipeline in the browser), **Live drone** (step-by-step setup with every
command, then a read-only live view of `http://127.0.0.1:8000`) and **Analysis** (per person: state,
recommended action with its score breakdown, coordinates with an error radius). The bell collects
alerts; the gear opens Settings (theme, menus, alerts, coordinate format, GPS accuracy). Sources:
`docs-src/` (chapters, `live.html`, `index.template.html`); after editing, run
`python tools/build_docs.py`. The laptop dashboard also has Analysis at `/static/analysis.html`.

## Modes

| Command | Mode | What runs |
|---|---|---|
| `python sar.py sim` | Simulation | Simulated Pixhawk + synthetic camera + ground station, one laptop |
| `python sar.py sitl` | SITL | Same, but telemetry from ArduPilot SITL on UDP 14551 |
| `python sar.py drone` | Drone (laptop) | Ground station talking to the Pi at `SAR_EDGE_URL` |
| `python sar.py edge` | Drone (Pi) | Edge service by hand (normally systemd runs it) |
| `python sar.py check` | Any | Python, packages, settings and the edge's `/health` |

## On the Raspberry Pi

```bash
gh repo clone Umme-Zaiba/sar-drone ~/sar-drone
bash ~/sar-drone/edge/deploy/pi_setup.sh
sudo reboot
```

`pi_setup.sh` is required even with perfect wiring: it frees the GPIO UART from the Linux serial
console and Bluetooth so MAVLink reaches `/dev/serial0`.

## Key design rules

1. The Pixhawk owns flight safety (battery, RC-loss, geofence failsafes). This software never
   commands the aircraft.
2. Every frame is paired with the telemetry captured at the same instant (`/snapshot` + `X-Telemetry`).
3. Free local detection runs on every frame; a cloud AI check (optional) only verifies new
   incidents, with per-minute, per-day and monthly rupee limits (`SAR_AI_BUDGET_INR`, default 2000).
4. Local-first storage (SQLite + folders); Supabase is an optional mirror.
5. A wrong GPS pin is worse than none: frames with stale telemetry, no 3D fix, low altitude or
   high tilt are skipped.

Licence note: if you enable `SAR_DETECTOR=yolo`, Ultralytics YOLO is AGPL-3.0.
