"""Local-first storage with optional cloud mirror.

  LocalStore     SQLite file + image folders on the laptop. Always on.
                 Works offline (disaster zones!).
  SupabaseMirror Optional cloud copy of real flights (flight summary, people, best photo) in
                 Supabase (Postgres + Storage). Background thread, retries until online,
                 so a slow/absent internet connection never blocks detection.

What is kept:
  Real drone flights (SAR_MODE=drone)  everything: frames, people, detections, photos, event log.
  Simulation runs (SAR_MODE=simulation) only one row in `flights` with a summary (when, how long,
                 how many people found). The run's frames, people, photos and log are deleted
                 when it ends, and again on the next start in case it was killed.

Folder layout (inside SAR_DATA_DIR):
  sar.db                         SQLite database (flights, frames, incidents, detections)
  flights/<flight_id>/history/   sampled frames for the "flight history" timeline (bounded size)
  flights/<flight_id>/hits/      every frame that produced a detection (never auto-deleted)
"""

from __future__ import annotations

import json
import re
import shutil
import sqlite3
import threading
import time
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS flights (
  id TEXT PRIMARY KEY, started_at REAL NOT NULL, edge_url TEXT, notes TEXT,
  mode TEXT NOT NULL DEFAULT 'drone',                     -- drone | simulation
  ended_at REAL,                                          -- last summary update
  summary TEXT);                                          -- JSON: totals for the History list
CREATE TABLE IF NOT EXISTS frames (
  id INTEGER PRIMARY KEY AUTOINCREMENT, flight_id TEXT NOT NULL REFERENCES flights(id),
  frame_ts REAL NOT NULL, kind TEXT NOT NULL,             -- 'history' or 'hit'
  lat REAL, lon REAL, alt_rel_m REAL, yaw REAL, battery_v REAL,
  image_path TEXT, telemetry_json TEXT);
CREATE TABLE IF NOT EXISTS incidents (
  id INTEGER PRIMARY KEY AUTOINCREMENT, flight_id TEXT NOT NULL REFERENCES flights(id),
  first_seen REAL NOT NULL, last_seen REAL NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL,
  hits INTEGER NOT NULL DEFAULT 1, best_confidence REAL NOT NULL, best_image TEXT,
  verified INTEGER,                                       -- NULL unknown, 1 Gemini yes, 0 Gemini no
  description TEXT, status TEXT NOT NULL DEFAULT 'new',  -- new / confirmed / dismissed / rescued
  ai_confidence REAL,                                     -- cloud AI's own confidence, 0-1
  assessment TEXT);                                       -- JSON: what the cloud AI could see
CREATE TABLE IF NOT EXISTS detections (
  id INTEGER PRIMARY KEY AUTOINCREMENT, incident_id INTEGER NOT NULL REFERENCES incidents(id),
  frame_ts REAL NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL, confidence REAL NOT NULL,
  source TEXT NOT NULL, label TEXT, image_path TEXT,
  cx REAL, cy REAL, bw REAL, bh REAL, img_w INTEGER, img_h INTEGER);
