"""The simulated Pixhawk must be readable by the SAME MavlinkTelemetry class used on the drone."""

import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "edge"))
from sar_edge.sim_pixhawk import FAULTS, SimPixhawk  # noqa: E402
from sar_edge.telemetry import MavlinkTelemetry  # noqa: E402

PORT = 14599


def test_sim_pixhawk_speaks_mavlink_and_applies_battery_failsafe():
    pix = SimPixhawk(14.4644, 75.9218, target=f"udpout:127.0.0.1:{PORT}")
    pix.start()
    tel = MavlinkTelemetry(f"udpin:127.0.0.1:{PORT}")
    tel.start()
    deadline = time.time() + 15
    while time.time() < deadline and (
        tel.latest().lat is None or tel.latest().battery_v is None or tel.latest().mode == "UNKNOWN"
    ):
        time.sleep(0.2)
    t = tel.latest()
    assert t.lat is not None and abs(t.lat - 14.4644) < 0.01
    assert t.alt_rel_m and 25 < t.alt_rel_m < 35
    assert t.gps_fix == 3 and t.armed and t.mode == "AUTO"
    FAULTS["battery_volts"] = 10.5  # below BATT_LOW_VOLT -> simulated ArduPilot RTL
    deadline = time.time() + 5
    while time.time() < deadline and tel.latest().mode == "AUTO":
        time.sleep(0.2)
    # near home the RTL leg is short, so it may already be landing by the next heartbeat
    assert tel.latest().mode in ("RTL", "LAND")
