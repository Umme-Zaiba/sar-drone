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


def make_detector(cfg):
    return YoloDetector(cfg.yolo_model) if cfg.detector == "yolo" else ColorBlobDetector()