CREATE INDEX IF NOT EXISTS idx_frames_flight ON frames(flight_id, frame_ts);
CREATE INDEX IF NOT EXISTS idx_incidents_flight ON incidents(flight_id);
"""


def _json(v) -> str | None:
    return json.dumps(v) if v is not None else None


FLIGHT_ID = re.compile(r"^F\d{8}-\d{6}(-\d+)?$")
SIM_MODES = {"simulation", "sim", "sitl"}


def is_simulation(mode: str | None) -> bool:
    return (mode or "").lower() in SIM_MODES


class LocalStore:
    def __init__(
        self, data_dir: Path, history_max_mb: int, mode: str = "drone", edge_url: str | None = None
    ):
        self.root = data_dir
        self.root.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(self.root / "sar.db", check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA)
        # Databases created by older versions lack the box columns: add them in place.
        have = {r[1] for r in self.db.execute("PRAGMA table_info(detections)")}
        for col, typ in (
            ("cx", "REAL"),
            ("cy", "REAL"),
            ("bw", "REAL"),
            ("bh", "REAL"),
            ("img_w", "INTEGER"),
            ("img_h", "INTEGER"),
        ):
            if col not in have:
                self.db.execute(f"ALTER TABLE detections ADD COLUMN {col} {typ}")
        have = {r[1] for r in self.db.execute("PRAGMA table_info(incidents)")}
        for col, typ in (("ai_confidence", "REAL"), ("assessment", "TEXT")):
            if col not in have:
                self.db.execute(f"ALTER TABLE incidents ADD COLUMN {col} {typ}")
        have = {r[1] for r in self.db.execute("PRAGMA table_info(flights)")}
        for col, typ in (
            ("mode", "TEXT NOT NULL DEFAULT 'drone'"),
            ("ended_at", "REAL"),
            ("summary", "TEXT"),
        ):
            if col not in have:
                self.db.execute(f"ALTER TABLE flights ADD COLUMN {col} {typ}")
        self.mode = "simulation" if is_simulation(mode) else "drone"
        self.lock = threading.Lock()
        self.history_max_bytes = history_max_mb * 1024 * 1024
        base = self.flight_id = time.strftime("F%Y%m%d-%H%M%S")
        with self.lock, self.db:
            n = 1
            while self.db.execute("SELECT 1 FROM flights WHERE id=?", (self.flight_id,)).fetchone():
                n += 1  # restarted within the same second: keep flights apart
                self.flight_id = f"{base}-{n}"
            self.db.execute(
                "INSERT INTO flights(id, started_at, edge_url, mode) VALUES (?, ?, ?, ?)",
                (self.flight_id, time.time(), edge_url, self.mode),
            )
        self._saved = 0
        # Simulation runs keep only their summary row. Clean up any earlier run that was killed
        # before it could tidy up after itself.
        for (fid,) in self.db.execute(
            "SELECT id FROM flights WHERE mode = 'simulation' AND id != ?", (self.flight_id,)
        ).fetchall():
            self.purge_details(fid)

    # ---------- flight summary + simulation clean-up ----------
    def update_summary(self, summary: dict) -> None:
        with self.lock, self.db:
            self.db.execute(
                "UPDATE flights SET ended_at = ?, summary = ? WHERE id = ?",
                (time.time(), json.dumps(summary), self.flight_id),
            )

    def purge_details(self, flight_id: str) -> None:
        """Delete a flight's frames, people, detections, photos and log; keep its summary row."""
        with self.lock, self.db:
            self.db.execute(
                "DELETE FROM detections WHERE incident_id IN"
                " (SELECT id FROM incidents WHERE flight_id = ?)",
                (flight_id,),
            )
            self.db.execute("DELETE FROM incidents WHERE flight_id = ?", (flight_id,))
            self.db.execute("DELETE FROM frames WHERE flight_id = ?", (flight_id,))
        if FLIGHT_ID.match(flight_id):
            shutil.rmtree(self.root / "flights" / flight_id, ignore_errors=True)

    def close(self, summary: dict | None = None) -> None:
        """End of this run: save the final summary; a simulation also drops its details."""
        if summary is not None:
            self.update_summary(summary)
        if self.mode == "simulation":
            self.purge_details(self.flight_id)

    def flight(self, flight_id: str | None = None) -> dict | None:
        """One row of flights(), by default the current one."""
        fid = flight_id or self.flight_id
        return next((f for f in self.flights() if f["id"] == fid), None)

    def incident(self, incident_id: int) -> dict | None:
        return next(
            (i for i in self.incidents(self.flight_id) if i["id"] == incident_id),
            None,
        )

    def events(self, flight_id: str, limit: int = 2000) -> list[dict]:
        """The stored event log of one flight (newest last). Empty for simulation runs."""
        if not FLIGHT_ID.match(flight_id):
            return []
        path = self.root / "flights" / flight_id / "events.jsonl"
        if not path.exists():
            return []
        out = []
        for line in path.read_text(encoding="utf-8", errors="ignore").splitlines()[-limit:]:
            try:
                out.append(json.loads(line))
            except ValueError:
                continue
        return out

    def _write_image(self, sub: str, ts: float, jpeg: bytes) -> str:
        folder = self.root / "flights" / self.flight_id / sub
        folder.mkdir(parents=True, exist_ok=True)
        path = folder / f"{int(ts * 1000)}.jpg"
        tmp = path.with_suffix(".tmp")
        tmp.write_bytes(jpeg)
        tmp.replace(path)  # atomic
        return path.relative_to(self.root).as_posix()  # forward slashes on Windows too

    def save_frame(self, kind: str, ts: float, tel: dict, jpeg: bytes) -> str:
        rel = self._write_image("history" if kind == "history" else "hits", ts, jpeg)
        with self.lock, self.db:
            self.db.execute(
                "INSERT INTO frames(flight_id, frame_ts, kind, lat, lon, alt_rel_m, yaw, battery_v,"
                " image_path, telemetry_json)"
                " VALUES (?,?,?,?,?,?,?,?,?,?)",
                (
                    self.flight_id,
                    ts,
                    kind,
                    tel.get("lat"),
                    tel.get("lon"),
                    tel.get("alt_rel_m"),
                    tel.get("yaw"),
                    tel.get("battery_v"),
                    rel,
                    json.dumps(tel),
                ),
            )
        self._saved += 1
        if kind == "history" and self._saved % 50 == 0:
            self._prune_history()
        return rel

    def _prune_history(self) -> None:
        """Keep history folders under the cap. Hit images are never pruned."""
        files = sorted(
            (self.root / "flights").glob("*/history/*.jpg"), key=lambda p: p.stat().st_mtime
        )
        total = sum(p.stat().st_size for p in files)
        while files and total > self.history_max_bytes:
            p = files.pop(0)
            total -= p.stat().st_size
            p.unlink(missing_ok=True)
            with self.lock, self.db:
                self.db.execute(
                    "UPDATE frames SET image_path = NULL WHERE image_path = ?",
                    (p.relative_to(self.root).as_posix(),),
                )

    def incidents(self, flight_id: str | None = None) -> list[dict]:
        with self.lock:
            rows = self.db.execute(
                "SELECT * FROM incidents WHERE flight_id = ? ORDER BY first_seen DESC",
                (flight_id or self.flight_id,),
            ).fetchall()
        out = []
        for r in rows:
            d = dict(r)
            try:
                d["assessment"] = json.loads(d["assessment"]) if d.get("assessment") else None
            except ValueError:
                d["assessment"] = None
            out.append(d)
        return out

    def flights(self) -> list[dict]:
        with self.lock:
            rows = self.db.execute(
                "SELECT f.*, (SELECT COUNT(*) FROM incidents i WHERE i.flight_id = f.id)"
                " AS incident_count "
                "FROM flights f ORDER BY started_at DESC LIMIT 200"
            ).fetchall()
        out = []
        for r in rows:
            d = dict(r)
            try:
                d["summary"] = json.loads(d["summary"]) if d.get("summary") else None
            except ValueError:
                d["summary"] = None
            d["current"] = d["id"] == self.flight_id
            # details are kept for real flights, and for the simulation that is running now
            d["details_kept"] = d["mode"] != "simulation" or d["current"]
            out.append(d)
        return out

    def history(self, flight_id: str | None = None, limit: int = 500) -> list[dict]:
        with self.lock:
            rows = self.db.execute(
                "SELECT frame_ts, kind, lat, lon, alt_rel_m, battery_v, image_path FROM frames "
                "WHERE flight_id = ? ORDER BY frame_ts DESC LIMIT ?",
                (flight_id or self.flight_id, limit),
            ).fetchall()
        return [dict(r) for r in rows]

    def upsert_incident(self, inc: dict) -> int:
        with self.lock, self.db:
            if inc.get("id"):
                self.db.execute(
                    "UPDATE incidents SET last_seen=?, lat=?, lon=?, hits=?, best_confidence=?,"
                    " best_image=?, verified=?, description=?, ai_confidence=?, assessment=?"
                    " WHERE id=?",
                    (
                        inc["last_seen"],
                        inc["lat"],
                        inc["lon"],
                        inc["hits"],
                        inc["best_confidence"],
                        inc["best_image"],
                        inc.get("verified"),
                        inc.get("description"),
                        inc.get("ai_confidence"),
                        _json(inc.get("assessment")),
                        inc["id"],
                    ),
                )
                return inc["id"]
            cur = self.db.execute(
                "INSERT INTO incidents(flight_id, first_seen, last_seen, lat, lon, hits,"
                " best_confidence, best_image, verified, description, ai_confidence, assessment)"
                " VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                (
                    self.flight_id,
                    inc["first_seen"],
                    inc["last_seen"],
                    inc["lat"],
                    inc["lon"],
                    inc["hits"],
                    inc["best_confidence"],
                    inc["best_image"],
                    inc.get("verified"),
                    inc.get("description"),
                    inc.get("ai_confidence"),
                    _json(inc.get("assessment")),
                ),
            )
            return cur.lastrowid

    def set_status(self, incident_id: int, status: str) -> None:
        with self.lock, self.db:
            self.db.execute("UPDATE incidents SET status=? WHERE id=?", (status, incident_id))

    def add_detection(
        self,
        incident_id: int,
        ts: float,
        lat: float,
        lon: float,
        det,
        image_path: str,
        size: tuple[int, int] | None = None,
    ) -> None:
        w, h = size or (None, None)
        with self.lock, self.db:
            self.db.execute(
                "INSERT INTO detections(incident_id, frame_ts, lat, lon, confidence, source,"
                " label, image_path, cx, cy, bw, bh, img_w, img_h)"
                " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (
                    incident_id,
                    ts,
                    lat,
                    lon,
                    det.confidence,
                    det.source,
                    det.label,
                    image_path,
                    det.cx,
                    det.cy,
                    det.w,
                    det.h,
                    w,
                    h,
                ),
            )

    def snapshots(
        self, flight_id: str | None = None, min_conf: float = 0.0, limit: int = 200
    ) -> list[dict]:
        """Every detection with its image, box and confidence, newest first (the hit history)."""
        with self.lock:
            rows = self.db.execute(
                "SELECT d.id, d.incident_id, d.frame_ts, d.lat, d.lon, d.confidence, d.source,"
                " d.label, d.image_path, d.cx, d.cy, d.bw, d.bh, d.img_w, d.img_h,"
                " i.status, i.verified, i.description FROM detections d"
                " JOIN incidents i ON i.id = d.incident_id"
                " WHERE i.flight_id = ? AND d.confidence >= ?"
                " ORDER BY d.frame_ts DESC LIMIT ?",
                (flight_id or self.flight_id, min_conf, limit),
            ).fetchall()
        return [dict(r) for r in rows]

    def disk_bytes(self) -> int:
        folder = self.root / "flights" / self.flight_id
        return sum(p.stat().st_size for p in folder.rglob("*.jpg")) if folder.exists() else 0

    @property
    def events_path(self) -> Path:
        return self.root / "flights" / self.flight_id / "events.jsonl"


