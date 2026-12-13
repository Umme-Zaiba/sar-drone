"""Event log, analytics, snapshot history and the docs-site CORS rules."""

import asyncio
import io
import json
import sqlite3
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "ground"))
from sar_ground.config import GroundConfig  # noqa: E402
from sar_ground.detectors import Detection  # noqa: E402
from sar_ground.events import Analytics, EventLog  # noqa: E402
from sar_ground.storage import LocalStore  # noqa: E402
from sar_ground.worker import Worker  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]


def test_event_log_keeps_order_and_writes_jsonl(tmp_path):
    log = EventLog(tmp_path / "f" / "events.jsonl", keep=3)
    for i in range(5):
        log.add("info", "detector", "person detected", source="color", n=i)  # 'source' as data
    assert [e["data"]["n"] for e in log.since(0)] == [2, 3, 4]  # memory keeps the newest 3
    assert [e["seq"] for e in log.since(4)] == [5]
    lines = (tmp_path / "f" / "events.jsonl").read_text().splitlines()
    assert len(lines) == 5 and json.loads(lines[0])["data"]["source"] == "color"


def test_analytics_bins_and_totals():
    a = Analytics()
    for c in (0.5, 0.62, 0.64, 0.99, 1.0):
        a.confidence(c)
    a.skip("too low")
    a.skip("too low")
    a.count("analysed", 3)
    s = a.snapshot([{"status": "new"}, {"status": "new"}, {"status": "confirmed"}])
    counts = {b["lo"]: b["count"] for b in s["confidence_bins"]}
    assert counts[0.5] == 1 and counts[0.6] == 2 and counts[0.95] == 2
    assert s["totals"]["detections"] == 5 and s["totals"]["skipped"] == 2
    assert s["skip_reasons"] == {"too low": 2}
    assert s["incidents_by_status"] == {"new": 2, "confirmed": 1}
    assert sum(b["analysed"] for b in s["timeline"]) == 3


def test_snapshots_carry_box_and_confidence(tmp_path):
    s = LocalStore(tmp_path, history_max_mb=10)
    tel = {"lat": 14.0, "lon": 75.0}
    rel = s.save_frame("hit", 1000.0, tel, b"\xff\xd8x")
    inc = {"first_seen": 1000.0, "last_seen": 1000.0, "lat": 14.0, "lon": 75.0, "hits": 1}
    inc |= {"best_confidence": 0.8, "best_image": rel}
    iid = s.upsert_incident(inc)
    s.add_detection(
        iid,
        1000.0,
        14.0,
        75.0,
        Detection(320, 240, 20, 30, 0.8, "person", "color"),
        rel,
        (640, 480),
    )
    s.add_detection(
        iid, 1001.0, 14.0, 75.0, Detection(300, 200, 20, 30, 0.55, "person", "color"), rel
    )
    snaps = s.snapshots()
    assert [round(x["confidence"], 2) for x in snaps] == [0.55, 0.8]  # newest first
    assert snaps[1]["cx"] == 320 and snaps[1]["img_w"] == 640 and snaps[1]["status"] == "new"
    assert len(s.snapshots(min_conf=0.6)) == 1


def test_old_database_gets_box_columns(tmp_path):
    s = LocalStore(tmp_path, history_max_mb=10)
    db_file = next(tmp_path.rglob("*.db"))
    s.db.close()
    con = sqlite3.connect(db_file)  # simulate a database from before the box columns existed
    con.executescript(
        "DROP TABLE detections; CREATE TABLE detections(id INTEGER PRIMARY KEY, incident_id INT,"
        " frame_ts REAL, lat REAL, lon REAL, confidence REAL, source TEXT, label TEXT,"
        " image_path TEXT);"
    )
    con.close()
    s2 = LocalStore(tmp_path, history_max_mb=10)
    cols = {r[1] for r in s2.db.execute("PRAGMA table_info(detections)")}
    assert {"cx", "cy", "bw", "bh", "img_w", "img_h"} <= cols


class _Resp:
    def __init__(self, jpeg, tel, ts, fid):
        self.content = jpeg
        self.headers = {"X-Telemetry": json.dumps(tel), "X-Frame-Ts": str(ts), "X-Frame-Id": fid}

    def raise_for_status(self):
        pass


class _Session:
    def __init__(self, resp):
        self.resp = resp

    def get(self, *a, **k):
        return self.resp


class _OneHit:
    def detect(self, jpeg):
        return [Detection(320, 240, 20, 30, 0.82, "person", "color")]


