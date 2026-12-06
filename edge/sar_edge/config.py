"""All settings come from environment variables (or a .env file), so the same code runs on
Pi, Windows and macOS. Nothing is hard-coded to one operating system."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path


def _load_dotenv(path: Path) -> None:
    """Tiny .env loader (KEY=VALUE lines) so we need no extra dependency."""
    if not path.exists():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


_load_dotenv(Path.cwd() / ".env")


def _env(name: str, default: str) -> str:
    return os.environ.get(name, default)


@dataclass(frozen=True)
class EdgeConfig:
    # picamera = Raspberry Pi Camera V2, opencv = webcam index or video file,
    # synthetic = generated test frames
    camera: str = _env("SAR_CAMERA", "synthetic")
    camera_source: str = _env("SAR_CAMERA_SOURCE", "0")  # webcam index or path to a video file
    width: int = int(_env("SAR_WIDTH", "640"))
    height: int = int(_env("SAR_HEIGHT", "480"))
    fps: float = float(_env("SAR_FPS", "10"))
    jpeg_quality: int = int(_env("SAR_JPEG_QUALITY", "80"))

    # MAVLink connection string (pymavlink format) or "mock".
    #   Pi + Pixhawk TELEM2:  serial:/dev/serial0:57600
    #   Laptop + SITL:        udp:127.0.0.1:14551
    #   Windows USB to Pixhawk: serial:COM5:115200
    mavlink: str = _env("SAR_MAVLINK", "mock")
    home_lat: float = float(_env("SAR_HOME_LAT", "14.4644"))
    home_lon: float = float(_env("SAR_HOME_LON", "75.9218"))

    host: str = _env("SAR_HOST", "0.0.0.0")
    port: int = int(_env("SAR_PORT", "5000"))

    @property
    def simulation(self) -> bool:
        """True when any hardware is simulated (enables the /sim/faults API)."""
        return self.camera == "synthetic" or self.mavlink in ("sim", "mock")

    # Black-box recorder: keeps a bounded ring buffer of low-rate frames + telemetry on disk
    record_dir: Path = Path(_env("SAR_RECORD_DIR", "./blackbox"))
    record_every_s: float = float(_env("SAR_RECORD_EVERY_S", "1.0"))  # 0 disables recording
    record_max_mb: int = int(_env("SAR_RECORD_MAX_MB", "2048"))


CONFIG = EdgeConfig()
