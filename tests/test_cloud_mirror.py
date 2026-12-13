"""Supabase cloud copy: real flights only, retries while offline, images uploaded once."""

import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "ground"))

from sar_ground.storage import LocalStore, SupabaseMirror  # noqa: E402


class _Resp:
    def __init__(self, ok):
        self.ok = ok

    def raise_for_status(self):
        if not self.ok:
            raise ConnectionError("offline")


class FakeCloud:
    def __init__(self):
        self.online = True
        self.rows = {}
        self.images = []

    def post(self, url, json=None, data=None, headers=None, timeout=None):
        if not self.online:
            return _Resp(False)
        if "/storage/" in url:
            self.images.append(url.rsplit("/", 2)[-2:])
        else:
            table = url.split("/rest/v1/")[1].split("?")[0]
            key = json["id"] if table == "flights" else (json["flight_id"], json["local_id"])
            self.rows[(table, key)] = json
        return _Resp(True)


INC = {
    "first_seen": 1.0,
    "last_seen": 2.0,
    "lat": 14.46,
    "lon": 75.92,
    "hits": 3,
    "best_confidence": 0.82,
    "description": "person lying on grass",
}


def _mirror(tmp_path, cloud):
    return SupabaseMirror("https://x.supabase.co", "k", "sar-images", tmp_path, cloud, start=False)


def test_real_flight_is_uploaded_with_people_and_photo(tmp_path):
    s = LocalStore(tmp_path, history_max_mb=10, mode="drone")
    img = s.save_frame("hit", time.time(), {}, b"\xff\xd8jpeg")
    s.upsert_incident(dict(INC, best_image=img, assessment={"posture": "lying"}))
    s.update_summary({"people_found": 1})
    cloud = FakeCloud()
    m = _mirror(tmp_path, cloud)
    assert m.backfill(s) == 1
    assert m.sync_once() and m.status["pending"] == 0
    f = cloud.rows[("flights", s.flight_id)]
    assert f["mode"] == "drone" and f["summary"]["people_found"] == 1
    p = cloud.rows[("incidents", (s.flight_id, 1))]
    assert p["description"] == "person lying on grass" and p["assessment"]["posture"] == "lying"
    assert p["image_path"].startswith(s.flight_id) and "_image" not in p
    m.push_incident(s.flight_id, 1, dict(s.incidents()[0], status="confirmed"))
    m.sync_once()
    assert len(cloud.images) == 1  # the same photo is not uploaded twice
    assert cloud.rows[("incidents", (s.flight_id, 1))]["status"] == "confirmed"


def test_offline_changes_wait_and_upload_later(tmp_path):
    s = LocalStore(tmp_path, history_max_mb=10, mode="drone")
    cloud = FakeCloud()
    cloud.online = False
    m = _mirror(tmp_path, cloud)
    m.push_flight(s.flight())
    assert not m.sync_once() and m.status["pending"] == 1 and m.status["last_error"]
    cloud.online = True
    assert m.flush(2) and ("flights", s.flight_id) in cloud.rows


def test_simulation_is_never_uploaded(tmp_path):
    s = LocalStore(tmp_path, history_max_mb=10, mode="simulation")
    s.upsert_incident(dict(INC, best_image=None))
    cloud = FakeCloud()
    m = _mirror(tmp_path, cloud)
    m.push_flight(s.flight())
    assert m.backfill(s) == 0 and not m.pending
