"""Black-box recorder: a BOUNDED ring buffer of frames + telemetry on the Pi's MicroSD card.

Why record at all (the original design wrote nothing)? If Wi-Fi drops mid-flight, the ground
station misses frames. A 1 frame/second recording (~40 KB each, ~150 MB/hour) lets you replay the
whole flight afterwards. It is capped (oldest files deleted first), and every file is written
atomically (temp file + rename) so a power cut cannot leave a half-written, corrupt file.
"""

from __future__ import annotations

import json
import os
import threading
import time
from pathlib import Path


class BlackBoxRecorder:
    def __init__(self, camera, telemetry, root: Path, every_s: float, max_mb: int):
        self.cam, self.tel, self.every_s, self.max_bytes = (
            camera,
            telemetry,
            every_s,
            max_mb * 1024 * 1024,
        )
        self.dir = root / time.strftime("flight_%Y%m%d_%H%M%S")
        self._bytes = 0

    @staticmethod
    def _atomic_write(path: Path, data: bytes) -> None:
        tmp = path.with_suffix(path.suffix + ".tmp")
        with open(tmp, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)  # rename is atomic on Linux, macOS and Windows

    def _enforce_cap(self) -> None:
        root = self.dir.parent
        files = sorted(root.glob("flight_*/*"), key=lambda p: p.stat().st_mtime)
        total = sum(p.stat().st_size for p in files)
        while files and total > self.max_bytes:
            victim = files.pop(0)
            total -= victim.stat().st_size
            victim.unlink(missing_ok=True)

    def _loop(self) -> None:
        self.dir.mkdir(parents=True, exist_ok=True)
        last_id, n = 0, 0
        while True:
            time.sleep(self.every_s)
            frame = self.cam.latest()
            if frame is None or frame.frame_id == last_id:
                continue
            last_id = frame.frame_id
            tel = self.tel.at(frame.ts)
            if not tel.armed and tel.source != "mock":
                continue  # only record while the drone is armed (flying or about to)
            stem = f"{int(frame.ts * 1000)}"
            try:
                self._atomic_write(self.dir / f"{stem}.jpg", frame.jpeg)
                self._atomic_write(self.dir / f"{stem}.json", json.dumps(tel.to_dict()).encode())
                n += 1
                if n % 60 == 0:
                    self._enforce_cap()
            except OSError as exc:  # SD card full or failing must never crash the stream
                print(f"[recorder] write failed: {exc!r}")

    def start(self) -> None:
        if self.every_s > 0:
            threading.Thread(target=self._loop, daemon=True, name="recorder").start()
