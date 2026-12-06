"""Pixel -> ground GPS coordinate.

Instead of adding "tilt offsets" by hand (an approximation that is easy to get wrong), we:
  1. turn the pixel into a 3-D viewing ray using the camera's field of view (pinhole model),
  2. rotate that ray by the drone's roll, pitch and yaw (a rotation matrix),
  3. intersect the ray with flat ground `alt` metres below,
  4. convert the north/east metre offset into latitude/longitude.

Frames used:
  Body (FRD): x = forward, y = right, z = down.   NED: x = north, y = east, z = down.
  Camera points straight down; with cam_rotation_deg = 0 the TOP of the image
  faces the drone's nose.
Assumes flat ground at the take-off height (relative altitude). On hills/slopes the error grows.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

EARTH_M_PER_DEG = 111_320.0


@dataclass
class CameraModel:
    width_px: int
    height_px: int
    hfov_deg: float = 62.2
    vfov_deg: float = 48.8
    rotation_deg: int = 0  # 0/90/180/270: how the image is rotated relative to the drone body

    @property
    def fx(self) -> float:
        return (self.width_px / 2) / math.tan(math.radians(self.hfov_deg) / 2)

    @property
    def fy(self) -> float:
        return (self.height_px / 2) / math.tan(math.radians(self.vfov_deg) / 2)


def _rot_body_to_ned(roll: float, pitch: float, yaw: float) -> list[list[float]]:
    """Standard aerospace Z-Y-X rotation (yaw, then pitch, then roll)."""
    cr, sr, cp, sp, cy, sy = (
        math.cos(roll),
        math.sin(roll),
        math.cos(pitch),
        math.sin(pitch),
        math.cos(yaw),
        math.sin(yaw),
    )
    return [
        [cy * cp, cy * sp * sr - sy * cr, cy * sp * cr + sy * sr],
        [sy * cp, sy * sp * sr + cy * cr, sy * sp * cr - cy * sr],
        [-sp, cp * sr, cp * cr],
    ]


def pixel_to_ned_offset(
    px: float, py: float, cam: CameraModel, alt_m: float, roll: float, pitch: float, yaw: float
) -> tuple[float, float]:
    """Metres north and east of the drone where pixel (px, py) hits the ground."""
    # 1. ray in "image-aligned body" coordinates:
    #    forward = up in the image, right = right in the image
    fwd = -(py - cam.height_px / 2) / cam.fy
    right = (px - cam.width_px / 2) / cam.fx
    # account for camera mounted rotated on the frame
    a = math.radians(cam.rotation_deg)
    fwd, right = fwd * math.cos(a) - right * math.sin(a), fwd * math.sin(a) + right * math.cos(a)
    ray_body = (fwd, right, 1.0)
    # 2. rotate into north/east/down
    R = _rot_body_to_ned(roll, pitch, yaw)
    n, e, d = (sum(R[i][j] * ray_body[j] for j in range(3)) for i in range(3))
    if d <= 0.05:  # ray points at/above the horizon: no ground intersection
        raise ValueError("ray does not hit the ground (drone tilted too far)")
    # 3. scale the ray so it travels `alt_m` downward
    t = alt_m / d
    return n * t, e * t


def offset_to_latlon(lat: float, lon: float, d_north: float, d_east: float) -> tuple[float, float]:
    """Flat-earth approximation; error is negligible for offsets of a few hundred metres."""
    return (
        lat + d_north / EARTH_M_PER_DEG,
        lon + d_east / (EARTH_M_PER_DEG * math.cos(math.radians(lat))),
    )


def geolocate(px: float, py: float, cam: CameraModel, tel: dict) -> tuple[float, float]:
    dn, de = pixel_to_ned_offset(
        px, py, cam, tel["alt_rel_m"], tel["roll"], tel["pitch"], tel["yaw"]
    )
    return offset_to_latlon(tel["lat"], tel["lon"], dn, de)


def haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6_371_000.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))
