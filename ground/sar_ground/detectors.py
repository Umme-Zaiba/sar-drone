"""Person detectors.

All return Detection objects with pixel centres, so
geolocation is detector-agnostic.

ColorBlobDetector  - finds bright orange/red regions (high-visibility clothing, life jackets).
                     No model, no internet. Great for testing and as a cheap extra signal.
YoloDetector       - Ultralytics YOLO "person" class, runs locally on the laptop
                       CPU/GPU. Free, offline.
GeminiVerifier     - asks Google Gemini to confirm a candidate frame. Rate-limited so it fits the
                     (very small) free tier. Only runs on frames the local detector already flagged.
"""

from __future__ import annotations

import io
import json
import threading
import time
from collections import deque
from dataclasses import dataclass


@dataclass
class Detection:
    cx: float  # centre x in pixels
    cy: float  # centre y in pixels
    w: float
    h: float
    confidence: float
    label: str
    source: str


class ColorBlobDetector:
    def __init__(self, min_pixels: int = 25):
        self.min_pixels = min_pixels

    def detect(self, jpeg: bytes) -> list[Detection]:
        import numpy as np
        from PIL import Image

        img = Image.open(io.BytesIO(jpeg)).convert("HSV")
        hsv = np.asarray(img).astype(np.int16)
        h, s, v = hsv[..., 0], hsv[..., 1], hsv[..., 2]
        # PIL hue is 0-255. Orange/red ~ 0-25 and 240-255, strongly saturated and bright.
        mask = ((h <= 25) | (h >= 240)) & (s >= 150) & (v >= 150)
        return [
            Detection(*blob, label="high-vis object", source="color") for blob in self._blobs(mask)
        ]

    def _blobs(self, mask):
        """Connected components via flood fill on a downscaled mask (fast at 640x480)."""
        import numpy as np

        step = 4
        small = mask[::step, ::step]
        seen = np.zeros_like(small, dtype=bool)
        H, W = small.shape
        out = []
        for y0, x0 in zip(*np.nonzero(small)):
            if seen[y0, x0]:
                continue
            stack, pts = [(y0, x0)], []
            seen[y0, x0] = True
            while stack:
                y, x = stack.pop()
                pts.append((y, x))
                for ny, nx in ((y + 1, x), (y - 1, x), (y, x + 1), (y, x - 1)):
                    if 0 <= ny < H and 0 <= nx < W and small[ny, nx] and not seen[ny, nx]:
                        seen[ny, nx] = True
                        stack.append((ny, nx))
            if len(pts) * step * step < self.min_pixels:
                continue
            ys, xs = np.array(pts).T * step
            conf = min(0.95, 0.6 + len(pts) * step * step / 2000)  # bigger blob -> more confident
            out.append(
                (
                    float(xs.mean()),
                    float(ys.mean()),
                    float(np.ptp(xs) + step),
                    float(np.ptp(ys) + step),
                    conf,
                )
            )
        return out


class YoloDetector:
    def __init__(self, model: str):
        from ultralytics import YOLO  # pip install ultralytics  (AGPL-3.0 licence)

        self.model = YOLO(model)  # downloads weights on first run

    def detect(self, jpeg: bytes) -> list[Detection]:
        from PIL import Image

        res = self.model.predict(
            Image.open(io.BytesIO(jpeg)), classes=[0], conf=0.25, verbose=False
        )[0]
        out = []
        for box in res.boxes:
            x1, y1, x2, y2 = box.xyxy[0].tolist()
            out.append(
                Detection(
                    (x1 + x2) / 2,
                    (y1 + y2) / 2,
                    x2 - x1,
                    y2 - y1,
                    float(box.conf[0]),
                    "person",
                    "yolo",
                )
            )
        return out


class RateLimiter:
    """Sliding-window limiter for per-minute and per-day API quotas."""

    def __init__(self, per_min: int, per_day: int):
        self.per_min, self.per_day = per_min, per_day
        self.minute: deque[float] = deque()
        self.day: deque[float] = deque()
        self.lock = threading.Lock()

    def try_acquire(self) -> bool:
        now = time.time()
        with self.lock:
            while self.minute and now - self.minute[0] > 60:
                self.minute.popleft()
            while self.day and now - self.day[0] > 86_400:
                self.day.popleft()
            if len(self.minute) >= self.per_min or len(self.day) >= self.per_day:
                return False
            self.minute.append(now)
            self.day.append(now)
            return True


GEMINI_PROMPT = (
    "This is a top-down (nadir) drone photo from a search-and-rescue flight. "
    "Is there a person who may need rescue? Return JSON only."
)


class GeminiVerifier:
    """Second opinion from Gemini on a frame that the local detector flagged."""

    def __init__(self, api_key: str, model: str, per_min: int, per_day: int):
        from google import genai  # pip install google-genai

        self.client, self.model = genai.Client(api_key=api_key), model
        self.limiter = RateLimiter(per_min, per_day)

    def verify(self, jpeg: bytes) -> dict | None:
        """Return the verdict dict, or None if skipped or failed.

        Keys: person_present, rescue_needed, confidence, description.
        """
        if not self.limiter.try_acquire():
            return None  # quota protection: local detection still stands, just unverified
        from google.genai import types

        schema = {
            "type": "object",
            "properties": {
                "person_present": {"type": "boolean"},
                "rescue_needed": {"type": "boolean"},
                "confidence": {"type": "number"},
                "description": {"type": "string"},
            },
            "required": ["person_present", "rescue_needed", "confidence", "description"],
        }
        try:
            resp = self.client.models.generate_content(
                model=self.model,
                contents=[types.Part.from_bytes(data=jpeg, mime_type="image/jpeg"), GEMINI_PROMPT],
                config=types.GenerateContentConfig(
                    response_mime_type="application/json",
                    response_schema=schema,
                    http_options=types.HttpOptions(timeout=8000),
                ),
            )
            return json.loads(resp.text)
        except Exception as exc:  # network down, quota exceeded (429), bad JSON...
            print(f"[gemini] skipped: {exc!r}")
            return None


def make_detector(cfg):
    return YoloDetector(cfg.yolo_model) if cfg.detector == "yolo" else ColorBlobDetector()


def make_verifier(cfg):
    if cfg.verifier == "gemini" and cfg.gemini_api_key:
        return GeminiVerifier(
            cfg.gemini_api_key, cfg.gemini_model, cfg.gemini_max_per_min, cfg.gemini_max_per_day
        )
    return None
