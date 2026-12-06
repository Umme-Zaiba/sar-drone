"""Simulated Pixhawk: a fake flight controller that speaks REAL MAVLink over UDP.

Why: in simulation mode the edge code reads telemetry through exactly the same
`MavlinkTelemetry` class it uses on the drone. Only the transport changes:
    drone:      serial:/dev/serial0:57600   (UART wires to Pixhawk TELEM2)
    simulation: udpin:127.0.0.1:14560       (this module sends the same bytes over UDP)

It flies a lawnmower search at 30 m, drains a 3S battery, and applies the same
failsafes ArduPilot would (RTL at 10.6 V, LAND at 10.2 V, LAND on GPS loss).
Faults can be injected at runtime through the shared FAULTS dict.
"""

from __future__ import annotations

import math
import threading
import time

# Shared, mutable fault switches (set through the edge's /sim/faults endpoint)
FAULTS: dict[str, bool | float | None] = {
    "wifi_drop": False,  # edge answers 503: the laptop "loses" the drone
    "telemetry_loss": False,  # simulated UART cable unplugged: no MAVLink at all
    "gps_loss": False,  # GPS fix drops to 0 -> ArduPilot would LAND
    "camera_freeze": False,  # camera stops producing frames
    "battery_volts": None,  # force a battery voltage (e.g. 10.5 to trigger RTL)
}

# ArduCopter custom_mode numbers (what mavutil.mode_string_v10 decodes)
MODES = {"STABILIZE": 0, "ALT_HOLD": 2, "AUTO": 3, "LOITER": 5, "RTL": 6, "LAND": 9}


class SimPixhawk:
    LEG, GAP, SPEED, ALT = 120.0, 30.0, 4.0, 30.0  # metres, metres, m/s, metres

    def __init__(self, home_lat: float, home_lon: float, target: str = "udpout:127.0.0.1:14560"):
        self.home = (home_lat, home_lon)
        self.target = target
        self.mode, self.armed = "AUTO", True
        self.n = self.e = 0.0  # metres north/east of home
        self.alt = self.ALT
        self.yaw = 0.0
        self.path = 0.0
        self.volts = 12.6
        self.t0 = time.time()

    # ---- very small flight model ----
    def _update(self, dt: float) -> None:
        forced = FAULTS["battery_volts"]
        if forced is not None:
            self.volts = min(self.volts, float(forced))
            FAULTS["battery_volts"] = None
        if self.armed:
            self.volts = max(9.9, self.volts - dt * 0.004)

        # ArduPilot-style failsafes (the companion computer never does this itself)
        if self.mode in ("AUTO", "LOITER") and self.volts <= 10.6:
            self.mode = "RTL"
        if self.mode != "LAND" and self.armed and (self.volts <= 10.2 or FAULTS["gps_loss"]):
            self.mode = "LAND"

        if self.mode == "AUTO":
            self.path += self.SPEED * dt
            if self.path >= self.LEG * 4:
                self.mode = "RTL"
            else:
                leg, along = divmod(self.path, self.LEG)
                self.n = self.LEG - along if int(leg) % 2 else along
                self.e = int(leg) * self.GAP
                self.yaw = math.pi if int(leg) % 2 else 0.0
        elif self.mode == "RTL":
            d = math.hypot(self.n, self.e)
            if d < 1.0:
                self.mode = "LAND"
            else:
                k = min(1.0, self.SPEED * 1.5 * dt / d)
                self.yaw = math.atan2(-self.e, -self.n)
                self.n -= self.n * k
                self.e -= self.e * k
        elif self.mode == "LAND":
            self.alt = max(0.0, self.alt - 1.0 * dt)
            if self.alt == 0.0:
                self.armed = False

    def _latlon(self) -> tuple[float, float]:
        lat = self.home[0] + self.n / 111_320.0
        lon = self.home[1] + self.e / (111_320.0 * math.cos(math.radians(self.home[0])))
        return lat, lon

    # ---- MAVLink output ----
    def _loop(self) -> None:
        from pymavlink import mavutil

        m = mavutil.mavlink_connection(self.target, source_system=1, source_component=1)
        mav = m.mav
        last, last_hb, last_slow = time.time(), 0.0, 0.0
        while True:
            now = time.time()
            self._update(now - last)
            last = now
            if FAULTS["telemetry_loss"]:
                time.sleep(0.1)
                continue
            boot_ms = int((now - self.t0) * 1000) & 0xFFFFFFFF
            t = now - self.t0
            roll = math.radians(2.0 * math.sin(t))
            pitch = math.radians(-3.0 if self.mode == "AUTO" else 0.0)
            lat, lon = self._latlon()
            mav.attitude_send(boot_ms, roll, pitch, self.yaw, 0, 0, 0)
            mav.global_position_int_send(
                boot_ms,
                int(lat * 1e7),
                int(lon * 1e7),
                int((600 + self.alt) * 1000),  # AMSL (Davangere is ~600 m)
                int(self.alt * 1000),  # relative to home
                0,
                0,
                0,
                int(math.degrees(self.yaw) % 360 * 100),
            )
            if now - last_hb >= 1.0:
                last_hb = now
                base = mavutil.mavlink.MAV_MODE_FLAG_CUSTOM_MODE_ENABLED
                if self.armed:
                    base |= mavutil.mavlink.MAV_MODE_FLAG_SAFETY_ARMED
                mav.heartbeat_send(
                    mavutil.mavlink.MAV_TYPE_QUADROTOR,
                    mavutil.mavlink.MAV_AUTOPILOT_ARDUPILOTMEGA,
                    base,
                    MODES[self.mode],
                    mavutil.mavlink.MAV_STATE_ACTIVE,
                )
            if now - last_slow >= 0.5:
                last_slow = now
                pct = int(max(0, min(100, (self.volts - 10.2) / 2.4 * 100)))
                mav.sys_status_send(
                    0, 0, 0, 300, int(self.volts * 1000), 800, pct, 0, 0, 0, 0, 0, 0
                )
                fix = 0 if FAULTS["gps_loss"] else 3
                mav.gps_raw_int_send(
                    int(now * 1e6),
                    fix,
                    int(lat * 1e7),
                    int(lon * 1e7),
                    int((600 + self.alt) * 1000),
                    90,
                    120,
                    400,
                    0,
                    0 if FAULTS["gps_loss"] else 12,
                )
            time.sleep(0.1)  # 10 Hz attitude/position

    def start(self) -> None:
        threading.Thread(target=self._loop, daemon=True, name="sim-pixhawk").start()