def _jpeg():
    from PIL import Image

    b = io.BytesIO()
    Image.new("RGB", (640, 480), (40, 120, 40)).save(b, "JPEG")
    return b.getvalue()


def _worker(tmp_path):
    cfg = GroundConfig(data_dir=tmp_path, verifier="none", history_every_s=0)
    store = LocalStore(tmp_path, history_max_mb=10)
    return cfg, store, Worker(cfg, store, _OneHit())


def test_worker_logs_detection_incident_and_gates(tmp_path):
    cfg, store, w = _worker(tmp_path)
    tel = {"ts": 1000.0, "lat": 14.0, "lon": 75.0, "alt_rel_m": 30, "gps_fix": 3}
    tel |= {"roll": 0.0, "pitch": 0.0, "yaw": 0.0, "mode": "AUTO", "armed": True}
    w.step(_Session(_Resp(_jpeg(), tel, 1000.0, "a")))
    w.step(_Session(_Resp(_jpeg(), tel | {"alt_rel_m": 2}, 1001.0, "b")))
    w.step(_Session(_Resp(_jpeg(), tel, 1001.0, "b")))  # same frame id again
    events = [(e["level"], e["event"]) for e in w.log.since(0)]
    assert ("info", "connected to drone") in events
    assert ("info", "person detected") in events
    assert ("alert", "NEW incident #1") in events
    assert ("warn", "frame skipped: too low") in events
    assert ("warn", "frame skipped: duplicate frame") in events
    a = w.analytics()
    assert a["totals"]["incidents"] == 1 and a["totals"]["analysed"] == 1
    assert a["skip_reasons"] == {"too low": 1, "duplicate frame": 1}
    assert store.snapshots()[0]["img_w"] == 640
    assert (store.events_path).exists()
    summ = w.summary()
    assert summ["people_found"] == 1 and summ["connections"] == 1 and summ["max_alt_m"] == 30


def _asgi(app, method, path, headers):
    """Call the FastAPI app directly (no HTTP client dependency needed)."""
    out = {}

    async def run():
        scope = {
            "type": "http",
            "asgi": {"version": "3.0"},
            "http_version": "1.1",
            "method": method,
            "scheme": "http",
            "path": path,
            "raw_path": path.encode(),
            "query_string": b"",
            "root_path": "",
            "server": ("127.0.0.1", 8000),
            "client": ("127.0.0.1", 1),
            "headers": [(k.lower().encode(), v.encode()) for k, v in headers.items()],
        }

        async def receive():
            return {"type": "http.request", "body": b"", "more_body": False}

        async def send(m):
            if m["type"] == "http.response.start":
                out["status"] = m["status"]
                out["headers"] = {k.decode(): v.decode() for k, v in m["headers"]}

        await app(scope, receive, send)

    asyncio.run(run())
    return out


def test_docs_site_may_read_but_not_write(tmp_path):
    from sar_ground.app import create_app

    cfg, store, w = _worker(tmp_path)
    app = create_app(cfg, store, w)
    docs = "https://sar-drone.onrender.com"
    pre = _asgi(
        app,
        "OPTIONS",
        "/api/state",
        {
            "Origin": docs,
            "Access-Control-Request-Method": "GET",
            "Access-Control-Request-Private-Network": "true",
        },
    )
    assert pre["status"] == 204
    assert pre["headers"]["access-control-allow-origin"] == docs
    assert pre["headers"]["access-control-allow-methods"] == "GET"
    assert pre["headers"]["access-control-allow-private-network"] == "true"
    got = _asgi(app, "GET", "/api/events", {"Origin": docs})
    assert got["status"] == 200 and got["headers"]["access-control-allow-origin"] == docs
    other = _asgi(app, "GET", "/api/state", {"Origin": "https://evil.example"})
    assert "access-control-allow-origin" not in other["headers"]
    post = _asgi(app, "POST", "/api/incidents/1/status/confirmed", {"Origin": docs})
    assert post["status"] == 403  # cross-site writes are refused outright
    own = {"Origin": "http://127.0.0.1:8000", "Host": "127.0.0.1:8000"}
    assert _asgi(app, "POST", "/api/incidents/1/status/confirmed", own)["status"] != 403


def test_docs_copies_of_console_match_the_ground_station():
    for name in ("console.js", "console.css", "analysis.js", "analysis.css", "brand.css"):
        a = (ROOT / "ground/sar_ground/static" / name).read_bytes()
        assert a == (ROOT / "docs/assets" / name).read_bytes(), (
            f"copy ground/.../{name} to docs/assets/"
        )
