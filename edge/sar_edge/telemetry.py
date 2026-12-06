"""Telemetry from the Pixhawk (read-only) or a mock flight.

Design rule: this module NEVER commands the aircraft (no mode changes, no RTL). Flight safety
(battery failsafe, RC loss, geofence) is owned by ArduPilot on the Pixhawk. The companion computer
only observes and reports. That keeps one "brain" in charge of safety.
"""

from __future__ import annotations

import bisect
import math
import threading
import time
from collections import deque
from dataclasses import asdict, dataclass, field


@dataclass
class Telemetry:
    ts: float = 0.0  # wall-clock time this sample was received (time.time())
    lat: float | None = None  # degrees
    lon: float | None = None  # degrees
    alt_rel_m: float | None = (
        None  # metres ABOVE HOME (AGL approximation), from GLOBAL_POSITION_INT.relative_alt
    )
    roll: float = 0.0  # radians, +right wing down
    pitch: float = 0.0  # radians, +nose up
    yaw: float = 0.0  # radians, 0 = north, +clockwise
    battery_v: float | None = None
    battery_pct: int | None = None
    mode: str = "UNKNOWN"
    armed: bool = False
    gps_fix: int = 0  # 0-1 no fix, 2 = 2D, 3 = 3D, 4+ = DGPS/RTK
    satellites: int = 0
    source: str = "none"
    extra: dict = field(default_factory=dict)

    def to_dict(self) -> dict:
        return asdict(self)


class TelemetryBase:
    """Keeps a short history.

    A camera frame is matched to the sample closest to its shutter time.
    """

    def __init__(self, history_s: float = 3.0):
        self._lock = threading.Lock()
        self._history: deque[Telemetry] = deque()
        self._history_s = history_s

    def _push(self, t: Telemetry) -> None:
        with self._lock:
            self._history.append(t)
            cutoff = t.ts - self._history_s
            while self._history and self._history[0].ts < cutoff:
                self._history.popleft()

    def latest(self) -> Telemetry:
        with self._lock:
            return self._history[-1] if self._history else Telemetry()

    def at(self, ts: float) -> Telemetry:
        """Sample whose timestamp is closest to ts (the frame's capture time)."""
        with self._lock:
            if not self._history:
                return Telemetry()
            times = [h.ts for h in self._history]
            i = bisect.bisect_left(times, ts)
            candidates = [self._history[j] for j in (i - 1, i) if 0 <= j < len(times)]
            return min(candidates, key=lambda h: abs(h.ts - ts))

    def start(self) -> None:
        raise NotImplementedError


