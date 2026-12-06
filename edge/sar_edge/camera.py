"""Camera sources behind ONE interface.

The rest of the code does not care where frames come from:

    picamera  -> Raspberry Pi Camera V2 (only on the Pi; uses the Pi's hardware JPEG encoder)
    opencv    -> laptop webcam or a recorded drone video file (Windows/macOS testing)
    synthetic -> generated top-down frames with fake "victims" (no hardware at all)

Every source keeps only the NEWEST JPEG in RAM (one ~30-60 KB buffer that is overwritten).
"""

from __future__ import annotations

import io
import math
import threading
import time
from dataclasses import dataclass


@dataclass
class Frame:
    jpeg: bytes
    ts: float  # capture time (time.time()) -> used to look up shutter-time telemetry
    frame_id: int


class CameraBase:
    def __init__(self) -> None:
        self._cond = threading.Condition()
        self._frame: Frame | None = None
        self._next_id = 0

    def _set(self, jpeg: bytes, ts: float) -> None:
        from .sim_pixhawk import FAULTS

        if FAULTS["camera_freeze"]:  # simulated camera fault: no new frames
            return
        with self._cond:
            self._next_id += 1
            self._frame = Frame(
                jpeg, ts, self._next_id
            )  # old frame is dropped -> garbage collected
            self._cond.notify_all()

    def latest(self) -> Frame | None:
        with self._cond:
            return self._frame

    def wait_newer(self, after_id: int, timeout: float = 2.0) -> Frame | None:
        with self._cond:
            self._cond.wait_for(
                lambda: self._frame is not None and self._frame.frame_id > after_id, timeout
            )
            return self._frame

    def start(self) -> None:
        raise NotImplementedError


class PiCamera(CameraBase):
    """Pi Camera V2 via picamera2. Encoder runs continuously and pushes each JPEG into RAM."""

    def __init__(self, width: int, height: int, fps: float, quality: int):
        super().__init__()
        self.size, self.fps, self.quality = (width, height), fps, quality

    def start(self) -> None:
        from picamera2 import Picamera2
        from picamera2.outputs import FileOutput

        cam = self

        class _RamOutput(io.BufferedIOBase):
            def write(self, buf) -> int:  # called once per encoded frame
                cam._set(bytes(buf), time.time())
                return len(buf)

        self.picam2 = Picamera2()
        config = self.picam2.create_video_configuration(
            main={"size": self.size}, controls={"FrameRate": self.fps}
        )
        self.picam2.configure(config)
        try:
            from picamera2.encoders import (
                MJPEGEncoder,
            )  # hardware encoder (VideoCore) where available

            encoder = MJPEGEncoder()
        except Exception:
            from picamera2.encoders import JpegEncoder  # software fallback

            encoder = JpegEncoder(q=self.quality)
        self.picam2.start_recording(encoder, FileOutput(_RamOutput()))


class OpenCVCamera(CameraBase):
    """Webcam (SAR_CAMERA_SOURCE=0) or a looped video file.

    Example: SAR_CAMERA_SOURCE=C:/videos/drone.mp4
    """

    def __init__(self, source: str, width: int, height: int, fps: float, quality: int):
        super().__init__()
        self.source = int(source) if source.isdigit() else source
        self.size, self.fps, self.quality = (width, height), fps, quality

    def _loop(self) -> None:
        import cv2

        cap = cv2.VideoCapture(self.source)
        while True:
            ok, img = cap.read()
            if not ok:  # end of video file -> rewind
                cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
                time.sleep(0.05)
                continue
            img = cv2.resize(img, self.size)
            ok, buf = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, self.quality])
            if ok:
                self._set(buf.tobytes(), time.time())
            time.sleep(1.0 / self.fps)

    def start(self) -> None:
        threading.Thread(target=self._loop, daemon=True, name="opencv-camera").start()


# Fake victims for the synthetic world: (metres north of home, metres east of home)
SYNTHETIC_VICTIMS = [(60.0, 0.0), (40.0, 62.0), (95.0, 88.0)]


class SyntheticCamera(CameraBase):
    """Renders what a nadir camera would see over a flat field, using the (mock) telemetry.
    Bright orange rectangles are 'people in high-visibility clothing'. Lets you test the whole
    pipeline, including GPS geolocation accuracy, with zero hardware."""

    HFOV, VFOV = math.radians(62.2), math.radians(48.8)

    def __init__(
        self,
        telemetry,
        home_lat: float,
        home_lon: float,
        width: int,
        height: int,
        fps: float,
        quality: int,
    ):
        super().__init__()
        self.tel, self.home = telemetry, (home_lat, home_lon)
        self.size, self.fps, self.quality = (width, height), fps, quality

    def _render(self, t) -> bytes:
        from PIL import Image, ImageDraw

        w, h = self.size
        img = Image.new("RGB", (w, h), (74, 110, 58))
        d = ImageDraw.Draw(img)
        alt = t.alt_rel_m or 30.0
        fw, fh = (
            2 * alt * math.tan(self.HFOV / 2),
            2 * alt * math.tan(self.VFOV / 2),
        )  # ground footprint (m)
        k_lat = 111_320.0
        k_lon = 111_320.0 * math.cos(math.radians(self.home[0]))
        dn0 = ((t.lat or self.home[0]) - self.home[0]) * k_lat
        de0 = ((t.lon or self.home[1]) - self.home[1]) * k_lon
        cy, sy = math.cos(t.yaw), math.sin(t.yaw)

        def to_px(n: float, e: float) -> tuple[float, float]:
            rn, re = n - dn0, e - de0
            fwd, right = rn * cy + re * sy, -rn * sy + re * cy
            return w / 2 + right / fw * w, h / 2 - fwd / fh * h

        for g in range(-200, 400, 10):  # world-fixed 10 m grid so motion is visible
            d.line([to_px(g, -200), to_px(g, 400)], fill=(90, 128, 70), width=1)
            d.line([to_px(-200, g), to_px(400, g)], fill=(90, 128, 70), width=1)
        for n, e in SYNTHETIC_VICTIMS:  # ~0.6 m x 1.7 m person
            corners = [
                to_px(n + dn, e + de)
                for dn, de in ((0.85, -0.3), (0.85, 0.3), (-0.85, 0.3), (-0.85, -0.3))
            ]
            d.polygon(corners, fill=(255, 110, 20))
        d.text(
            (8, 8), f"SIM alt {alt:.0f}m  hdg {math.degrees(t.yaw) % 360:.0f}", fill=(255, 255, 255)
        )
        buf = io.BytesIO()
        img.save(buf, format="JPEG", quality=self.quality)
        return buf.getvalue()

    def _loop(self) -> None:
        while True:
            ts = time.time()
            self._set(self._render(self.tel.at(ts)), ts)
            time.sleep(1.0 / self.fps)

    def start(self) -> None:
        threading.Thread(target=self._loop, daemon=True, name="synthetic-camera").start()


def make_camera(cfg, telemetry) -> CameraBase:
    if cfg.camera == "picamera":
        return PiCamera(cfg.width, cfg.height, cfg.fps, cfg.jpeg_quality)
    if cfg.camera == "opencv":
        return OpenCVCamera(cfg.camera_source, cfg.width, cfg.height, cfg.fps, cfg.jpeg_quality)
    return SyntheticCamera(
        telemetry, cfg.home_lat, cfg.home_lon, cfg.width, cfg.height, cfg.fps, cfg.jpeg_quality
    )
