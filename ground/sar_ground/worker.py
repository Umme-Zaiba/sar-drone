"""The analysis loop that runs on the laptop.

Every 1/poll_hz seconds:
  1. GET /snapshot from the Pi  -> JPEG + telemetry captured at the same instant
  2. safety/quality gates       -> skip if telemetry is stale, GPS bad, too low, or tilted too much
  3. local detector             -> candidate people (pixel positions + confidence)
  4. geolocation                -> GPS position of each candidate
  5. incident clustering        -> same person seen again (within 15 m) updates ONE incident
  6. optional cloud AI check    -> only for new incidents, rate-limited and budget-capped
  7. store + alert              -> SQLite (+ Supabase), Telegram for new incidents

Every step writes a structured event (events.EventLog) and updates the flight analytics.
"""

from __future__ import annotations

import io
import json
import math
import threading
import time

from .events import Analytics, EventLog
from .geolocation import CameraModel, geolocate, haversine_m


class Worker:
    def __init__(self, cfg, store, detector, verifier=None, alerter=None, mirror=None, log=None):
        self.cfg, self.store, self.detector, self.verifier = (
            cfg,
            store,
            detector,
            verifier,
        )
        self.alerter, self.mirror = alerter, mirror
        self.log = log or EventLog(store.events_path)
        self.stats = Analytics()
        self.state = {
            "link": "starting",
            "telemetry": {},
            "last_error": None,
            "frames_analysed": 0,
            "skipped": {},
            "track": [],
        }
        self.open_incidents: list[dict] = []
        self._last_history = 0.0
        self._last_frame_id = None
        self._down_since: float | None = None
        self._last_skip_logged: dict[str, float] = {}
        self._last_mode = None
        self._connections = 0
        self._battery: list[float] = []  # first and latest battery voltage
        self._max_alt = 0.0
        self._last_summary = 0.0
        self._last_cloud = 0.0
        self.log.add(
            "info",
            "link",
            "ground station started",
            edge=cfg.edge_url,
            mode=cfg.mode,
            detector=cfg.detector,
            verifier=cfg.verifier,
            flight=store.flight_id,
        )

    # ---------- helpers ----------
    def _skip(self, reason: str, **data) -> None:
        self.state["skipped"][reason] = self.state["skipped"].get(reason, 0) + 1
        self.stats.skip(reason)
        # one log line per reason every 5 s, so a long outage doesn't flood the log
        now = time.time()
        if now - self._last_skip_logged.get(reason, 0) >= 5:
            self._last_skip_logged[reason] = now
            count = self.state["skipped"][reason]
            self.log.add("warn", "gate", f"frame skipped: {reason}", total=count, **data)

    def _link_up(self) -> None:
        if self.state["link"] != "ok":
            if self._down_since is not None:
                down = time.time() - self._down_since
                self.stats.count("link_down_s", down)
                self.log.add("info", "link", "link restored", down_s=round(down, 1))
            else:
                self.log.add("info", "link", "connected to drone", edge=self.cfg.edge_url)
            self._connections += 1
            self._down_since = None
        self.state["link"] = "ok"

    def _link_down(self, err: str) -> None:
        if self.state["link"] == "ok" or self.state["link"] == "starting":
            self._down_since = time.time()
            self.log.add("error", "link", "cannot reach drone", error=err[:160])
        self.state.update(link="down", last_error=err[:200])

    def _bug(self, exc: Exception) -> None:
        import traceback

        where = traceback.extract_tb(exc.__traceback__)[-1]
        now = time.time()
        if now - self._last_skip_logged.get("_bug", 0) >= 5:
            self._last_skip_logged["_bug"] = now
            self.log.add(
                "error",
                "worker",
                "processing failed (software bug)",
                error=repr(exc)[:200],
                at=f"{where.filename.rsplit('/', 1)[-1]}:{where.lineno}",
            )
        self.state["last_error"] = repr(exc)[:200]

    # ---------- one frame ----------
    def step(self, session) -> None:
        t0 = time.time()
        r = session.get(f"{self.cfg.edge_url}/snapshot", timeout=2.0)
        r.raise_for_status()
        self.stats.fetch((time.time() - t0) * 1000)
        self.stats.count("polled")
        jpeg, tel = r.content, json.loads(r.headers["X-Telemetry"])
        frame_ts, frame_id = float(r.headers["X-Frame-Ts"]), r.headers["X-Frame-Id"]
        self._link_up()
        self.state.update(telemetry=tel, last_error=None)
        if tel.get("battery_v"):
            self._battery = [
                self._battery[0] if self._battery else tel["battery_v"],
                tel["battery_v"],
            ]
        if tel.get("alt_rel_m") is not None:
            self._max_alt = max(self._max_alt, float(tel["alt_rel_m"]))
        if tel.get("mode") != self._last_mode:
            self.log.add(
                "info",
                "telemetry",
                f"flight mode {tel.get('mode')}",
                battery_v=tel.get("battery_v"),
                armed=tel.get("armed"),
            )
            self._last_mode = tel.get("mode")
        if frame_id == self._last_frame_id:
            return self._skip("duplicate frame")
        self._last_frame_id = frame_id
        if tel.get("lat") is not None:
            self.state["track"] = (self.state["track"] + [[tel["lat"], tel["lon"]]])[-600:]

        # --- history (sampled flight recording on the laptop, bounded) ---
        if (
            self.cfg.history_every_s > 0
            and frame_ts - self._last_history >= self.cfg.history_every_s
        ):
            path = self.store.save_frame("history", frame_ts, tel, jpeg)
            self._last_history = frame_ts
            self.stats.count("history_frames")
            self.stats.count("bytes_saved", len(jpeg))
            self.log.add(
                "debug",
                "storage",
                "history frame saved",
                path=path,
                kb=len(jpeg) // 1024,
            )

        # --- quality gates: a wrong GPS pin is worse than no pin ---
        age = abs(frame_ts - tel.get("ts", 0))
        if age > self.cfg.max_telemetry_age_s:  # telemetry not from the shutter moment
            return self._skip("stale telemetry", age_s=round(age, 2))
        if tel.get("lat") is None or tel.get("gps_fix", 0) < 3:
            return self._skip("no 3D GPS fix", gps_fix=tel.get("gps_fix"))
        if (tel.get("alt_rel_m") or 0) < self.cfg.min_alt_m:
            return self._skip("too low", alt_m=tel.get("alt_rel_m"))
        tilt = math.degrees(max(abs(tel["roll"]), abs(tel["pitch"])))
        if tilt > self.cfg.max_tilt_deg:
            return self._skip("tilted too far", tilt_deg=round(tilt, 1))

        t1 = time.time()
        raw = self.detector.detect(jpeg)
        dets = [d for d in raw if d.confidence >= self.cfg.min_confidence]
        self.state["frames_analysed"] += 1
        self.stats.count("analysed")
        for d in raw:
            if d.confidence < self.cfg.min_confidence:
                self.log.add(
                    "debug",
                    "detector",
                    "candidate below threshold",
                    confidence=round(d.confidence, 3),
                    threshold=self.cfg.min_confidence,
                )
        if not dets:
            return

        from PIL import Image

        w, h = Image.open(io.BytesIO(jpeg)).size
        cam = CameraModel(w, h, self.cfg.hfov_deg, self.cfg.vfov_deg, self.cfg.cam_rotation_deg)
        hit_path = self.store.save_frame("hit", frame_ts, tel, jpeg)
        self.stats.count("hit_frames")
        self.stats.count("bytes_saved", len(jpeg))
        self.log.add("debug", "storage", "hit frame saved", path=hit_path, people=len(dets))
        for det in dets:
            self.stats.confidence(det.confidence)
            try:
                lat, lon = geolocate(det.cx, det.cy, cam, tel)
            except ValueError:
                self._skip("ray misses ground")
                continue
            self.log.add(
                "info",
                "detector",
                "person detected",
                confidence=round(det.confidence, 3),
                label=det.label,
                source=det.source,
                pixel=[round(det.cx), round(det.cy)],
                lat=round(lat, 7),
                lon=round(lon, 7),
                ms=round((time.time() - t1) * 1000),
            )
            self._handle(det, lat, lon, frame_ts, jpeg, hit_path, (w, h))

    def _handle(self, det, lat, lon, ts, jpeg, img_path, size=None) -> None:
        near = [
            i
            for i in self.open_incidents
            if haversine_m(lat, lon, i["lat"], i["lon"]) <= self.cfg.incident_radius_m
        ]
        if near:  # same person again: refine position (running average) instead of a new alert
            inc = near[0]
            moved = haversine_m(lat, lon, inc["lat"], inc["lon"])
            inc["lat"] = (inc["lat"] * inc["hits"] + lat) / (inc["hits"] + 1)
            inc["lon"] = (inc["lon"] * inc["hits"] + lon) / (inc["hits"] + 1)
            inc["hits"] += 1
            inc["last_seen"] = ts
            if det.confidence > inc["best_confidence"]:
                inc["best_confidence"], inc["best_image"] = det.confidence, img_path
            self.store.upsert_incident(inc)
            self.store.add_detection(inc["id"], ts, lat, lon, det, img_path, size)
            self.log.add(
                "debug",
                "incident",
                f"incident #{inc['id']} seen again",
                sightings=inc["hits"],
                offset_m=round(moved, 1),
            )
            return
        inc = {
            "first_seen": ts,
            "last_seen": ts,
            "lat": lat,
            "lon": lon,
            "hits": 1,
            "best_confidence": det.confidence,
            "best_image": img_path,
            "verified": None,
            "description": f"{det.label} ({det.source})",
            "ai_confidence": None,
            "assessment": None,
        }
        if self.verifier:
            v = self.verifier.verify(jpeg)
            self.stats.count("ai_calls", 1 if v is not None else 0)
            if v is not None:
                inc["verified"] = 1 if v.get("person_present") else 0
                inc["description"] = v.get("description") or inc["description"]
                inc["ai_confidence"] = v.get("confidence")
                inc["assessment"] = v.get("assessment")
                self.log.add(
                    "info",
                    "ai",
                    "cloud check answered",
                    provider=self.cfg.verifier,
                    person_present=v.get("person_present"),
                    confidence=v.get("confidence"),
                    assessment=v.get("assessment"),
                    spent_inr=round(self.verifier.budget.spent(), 2),
                )
            else:
                self.log.add(
                    "warn",
                    "ai",
                    "cloud check skipped",
                    reason=self.verifier.last_status,
                )
        inc["id"] = self.store.upsert_incident(inc)
        self.store.add_detection(inc["id"], ts, lat, lon, det, img_path, size)
        self.open_incidents.append(inc)
        self.stats.count("incidents")
        self.log.add(
            "alert",
            "incident",
            f"NEW incident #{inc['id']}",
            lat=round(lat, 7),
            lon=round(lon, 7),
            confidence=round(det.confidence, 3),
            verified=inc["verified"],
            image=img_path,
        )
        if self.alerter and inc["verified"] != 0:
            self.alerter.send(inc, jpeg)
            self.stats.count("alerts")
            self.log.add("info", "alert", "Telegram alert sent", incident=inc["id"])
        if self.mirror and self.store.mode != "simulation":
            self.mirror.push_incident(self.store.flight_id, inc["id"], inc)

    def analytics(self) -> dict:
        a = self.stats.snapshot(self.store.incidents())
        a["totals"]["ai_spent_inr"] = (
            round(self.verifier.budget.spent(), 2) if self.verifier else 0.0
        )
        return a

    def summary(self) -> dict:
        """Totals for the History list. Saved every 5 s, so a crash loses at most 5 s."""
        inc = self.store.incidents()
        false = [i for i in inc if i.get("verified") == 0 or i["status"] == "dismissed"]
        t = self.stats.snapshot(inc)
        tot = t["totals"]
        return {
            "duration_s": t["elapsed_s"],
            "people_found": len(inc) - len(false),
            "confirmed": sum(1 for i in inc if i["status"] == "confirmed"),
            "rescued": sum(1 for i in inc if i["status"] == "rescued"),
            "false_alarms": len(false),
            "need_action": sum(1 for i in inc if i["status"] == "new" and i not in false),
            "frames_analysed": tot["analysed"],
            "detections": tot["detections"],
            "ai_calls": tot["ai_calls"],
            "alerts": tot["alerts"],
            "connections": self._connections,
            "link_up_pct": tot["link_up_pct"],
            "battery_start_v": self._battery[0] if self._battery else None,
            "battery_end_v": self._battery[-1] if self._battery else None,
            "max_alt_m": round(self._max_alt, 1),
            "best_confidence": max((i["best_confidence"] for i in inc), default=None),
            "detector": self.cfg.detector,
            "verifier": self.cfg.verifier,
        }

    def _save_summary(self) -> None:
        if time.time() - self._last_summary >= 5:
            self._last_summary = time.time()
            try:
                self.store.update_summary(self.summary())
                # cloud copy of the flight row every 30 s (people are sent as they change)
                if self.mirror and time.time() - self._last_cloud >= 30:
                    self._last_cloud = time.time()
                    self.mirror.push_flight(self.store.flight())
            except Exception as exc:
                self._bug(exc)

    def run_forever(self) -> None:
        import requests

        session = requests.Session()
        period = 1.0 / self.cfg.poll_hz
        while True:
            t0 = time.time()
            try:
                self.step(session)
            except (requests.RequestException, KeyError, ValueError) as exc:
                # Wi-Fi drop, Pi rebooting, or a reply without frame/telemetry headers
                self._link_down(repr(exc))
            except Exception as exc:  # a bug in our own processing: say so, keep running
                self._bug(exc)
            self._save_summary()
            time.sleep(max(0.0, period - (time.time() - t0)))

    def start(self) -> None:
        threading.Thread(target=self.run_forever, daemon=True, name="worker").start()
