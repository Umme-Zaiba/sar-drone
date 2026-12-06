"""Run:  python -m pytest tests   (from the repo root)"""

import math
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "ground"))
from sar_ground.geolocation import CameraModel, haversine_m, pixel_to_ned_offset  # noqa: E402

CAM = CameraModel(640, 480)
R = math.radians


def test_centre_pixel_level_flight_is_directly_below():
    n, e = pixel_to_ned_offset(320, 240, CAM, 30, 0, 0, 0)
    assert abs(n) < 1e-9 and abs(e) < 1e-9


def test_image_top_edge_is_half_footprint_ahead():
    n, e = pixel_to_ned_offset(320, 0, CAM, 30, 0, 0, 0)
    assert math.isclose(n, 30 * math.tan(R(48.8 / 2)), rel_tol=1e-9) and abs(e) < 1e-9


def test_yaw_east_turns_forward_into_east():
    n, e = pixel_to_ned_offset(320, 0, CAM, 30, 0, 0, R(90))
    assert abs(n) < 1e-9 and e > 13


def test_nose_up_pitch_makes_camera_look_forward():
    # nose up -> belly (and the down camera) faces forward -> centre pixel lands AHEAD of the drone
    n, e = pixel_to_ned_offset(320, 240, CAM, 30, 0, R(10), 0)
    assert math.isclose(n, 30 * math.tan(R(10)), rel_tol=1e-9)


def test_right_roll_makes_camera_look_left():
    # right wing down -> belly faces LEFT -> centre pixel lands to the WEST when heading north.
    # (The original document adds +h*tan(roll), which points the wrong way.)
    n, e = pixel_to_ned_offset(320, 240, CAM, 30, R(10), 0, 0)
    assert math.isclose(e, -30 * math.tan(R(10)), rel_tol=1e-9)


def test_haversine_one_millidegree_lat():
    assert 110 < haversine_m(14.0, 75.0, 14.001, 75.0) < 112
