"""Structured event log + flight analytics for the ground station.

EventLog   every step of the pipeline writes one event: when, how serious, which part of the
           software, what happened, and the numbers behind it. Kept in memory (last 5,000) for
           the dashboard and appended to flights/<id>/events.jsonl so a flight can be audited later.
Analytics  counters and 10-second buckets the dashboard turns into charts.

Event shape (also used by the browser simulation, so both dashboards look the same):
  {"seq": 17, "ts": 1765000000.12, "level": "info", "source": "detector",
   "event": "person detected", "data": {"confidence": 0.82, ...}}

Levels: debug (routine), info, warn (something skipped or degraded), error, alert (new person).
Sources: link, telemetry, gate, detector, geo, incident, ai, storage, alert.
"""

from __future__ import annotations

import json
import threading
import time
from collections import deque
from pathlib import Path

LEVELS = ("debug", "info", "warn", "error", "alert")
BUCKET_S = 10
CONF_BINS = [round(0.5 + 0.05 * i, 2) for i in range(11)]  # 0.50, 0.55 ... 1.00


class EventLog:
    def __init__(self, path: Path | None = None, keep: int = 5000):
        self.path = path
        self.items: deque[dict] = deque(maxlen=keep)
        self.seq = 0
        self.lock = threading.Lock()
        if path:
            path.parent.mkdir(parents=True, exist_ok=True)

    def add(self, level: str, source: str, event: str, /, **data) -> dict:
        assert level in LEVELS, level
        with self.lock:
            self.seq += 1
            item = {
                "seq": self.seq,
                "ts": round(time.time(), 3),
                "level": level,
                "source": source,
                "event": event,
                "data": data,
            }
            self.items.append(item)
            if self.path:
                with self.path.open("a", encoding="utf-8") as f:
                    f.write(json.dumps(item) + "\n")
        return item

    def since(self, after: int = 0, limit: int = 500) -> list[dict]:
        with self.lock:
            return [e for e in self.items if e["seq"] > after][-limit:]


class Analytics:
    """Running totals for one flight. All methods are cheap; called from the worker thread."""

    def __init__(self):
        self.lock = threading.Lock()
        self.started = time.time()
        self.totals = {
            "polled": 0,
            "analysed": 0,
            "skipped": 0,
            "detections": 0,
            "incidents": 0,
            "ai_calls": 0,
            "alerts": 0,
            "history_frames": 0,
            "hit_frames": 0,
            "bytes_saved": 0,
            "link_down_s": 0.0,
        }
        self.skip_reasons: dict[str, int] = {}
        self.conf_counts = [0] * (len(CONF_BINS) - 1)
        self.buckets: dict[int, dict] = {}
        self.fetch_ms: deque[float] = deque(maxlen=200)

    def _bucket(self) -> dict:
        key = int(time.time() // BUCKET_S * BUCKET_S)
        b = self.buckets.get(key)
        if b is None:
            b = self.buckets[key] = {"t": key, "analysed": 0, "skipped": 0, "detections": 0}
            for old in sorted(self.buckets)[:-60]:  # keep the last 10 minutes
                del self.buckets[old]
        return b

    def count(self, key: str, n: float = 1) -> None:
        with self.lock:
            self.totals[key] += n
            if key in ("analysed", "skipped", "detections"):
                self._bucket()[key] += n

    def skip(self, reason: str) -> None:
        with self.lock:
            self.skip_reasons[reason] = self.skip_reasons.get(reason, 0) + 1
        self.count("skipped")

    def confidence(self, c: float) -> None:
        with self.lock:
            for i in range(len(self.conf_counts)):
                if c < CONF_BINS[i + 1] or i == len(self.conf_counts) - 1:
                    if c >= CONF_BINS[i]:
                        self.conf_counts[i] += 1
                    break
        self.count("detections")

    def fetch(self, ms: float) -> None:
        with self.lock:
            self.fetch_ms.append(ms)

    def snapshot(self, incidents: list[dict] | None = None) -> dict:
        with self.lock:
            elapsed = max(1.0, time.time() - self.started)
            by_status: dict[str, int] = {}
            for i in incidents or []:
                by_status[i["status"]] = by_status.get(i["status"], 0) + 1
            fm = sorted(self.fetch_ms)
            return {
                "elapsed_s": round(elapsed, 1),
                "totals": {
                    **self.totals,
                    "link_up_pct": round(100 * (1 - self.totals["link_down_s"] / elapsed), 1),
                    "fetch_ms_p50": round(fm[len(fm) // 2], 1) if fm else None,
                },
                "skip_reasons": dict(self.skip_reasons),
                "confidence_bins": [
                    {"lo": CONF_BINS[i], "hi": CONF_BINS[i + 1], "count": n}
                    for i, n in enumerate(self.conf_counts)
                ],
                "timeline": [self.buckets[k] for k in sorted(self.buckets)],
                "incidents_by_status": by_status,
            }
