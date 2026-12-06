from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path


def _load_dotenv(path: Path) -> None:
    if not path.exists():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


_load_dotenv(Path.cwd() / ".env")
_e = os.environ.get


@dataclass(frozen=True)
class GroundConfig:
    mode: str = _e("SAR_MODE", "drone")  # label shown on the dashboard: simulation | drone
    edge_url: str = _e("SAR_EDGE_URL", "http://127.0.0.1:5000")  # e.g. http://sardrone.local:5000
    poll_hz: float = float(_e("SAR_POLL_HZ", "2"))  # how many snapshots/second to analyse

    # Detector chain: first stage runs on EVERY frame (local, free, offline);
    # optional verifier runs only on positives (Gemini, rate-limited to fit the free tier).
    detector: str = _e("SAR_DETECTOR", "color")  # color | yolo
    yolo_model: str = _e("SAR_YOLO_MODEL", "yolo26n.pt")
    # Cloud AI second opinion: none | gemini | grok | groq | openai   (see verifiers.py)
    verifier: str = _e("SAR_VERIFIER", "none")
    ai_api_key: str = _e("SAR_AI_API_KEY", _e("GEMINI_API_KEY", ""))
    ai_model: str = _e("SAR_AI_MODEL", "gemini-flash-lite-latest")
    ai_max_per_min: int = int(_e("SAR_AI_MAX_PER_MIN", "6"))
    ai_max_per_day: int = int(_e("SAR_AI_MAX_PER_DAY", "300"))
    ai_budget_inr: float = float(_e("SAR_AI_BUDGET_INR", "2000"))  # hard monthly cap
    ai_cost_per_call_inr: float = float(_e("SAR_AI_COST_PER_CALL_INR", "0.10"))  # estimate
    min_confidence: float = float(_e("SAR_MIN_CONFIDENCE", "0.6"))

    # Geolocation / camera mounting
    hfov_deg: float = float(_e("SAR_HFOV_DEG", "62.2"))
    vfov_deg: float = float(_e("SAR_VFOV_DEG", "48.8"))
    cam_rotation_deg: int = int(_e("SAR_CAM_ROTATION_DEG", "0"))  # 0 if image top = drone nose
    min_alt_m: float = float(_e("SAR_MIN_ALT_M", "5"))
    max_tilt_deg: float = float(_e("SAR_MAX_TILT_DEG", "25"))
    max_telemetry_age_s: float = float(_e("SAR_MAX_TELEMETRY_AGE_S", "1.0"))
    incident_radius_m: float = float(_e("SAR_INCIDENT_RADIUS_M", "15"))

    # Storage
    data_dir: Path = Path(_e("SAR_DATA_DIR", "./data"))
    history_every_s: float = float(
        _e("SAR_HISTORY_EVERY_S", "2")
    )  # save 1 history frame every N s (0 = off)
    history_max_mb: int = int(_e("SAR_HISTORY_MAX_MB", "5000"))
    supabase_url: str = _e("SUPABASE_URL", "")
    supabase_key: str = _e("SUPABASE_KEY", "")  # service-role key: keep on the laptop only
    supabase_bucket: str = _e("SUPABASE_BUCKET", "sar-images")

    # Alerts
    telegram_token: str = _e("TELEGRAM_BOT_TOKEN", "")
    telegram_chat_id: str = _e("TELEGRAM_CHAT_ID", "")

    host: str = _e("SAR_GROUND_HOST", "127.0.0.1")
    port: int = int(_e("SAR_GROUND_PORT", "8000"))


CONFIG = GroundConfig()
