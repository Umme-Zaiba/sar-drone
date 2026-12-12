"""One launcher for every way of running the SAR software (Windows, macOS, Linux, Raspberry Pi).

    python sar.py sim      SIMULATION MODE: simulated Pixhawk (real MAVLink) + synthetic camera
                           + ground station, all on this laptop. No hardware needed.
    python sar.py sitl     Like sim, but telemetry comes from ArduPilot SITL on UDP 14551.
    python sar.py drone    DRONE MODE (laptop side): ground station talking to the real Pi.
                           Uses ground/.env (set SAR_EDGE_URL=http://sardrone.local:5000).
    python sar.py edge     DRONE MODE (Pi side): run the edge service with edge/.env.
                           On the Pi this normally runs under systemd instead.
    python sar.py check    Diagnose: Python version, packages, and whether the edge answers.
    python sar.py setup    First-time install: create .venv if missing, install only what is
                           missing, create the .env files if missing, run the tests.
    python sar.py update   git pull, then the same as setup. On a Raspberry Pi it also restarts
                           the drone service.

No need to activate the venv: every command switches to .venv by itself once it exists.
Start with any Python 3.11-3.13, e.g. on Windows:  py -3.12 sar.py setup
Ctrl+C stops everything that was started.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import signal
import subprocess
import sys
import time
import urllib.request
import webbrowser
from pathlib import Path

ROOT = Path(__file__).resolve().parent
PY = sys.executable  # the Python running this script (your venv)
VENV = ROOT / ".venv"
VPY = VENV / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
IS_PI = "raspberry pi" in (
    Path("/proc/device-tree/model").read_text(errors="ignore").lower()
    if Path("/proc/device-tree/model").exists()
    else ""
)


def in_venv() -> bool:
    return VENV.exists() and Path(sys.prefix).resolve() == VENV.resolve()


def sh(cmd: list) -> int:
    print("[sar] $ " + " ".join(str(c) for c in cmd), flush=True)
    return subprocess.run([str(c) for c in cmd], cwd=ROOT).returncode


def setup(pi: bool) -> int:
    """Idempotent: anything already there is kept; pip skips what is already installed."""
    if not VPY.exists():
        if sys.version_info < (3, 10):
            print(f"[sar] Python {sys.version.split()[0]} is too old; use 3.11-3.13 (py -3.12)")
            return 1
        if sys.version_info[:2] > (3, 13):
            print(
                f"[sar] Python {sys.version.split()[0]}: newer than tested (3.11-3.13); continuing"
            )
        cmd = [sys.executable, "-m", "venv", VENV]
        if pi:
            cmd.insert(3, "--system-site-packages")  # picamera2 comes from apt
        if sh(cmd):
            return 1
    else:
        print(f"[sar] .venv already exists: {VENV}")
    if sh([VPY, "-m", "pip", "install", "-q", "--upgrade", "pip"]):
        return 1
    reqs = "edge/requirements.txt" if pi else "requirements-dev.txt"
    if sh([VPY, "-m", "pip", "install", "-q", "-r", reqs]):
        return 1
    sh([VPY, "-m", "pip", "check"])
    envs = (
        [("edge/.env.pi.example", "edge/.env")]
        if pi
        else [
            ("edge/.env.sim.example", "edge/.env"),
            ("ground/.env.example", "ground/.env"),
        ]
    )
    for src, dst in envs:
        if (ROOT / dst).exists():
            print(f"[sar] {dst} already exists: kept as it is")
        else:
            text = (ROOT / src).read_text(encoding="utf-8")
            (ROOT / dst).write_text(text.replace("/home/pi", str(Path.home())), encoding="utf-8")
            print(f"[sar] created {dst} from {src}")
    if pi:
        return 0
    return sh([VPY, "-m", "pytest", "-q", "tests"])


def update(pi: bool) -> int:
    if (ROOT / ".git").exists() and sh(["git", "pull", "--ff-only"]):
        print("[sar] git pull failed. If it says local changes would be overwritten, run")
        print("      git stash   and then this command again.")
        return 1
    rc = setup(pi)
    if rc == 0 and pi:
        rc = sh(["sudo", "systemctl", "restart", "sar-edge"])
        ok = wait_http("http://localhost:5000/health", 30)
        print("[sar] edge /health " + ("answers: Pi is ready" if ok else "does not answer yet"))
    return rc


def spawn(folder: str, module: str, env: dict) -> subprocess.Popen:
    full = {**os.environ, "PYTHONUNBUFFERED": "1", **env}
    return subprocess.Popen([PY, "-m", module], cwd=ROOT / folder, env=full)


def wait_http(url: str, seconds: float = 20) -> bool:
    end = time.time() + seconds
    while time.time() < end:
        try:
            with urllib.request.urlopen(url, timeout=2):
                return True
        except Exception:
            time.sleep(0.5)
    return False


def _stop_on_sigterm(*_):
    raise KeyboardInterrupt  # same clean shutdown as Ctrl+C


def run(procs: list[subprocess.Popen]) -> None:
    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, _stop_on_sigterm)
    try:
        while all(p.poll() is None for p in procs):
            time.sleep(0.5)
        print("[sar] a process exited; stopping the rest")
    except KeyboardInterrupt:
        print("\n[sar] stopping...")
    finally:
        for p in procs:
            if p.poll() is None:
                p.terminate()
        for p in procs:
            try:
                p.wait(timeout=5)
            except subprocess.TimeoutExpired:
                p.kill()


def simulation(mavlink: str, open_browser: bool) -> None:
    edge_port, ground_port = "5000", "8000"
    edge = spawn(
        "edge",
        "sar_edge",
        {
            "SAR_CAMERA": "synthetic",
            "SAR_MAVLINK": mavlink,
            "SAR_PORT": edge_port,
            "SAR_HOST": "127.0.0.1",
            "SAR_RECORD_DIR": str(ROOT / "edge" / "blackbox"),
        },
    )
    if not wait_http(f"http://127.0.0.1:{edge_port}/health"):
        print("[sar] edge did not start; see the messages above")
        edge.terminate()
        return
    ground = spawn(
        "ground",
        "sar_ground",
        {
            "SAR_MODE": "simulation",
            "SAR_EDGE_URL": f"http://127.0.0.1:{edge_port}",
            "SAR_GROUND_PORT": ground_port,
        },
    )
    url = f"http://127.0.0.1:{ground_port}"
    if wait_http(url + "/api/state"):
        print(
            f"\n[sar] SIMULATION running. Dashboard: {url}   Drone camera: http://127.0.0.1:{edge_port}"
        )
        print("[sar] Press Ctrl+C to stop.\n")
        if open_browser:
            webbrowser.open(url)
    run([edge, ground])


def check() -> None:
    ok = sys.version_info >= (3, 10)
    print(f"Python {sys.version.split()[0]}  {'OK' if ok else 'NEED 3.10+'}  ({PY})")
    print("venv: " + (f"{VENV} (in use)" if in_venv() else "not in use: run  python sar.py setup"))
    for mod in ["fastapi", "uvicorn", "pymavlink", "PIL", "numpy", "requests"]:
        print(
            f"  {mod:10s} "
            + (
                "OK"
                if importlib.util.find_spec(mod)
                else "MISSING -> pip install -r requirements-dev.txt"
            )
        )
    for mod in ["ultralytics", "cv2", "picamera2"]:
        print(
            f"  {mod:10s} "
            + ("installed" if importlib.util.find_spec(mod) else "optional, not installed")
        )
    sys.path.insert(0, str(ROOT / "ground"))
    os.chdir(ROOT / "ground")
    from sar_ground.config import CONFIG  # reads ground/.env

    print(
        f"ground/.env: mode={CONFIG.mode} edge={CONFIG.edge_url} "
        f"detector={CONFIG.detector} verifier={CONFIG.verifier}"
    )
    try:
        with urllib.request.urlopen(CONFIG.edge_url + "/health", timeout=3) as r:
            print("edge /health:", json.loads(r.read()))
    except Exception as exc:
        print(f"edge not reachable at {CONFIG.edge_url}: {exc}")


def main() -> None:
    ap = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    ap.add_argument("command", choices=["sim", "sitl", "drone", "edge", "check", "setup", "update"])
    ap.add_argument("--no-browser", action="store_true", help="do not open the dashboard")
    ap.add_argument("--pi", action="store_true", help="setup/update for the Raspberry Pi")
    a = ap.parse_args()
    if a.command in ("setup", "update"):
        pi = a.pi or IS_PI
        sys.exit(setup(pi) if a.command == "setup" else update(pi))
    if not in_venv():
        if not VPY.exists():
            print("[sar] No .venv yet. Run this once first:  py -3.12 sar.py setup")
            sys.exit(1)
        child = subprocess.Popen([str(VPY), str(ROOT / "sar.py"), *sys.argv[1:]])
        while True:  # Ctrl+C reaches the child too; wait for it to stop cleanly
            try:
                sys.exit(child.wait())
            except KeyboardInterrupt:
                continue
    if a.command == "sim":
        simulation("sim", not a.no_browser)
    elif a.command == "sitl":
        simulation("udp:127.0.0.1:14551", not a.no_browser)
    elif a.command == "drone":
        run([spawn("ground", "sar_ground", {"SAR_MODE": "drone"})])
    elif a.command == "edge":
        run([spawn("edge", "sar_edge", {})])
    else:
        check()


if __name__ == "__main__":
    main()
