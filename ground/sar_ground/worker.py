"""The analysis loop that runs on the laptop.

Every 1/poll_hz seconds:
  1. GET /snapshot from the Pi  -> JPEG + telemetry captured at the same instant
  2. safety/quality gates       -> skip if telemetry is stale, GPS bad, too low, or tilted too much
  3. local detector             -> candidate people (pixel positions)
  4. geolocation                -> GPS position of each candidate
  5. incident clustering        -> same person seen again (within 15 m) updates ONE incident
  6. optional Gemini check      -> only for new incidents, rate-limited
  7. store + alert              -> SQLite (+ Supabase), Telegram for new incidents
"""

from __future__ import annotations

import json
import math
import threading
import time

from .geolocation import CameraModel, geolocate, haversine_m


class Worker:
    def __init__(self, cfg, store, detector, verifier=None, alerter=None, mirror=None):
        self.cfg, self.store, self.detector, self.verifier = cfg, store, detector, verifier
        self.alerter, self.mirror = alerter, mirror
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

    def _skip(self, reason: str) -> None:
        self.state["skipped"][reason] = self.state["skipped"].get(reason, 0) + 1

    def step(self, session) -> None:
        r = session.get(f"{self.cfg.edge_url}/snapshot", timeout=2.0)
        r.raise_for_status()
        jpeg, tel = r.content, json.loads(r.headers["X-Telemetry"])
        frame_ts, frame_id = float(r.headers["X-Frame-Ts"]), r.headers["X-Frame-Id"]
        self.state.update(link="ok", telemetry=tel, last_error=None)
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
            self.store.save_frame("history", frame_ts, tel, jpeg)
            self._last_history = frame_ts

        # --- quality gates: a wrong GPS pin is worse than no pin ---
        if (
            abs(frame_ts - tel.get("ts", 0)) > self.cfg.max_telemetry_age_s
        ):  # telemetry not from the shutter moment
            return self._skip("stale telemetry")
        if tel.get("lat") is None or tel.get("gps_fix", 0) < 3:
            return self._skip("no 3D GPS fix")
        if (tel.get("alt_rel_m") or 0) < self.cfg.min_alt_m:
            return self._skip("too low")
        if max(abs(tel["roll"]), abs(tel["pitch"])) > math.radians(self.cfg.max_tilt_deg):
            return self._skip("tilted too far")

        dets = [d for d in self.detector.detect(jpeg) if d.confidence >= self.cfg.min_confidence]
        self.state["frames_analysed"] += 1
        if not dets:
            return

        import io

        from PIL import Image

        w, h = Image.open(io.BytesIO(jpeg)).size
        cam = CameraModel(w, h, self.cfg.hfov_deg, self.cfg.vfov_deg, self.cfg.cam_rotation_deg)
        hit_path = self.store.save_frame("hit", frame_ts, tel, jpeg)
        for det in dets:
            try:
                lat, lon = geolocate(det.cx, det.cy, cam, tel)
            except ValueError:
                self._skip("ray misses ground")
                continue
            self._handle(det, lat, lon, frame_ts, jpeg, hit_path)

    def _handle(self, det, lat, lon, ts, jpeg, img_path) -> None:
        near = [
            i
            for i in self.open_incidents
            if haversine_m(lat, lon, i["lat"], i["lon"]) <= self.cfg.incident_radius_m
        ]
        if near:  # same person again: refine position (running average) instead of a new alert
            inc = near[0]
            inc["lat"] = (inc["lat"] * inc["hits"] + lat) / (inc["hits"] + 1)
            inc["lon"] = (inc["lon"] * inc["hits"] + lon) / (inc["hits"] + 1)
            inc["hits"] += 1
            inc["last_seen"] = ts
            if det.confidence > inc["best_confidence"]:
                inc["best_confidence"], inc["best_image"] = det.confidence, img_path
            self.store.upsert_incident(inc)
            self.store.add_detection(inc["id"], ts, lat, lon, det, img_path)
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
        }
        if self.verifier:
            v = self.verifier.verify(jpeg)
            if v is not None:
                inc["verified"] = 1 if v.get("person_present") else 0
                inc["description"] = v.get("description") or inc["description"]
        inc["id"] = self.store.upsert_incident(inc)
        self.store.add_detection(inc["id"], ts, lat, lon, det, img_path)
        self.open_incidents.append(inc)
        print(
            f"[ALERT] incident #{inc['id']} at {lat:.6f},{lon:.6f} "
            f"conf={det.confidence:.2f} verified={inc['verified']}"
        )
        if self.alerter and inc["verified"] != 0:
            self.alerter.send(inc, jpeg)
        if self.mirror:
            self.mirror.push_incident(self.store.flight_id, inc["id"], inc)

    def run_forever(self) -> None:
        import requests

        session = requests.Session()
        period = 1.0 / self.cfg.poll_hz
        while True:
            t0 = time.time()
            try:
                self.step(session)
            except Exception as exc:  # Wi-Fi drop, Pi rebooting, bad frame: log and keep going
                self.state.update(link="down", last_error=repr(exc)[:200])
            time.sleep(max(0.0, period - (time.time() - t0)))

    def start(self) -> None:
        threading.Thread(target=self.run_forever, daemon=True, name="worker").start()
