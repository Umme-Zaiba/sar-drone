# SAR Drone — companion + ground station software

Autonomous search-and-rescue quadcopter software (F450 + Pixhawk 2.4.8 + Raspberry Pi 3B + Pi Camera V2).
Full documentation, simulators and glossary: [`docs/index.html`](docs/index.html) (deployed on Render).

```
edge/    runs on the Raspberry Pi (or on a laptop in sim mode): camera + MAVLink telemetry + live stream + black box
ground/  runs on the rescuer's laptop (Windows 11 / macOS): detection + GPS geolocation + incidents + storage + dashboard
tests/   geolocation maths tests (pytest)
docs/    documentation site (static HTML, Render)
```

## Quick start on a laptop (no hardware needed)

Windows 11 (PowerShell):

```powershell
git clone https://github.com/Umme-Zaiba/sar-drone.git
cd sar-drone
py -3.12 -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements-dev.txt
copy edge\.env.sim.example edge\.env
copy ground\.env.example ground\.env
```

macOS (Terminal):

```bash
git clone https://github.com/Umme-Zaiba/sar-drone.git
cd sar-drone
python3.12 -m venv .venv
source .venv/bin/activate
pip install -r requirements-dev.txt
cp edge/.env.sim.example edge/.env
cp ground/.env.example ground/.env
```

Then, in two terminals (activate the venv in each):

```
cd edge   ;  python -m sar_edge      # fake drone on http://127.0.0.1:5000
cd ground ;  python -m sar_ground    # dashboard on http://127.0.0.1:8000
```

Open http://127.0.0.1:8000. The mock drone flies a lawnmower pattern over three orange "victims";
within ~2 minutes three incidents appear on the map, each within ~2 m of the true position.

Run the tests: `python -m pytest -q tests`

## On the Raspberry Pi

```bash
git clone https://github.com/Umme-Zaiba/sar-drone.git ~/sar-drone
bash ~/sar-drone/edge/deploy/pi_setup.sh
sudo reboot
```

Update later from the laptop: `ssh pi@sardrone.local "cd ~/sar-drone && git pull && sudo systemctl restart sar-edge"`

## Key design rules

1. The Pixhawk owns flight safety (battery, RC-loss, geofence failsafes). This software never commands the aircraft.
2. Every frame is paired with the telemetry captured at the same instant (`/snapshot` + `X-Telemetry`).
3. Local, free, offline detection runs on every frame; Gemini (optional) only verifies new incidents, rate-limited to the free tier.
4. Local-first storage (SQLite + folders); Supabase is an optional mirror.
5. A wrong GPS pin is worse than none: frames with stale telemetry, no 3D fix, low altitude or high tilt are skipped.

Licence note: if you enable `SAR_DETECTOR=yolo`, Ultralytics YOLO is AGPL-3.0.
