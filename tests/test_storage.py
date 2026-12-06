import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "ground"))
from sar_ground.storage import LocalStore  # noqa: E402


def test_frames_and_incidents_round_trip(tmp_path):
    s = LocalStore(tmp_path, history_max_mb=10)
    tel = {"lat": 14.0, "lon": 75.0, "alt_rel_m": 30, "yaw": 0, "battery_v": 12.1}
    rel = s.save_frame("hit", 1000.0, tel, b"\xff\xd8fakejpeg")
    assert (tmp_path / rel).read_bytes() == b"\xff\xd8fakejpeg"
    assert "/" in rel and "\\" not in rel  # portable path stored in the DB
    inc = {
        "first_seen": 1000.0,
        "last_seen": 1000.0,
        "lat": 14.0,
        "lon": 75.0,
        "hits": 1,
        "best_confidence": 0.8,
        "best_image": rel,
    }
    inc["id"] = s.upsert_incident(inc)
    s.set_status(inc["id"], "confirmed")
    rows = s.incidents()
    assert len(rows) == 1 and rows[0]["status"] == "confirmed"
    assert s.history()[0]["kind"] == "hit"