class SupabaseMirror:
    """Cloud copy of REAL drone flights in Supabase (Postgres + Storage), over plain HTTPS.

    The laptop's SQLite stays the source of truth: detection never waits for the internet.
    Every change goes into a "pending" list (only the newest version of each row is kept) and a
    background thread uploads it. With no internet the list simply waits and is retried every
    RETRY_S seconds, so a flight flown offline is uploaded once the laptop is online again.
    `backfill()` (run at start) re-sends every stored real flight, which also covers flights
    recorded while the cloud copy was off. Simulation runs are never uploaded.
    """

    RETRY_S = 15

    def __init__(
        self, url: str, key: str, bucket: str, local_root: Path, session=None, start: bool = True
    ):
        self.url, self.bucket, self.root = url.rstrip("/"), bucket, local_root
        self.headers = {"apikey": key, "Authorization": f"Bearer {key}"}
        self.session = session
        self.pending: dict[tuple[str, str], dict] = {}
        self.lock = threading.Lock()
        self.wake = threading.Event()
        self.uploaded: set[str] = set()  # images already in the bucket
        self.status = {"on": True, "pending": 0, "synced": 0, "last_ok": None, "last_error": None}
        if start:
            threading.Thread(target=self._loop, daemon=True, name="supabase").start()

    # ---------- what to upload ----------
    def _put(self, table: str, key: str, row: dict) -> None:
        with self.lock:
            self.pending[(table, key)] = row
            self.status["pending"] = len(self.pending)
        self.wake.set()

    def push_flight(self, f: dict) -> None:
        if is_simulation(f.get("mode")):
            return
        self._put(
            "flights",
            f["id"],
            {
                "id": f["id"],
                "mode": f.get("mode") or "drone",
                "started_at": f["started_at"],
                "ended_at": f.get("ended_at"),
                "edge_url": f.get("edge_url"),
                "summary": f.get("summary"),
            },
        )

    def push_incident(self, flight_id: str, local_id: int, inc: dict) -> None:
        self._put(
            "incidents",
            f"{flight_id}#{local_id}",
            {
                "flight_id": flight_id,
                "local_id": local_id,
                "lat": inc["lat"],
                "lon": inc["lon"],
                "hits": inc["hits"],
                "best_confidence": inc["best_confidence"],
                "_image": inc.get("best_image"),
                "verified": None if inc.get("verified") is None else bool(inc["verified"]),
                "ai_confidence": inc.get("ai_confidence"),
                "assessment": inc.get("assessment"),
                "description": inc.get("description"),
                "status": inc.get("status") or "new",
                "first_seen": inc["first_seen"],
                "last_seen": inc["last_seen"],
            },
        )

    def backfill(self, store: LocalStore) -> int:
        """Queue every stored real flight and its people (uploads are upserts: safe to repeat)."""
        n = 0
        for f in store.flights():
            if is_simulation(f["mode"]):
                continue
            self.push_flight(f)
            for inc in store.incidents(f["id"]):
                self.push_incident(f["id"], inc["id"], inc)
                n += 1
        return n

    # ---------- uploading ----------
    def _http(self):
        if self.session is None:
            import requests

            self.session = requests.Session()
        return self.session

    def _send(self, table: str, row: dict) -> None:
        http = self._http()
        row = dict(row)
        if table == "incidents":
            img = row.pop("_image", None)
            row["image_path"] = None
            if img:
                path = f"{row['flight_id']}/{Path(img).name}"
                if path not in self.uploaded and (self.root / img).exists():
                    with open(self.root / img, "rb") as f:
                        http.post(
                            f"{self.url}/storage/v1/object/{self.bucket}/{path}",
                            data=f.read(),
                            headers={
                                **self.headers,
                                "Content-Type": "image/jpeg",
                                "x-upsert": "true",
                            },
                            timeout=20,
                        ).raise_for_status()
                    self.uploaded.add(path)
                row["image_path"] = path
            conflict = "flight_id,local_id"
        else:
            conflict = "id"
        http.post(
            f"{self.url}/rest/v1/{table}?on_conflict={conflict}",
            json=row,
            headers={**self.headers, "Prefer": "resolution=merge-duplicates,return=minimal"},
            timeout=20,
        ).raise_for_status()

    def sync_once(self) -> bool:
        """Upload everything pending (flights first). False if something failed (kept for later)."""
        with self.lock:
            items = sorted(self.pending.items(), key=lambda kv: kv[0][0] != "flights")
        for key, row in items:
            try:
                self._send(key[0], row)
            except Exception as exc:
                reason = "no connection" if "onnect" in type(exc).__name__ else str(exc)[:120]
                self.status["last_error"] = f"{time.strftime('%H:%M:%S')} {reason}"
                return False
            with self.lock:
                if self.pending.get(key) is row:  # unchanged while uploading
                    del self.pending[key]
                self.status["pending"] = len(self.pending)
            self.status["synced"] += 1
            self.status["last_ok"] = time.time()
        return True

    def flush(self, timeout: float = 10.0) -> bool:
        """Try to upload what is left, e.g. just before the ground station stops."""
        end = time.time() + timeout
        while self.pending and time.time() < end:
            if not self.sync_once():
                time.sleep(1)
        return not self.pending

    def _loop(self) -> None:
        while True:
            self.wake.wait(timeout=self.RETRY_S)
            self.wake.clear()
            if self.pending and not self.sync_once():
                print(f"[supabase] offline or refused, will retry: {self.status['last_error']}")
                time.sleep(self.RETRY_S)
