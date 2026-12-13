"""Flight history: real flights keep everything, simulation runs keep only a summary row."""

import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "ground"))

from sar_ground.storage import LocalStore  # noqa: E402

INC = {
    "first_seen": 1.0,
    "last_seen": 2.0,
    "lat": 14.46,
    "lon": 75.92,
    "hits": 3,
    "best_confidence": 0.82,
    "best_image": None,
    "description": "person lying on grass",
}


def _fill(store: LocalStore) -> None:
    store.upsert_incident(dict(INC))
    store.save_frame("history", time.time(), {"lat": 14.46, "lon": 75.92}, b"\xff\xd8jpeg")
    store.events_path.parent.mkdir(parents=True, exist_ok=True)
    store.events_path.write_text('{"seq": 1, "event": "connected to drone"}\n')


def test_real_flight_keeps_everything(tmp_path):
    s = LocalStore(tmp_path, history_max_mb=10, mode="drone", edge_url="http://pi:5000")
    _fill(s)
    s.close({"people_found": 1, "duration_s": 60})
    f = s.flights()[0]
    assert f["mode"] == "drone" and f["edge_url"] == "http://pi:5000"
    assert f["summary"]["people_found"] == 1 and f["ended_at"]
    assert f["details_kept"] and f["incident_count"] == 1
    assert s.incidents(f["id"])[0]["description"] == "person lying on grass"
    assert s.events(f["id"])[0]["event"] == "connected to drone"
    assert (tmp_path / "flights" / f["id"]).exists()


def test_simulation_keeps_only_summary(tmp_path):
    s = LocalStore(tmp_path, history_max_mb=10, mode="simulation")
    _fill(s)
    fid = s.flight_id
    assert s.flights()[0]["details_kept"]  # still running: details are needed on screen
    s.close({"people_found": 1, "duration_s": 30})
    f = s.flights()[0]
    assert f["mode"] == "simulation" and f["summary"]["people_found"] == 1
    assert s.incidents(fid) == [] and s.events(fid) == []
    assert not (tmp_path / "flights" / fid).exists()


def test_killed_simulation_is_cleaned_on_next_start(tmp_path):
    s = LocalStore(tmp_path, history_max_mb=10, mode="simulation")
    _fill(s)
    s.update_summary({"people_found": 1})
    fid = s.flight_id
    s.db.close()  # killed: close() never ran
    time.sleep(1.01)  # new flight id
    s2 = LocalStore(tmp_path, history_max_mb=10, mode="drone")
    old = next(f for f in s2.flights() if f["id"] == fid)
    assert old["summary"]["people_found"] == 1 and not old["details_kept"]
    assert s2.incidents(fid) == []


def test_events_refuses_odd_flight_ids(tmp_path):
    s = LocalStore(tmp_path, history_max_mb=10)
    assert s.events("../../etc") == []
