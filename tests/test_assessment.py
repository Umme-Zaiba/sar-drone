"""Structured 'state of the person' from the cloud AI: parsing, storage, migration, worker."""

import io
import json
import sqlite3
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "ground"))
from sar_ground.config import GroundConfig  # noqa: E402
from sar_ground.detectors import Detection  # noqa: E402
from sar_ground.storage import LocalStore  # noqa: E402
from sar_ground.verifiers import parse_json_answer  # noqa: E402
from sar_ground.worker import Worker  # noqa: E402


def test_missing_and_odd_fields_become_unknown():
    r = parse_json_answer(
        'Sure! ```json {"person_present": true, "confidence": 1.7, "posture": "Lying",'
        ' "in_water": false, "waving_or_signalling": "maybe"} ```'
    )
    a = r["assessment"]
    assert r["confidence"] == 1.0  # clamped to 0..1
    assert a["posture"] == "lying"
    assert a["in_water"] == "no"
    assert a["waving_or_signalling"] == "unknown"  # not yes/no -> unknown
    assert a["signs_of_movement"] == "unknown" and a["partly_covered"] == "unknown"
    assert a["visible_hazards"] == ""


def test_old_answer_shape_still_parses():
    r = parse_json_answer('{"person_present": false, "confidence": "0.4", "description": "tarp"}')
    assert r["person_present"] is False and r["confidence"] == 0.4
    assert r["assessment"]["posture"] == "unknown"


def _inc(**kw):
    base = {"first_seen": 1.0, "last_seen": 1.0, "lat": 14.0, "lon": 75.0, "hits": 1}
    return base | {"best_confidence": 0.8, "best_image": None} | kw


def test_assessment_round_trips(tmp_path):
    s = LocalStore(tmp_path, history_max_mb=10)
    a = {"posture": "sitting", "waving_or_signalling": "yes"}
    iid = s.upsert_incident(_inc(ai_confidence=0.9, assessment=a))
    got = s.incidents()[0]
    assert got["assessment"] == a and got["ai_confidence"] == 0.9
    s.upsert_incident(_inc(id=iid, hits=2))  # update without AI data
    assert s.incidents()[0]["assessment"] is None


def test_old_incidents_table_is_migrated(tmp_path):
    s = LocalStore(tmp_path, history_max_mb=10)
    db_file = next(tmp_path.rglob("*.db"))
    s.db.close()
    con = sqlite3.connect(db_file)
    con.executescript(
        "DROP TABLE incidents; CREATE TABLE incidents(id INTEGER PRIMARY KEY AUTOINCREMENT,"
        " flight_id TEXT NOT NULL, first_seen REAL NOT NULL, last_seen REAL NOT NULL,"
        " lat REAL NOT NULL, lon REAL NOT NULL, hits INTEGER NOT NULL DEFAULT 1,"
        " best_confidence REAL NOT NULL, best_image TEXT, verified INTEGER, description TEXT,"
        " status TEXT NOT NULL DEFAULT 'new');"
    )
    con.close()
    s2 = LocalStore(tmp_path, history_max_mb=10)
    cols = {r[1] for r in s2.db.execute("PRAGMA table_info(incidents)")}
    assert {"ai_confidence", "assessment"} <= cols
    s2.upsert_incident(_inc())
    assert s2.incidents()[0]["assessment"] is None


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
        return [Detection(320, 240, 20, 60, 0.82, "person", "color")]


class _Budget:
    def spent(self):
        return 0.1


class _FakeVerifier:
    last_status = "ok"
    budget = _Budget()

    def verify(self, jpeg):
        return parse_json_answer(
            '{"person_present": true, "rescue_needed": true, "confidence": 0.9,'
            ' "description": "person lying on grass", "posture": "lying",'
            ' "signs_of_movement": "unknown", "in_water": "no"}'
        )


def test_worker_stores_ai_assessment(tmp_path):
    from PIL import Image

    b = io.BytesIO()
    Image.new("RGB", (640, 480), (40, 120, 40)).save(b, "JPEG")
    cfg = GroundConfig(data_dir=tmp_path, verifier="gemini", history_every_s=0)
    store = LocalStore(tmp_path, history_max_mb=10)
    w = Worker(cfg, store, _OneHit(), verifier=_FakeVerifier())
    tel = {"ts": 1000.0, "lat": 14.0, "lon": 75.0, "alt_rel_m": 30, "gps_fix": 3}
    tel |= {"roll": 0.0, "pitch": 0.0, "yaw": 0.0, "mode": "AUTO", "armed": True}
    w.step(_Session(_Resp(b.getvalue(), tel, 1000.0, "a")))
    inc = store.incidents()[0]
    assert inc["verified"] == 1 and inc["ai_confidence"] == 0.9
    assert inc["assessment"]["posture"] == "lying"
    assert inc["assessment"]["in_water"] == "no"
    assert inc["assessment"]["signs_of_movement"] == "unknown"