class MockTelemetry(TelemetryBase):
    """Fake drone flying a lawnmower (back-and-forth) search pattern at 30 m. For laptop testing."""

    def __init__(
        self, home_lat: float, home_lon: float, alt_m: float = 30.0, speed_ms: float = 4.0
    ):
        super().__init__()
        self.home_lat, self.home_lon, self.alt_m, self.speed = home_lat, home_lon, alt_m, speed_ms
        self._t0 = time.time()

    def _position(self, t: float) -> tuple[float, float, float]:
        leg_len, spacing = 120.0, 30.0  # metres: each sweep line and gap between lines
        dist = (t * self.speed) % (4 * leg_len)  # 4 legs then repeat
        leg, along = divmod(dist, leg_len)
        north = along if leg % 2 == 0 else leg_len - along
        east = (leg // 1) * spacing
        yaw = 0.0 if leg % 2 == 0 else math.pi
        return north, east, yaw

    def _loop(self) -> None:
        while True:
            t = time.time() - self._t0
            north, east, yaw = self._position(t)
            lat = self.home_lat + north / 111_320.0
            lon = self.home_lon + east / (111_320.0 * math.cos(math.radians(self.home_lat)))
            volts = max(10.2, 12.6 - t * 0.004)  # slowly draining 3S pack
            self._push(
                Telemetry(
                    ts=time.time(),
                    lat=lat,
                    lon=lon,
                    alt_rel_m=self.alt_m,
                    roll=math.radians(2 * math.sin(t)),
                    pitch=math.radians(-3),
                    yaw=yaw,
                    battery_v=round(volts, 2),
                    battery_pct=int((volts - 10.2) / 2.4 * 100),
                    mode="AUTO",
                    armed=True,
                    gps_fix=3,
                    satellites=12,
                    source="mock",
                )
            )
            time.sleep(0.1)

    def start(self) -> None:
        threading.Thread(target=self._loop, daemon=True, name="mock-telemetry").start()


class MavlinkTelemetry(TelemetryBase):
    """Reads ATTITUDE, GLOBAL_POSITION_INT, SYS_STATUS, GPS_RAW_INT and HEARTBEAT via pymavlink."""

    # MAVLink message ids and the rate we ask the autopilot to send them at
    STREAMS = {
        30: 10,
        33: 5,
        1: 1,
        24: 1,
    }  # ATTITUDE 10 Hz, GLOBAL_POSITION_INT 5 Hz, SYS_STATUS, GPS_RAW_INT

    def __init__(self, conn: str):
        super().__init__()
        self.conn_str = conn
        self._state = Telemetry(source="mavlink")
        self.last_heartbeat = 0.0

    def _open(self):
        from pymavlink import mavutil  # imported lazily so mock mode needs no pymavlink

        kind, _, rest = self.conn_str.partition(":")
        if kind == "serial":  # serial:/dev/serial0:57600  or  serial:COM5:115200
            device, _, baud = rest.rpartition(":")
            m = mavutil.mavlink_connection(
                device, baud=int(baud), source_system=1, source_component=191
            )
        else:  # udp:..., udpin:..., tcp:... passed straight to pymavlink
            m = mavutil.mavlink_connection(self.conn_str, source_system=1, source_component=191)
        m.wait_heartbeat(timeout=30)
        for msg_id, hz in self.STREAMS.items():  # explicitly request the data we need
            m.mav.command_long_send(
                m.target_system,
                m.target_component,
                mavutil.mavlink.MAV_CMD_SET_MESSAGE_INTERVAL,
                0,
                msg_id,
                int(1_000_000 / hz),
                0,
                0,
                0,
                0,
                0,
            )
        return m, mavutil

    def _loop(self) -> None:
        while True:
            try:
                m, mavutil = self._open()
                print(f"[telemetry] connected to {self.conn_str}")
                while True:
                    msg = m.recv_match(blocking=True, timeout=2)
                    if msg is None:
                        continue
                    t = msg.get_type()
                    s = self._state
                    if t == "ATTITUDE":
                        s.roll, s.pitch, s.yaw = msg.roll, msg.pitch, msg.yaw
                    elif t == "GLOBAL_POSITION_INT":
                        s.lat, s.lon = msg.lat / 1e7, msg.lon / 1e7
                        s.alt_rel_m = msg.relative_alt / 1000.0
                    elif t == "SYS_STATUS":
                        s.battery_v = (
                            msg.voltage_battery / 1000.0 if msg.voltage_battery > 0 else None
                        )
                        s.battery_pct = (
                            msg.battery_remaining if msg.battery_remaining >= 0 else None
                        )
                    elif t == "GPS_RAW_INT":
                        s.gps_fix, s.satellites = msg.fix_type, msg.satellites_visible
                    elif t == "HEARTBEAT" and msg.get_srcComponent() == 1:
                        self.last_heartbeat = time.time()
                        s.armed = bool(msg.base_mode & mavutil.mavlink.MAV_MODE_FLAG_SAFETY_ARMED)
                        s.mode = mavutil.mode_string_v10(msg)
                    else:
                        continue
                    s.ts = time.time()
                    self._push(Telemetry(**{**s.to_dict(), "extra": {}}))
            except Exception as exc:  # cable unplugged, autopilot rebooting, etc.
                print(f"[telemetry] link error: {exc!r}; retrying in 2 s")
                time.sleep(2)

    def start(self) -> None:
        threading.Thread(target=self._loop, daemon=True, name="mavlink").start()


def make_telemetry(conn: str, home_lat: float, home_lon: float) -> TelemetryBase:
    """mock = pure-Python fake; sim = simulated Pixhawk speaking real MAVLink; else a real link."""
    if conn == "mock":
        return MockTelemetry(home_lat, home_lon)
    if conn == "sim":
        from .sim_pixhawk import SimPixhawk

        SimPixhawk(home_lat, home_lon, target="udpout:127.0.0.1:14560").start()
        return MavlinkTelemetry("udpin:127.0.0.1:14560")
    return MavlinkTelemetry(conn)
