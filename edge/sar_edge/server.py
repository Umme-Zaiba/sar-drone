"""HTTP API served by the Pi (port 5000).

GET /              tiny viewer page
GET /stream.mjpg   live MJPEG video for humans (browser <img> tag)
GET /snapshot      newest JPEG + the telemetry captured at the SAME instant (X-Telemetry header)
                   -> the ground station pulls this for AI analysis
GET /telemetry     latest telemetry as JSON
GET /health        liveness info (frame age, telemetry age, link status)
GET/POST /sim/faults  simulation only: read or inject faults (wifi_drop, gps_loss, ...)
"""

from __future__ import annotations

import asyncio
import json
import time

from fastapi import FastAPI, Request, Response
from fastapi.responses import HTMLResponse, JSONResponse, StreamingResponse

from .sim_pixhawk import FAULTS


def create_app(camera, telemetry, simulation: bool = False) -> FastAPI:
    app = FastAPI(title="SAR Edge")

    @app.middleware("http")
    async def wifi_drop(request: Request, call_next):
        # Simulated radio link loss: everything except the sim control API stops answering.
        if simulation and FAULTS["wifi_drop"] and not request.url.path.startswith("/sim"):
            return Response(status_code=503, content=b"simulated Wi-Fi drop")
        return await call_next(request)

    @app.get("/sim/faults")
    def get_faults() -> JSONResponse:
        return JSONResponse({"simulation": simulation, **FAULTS})

    @app.post("/sim/faults")
    async def set_faults(request: Request) -> JSONResponse:
        if not simulation:
            return JSONResponse({"error": "not in simulation mode"}, status_code=403)
        body = await request.json()
        for key, value in body.items():
            if key in FAULTS:
                FAULTS[key] = value
        return JSONResponse({"simulation": True, **FAULTS})

    @app.get("/", response_class=HTMLResponse)
    def index() -> str:
        return (
            "<html><head><title>SAR Edge</title></head>"
            "<body style='background:#111;color:#eee;font-family:sans-serif;text-align:center'>"
            "<h3>SAR drone - live downward camera</h3>"
            "<img src='/stream.mjpg' style='max-width:95%;border:1px solid #444'/></body></html>"
        )

    @app.get("/stream.mjpg")
    async def stream() -> StreamingResponse:
        async def gen():
            last = 0
            while True:
                frame = await asyncio.to_thread(camera.wait_newer, last, 2.0)
                if frame is None or frame.frame_id == last:
                    continue
                last = frame.frame_id
                yield (
                    b"--frame\r\nContent-Type: image/jpeg\r\nContent-Length: "
                    + str(len(frame.jpeg)).encode()
                    + b"\r\n\r\n"
                    + frame.jpeg
                    + b"\r\n"
                )

        return StreamingResponse(gen(), media_type="multipart/x-mixed-replace; boundary=frame")

    @app.get("/snapshot")
    def snapshot() -> Response:
        frame = camera.latest()
        if frame is None:
            return Response(status_code=503, content=b"no frame yet")
        tel = telemetry.at(frame.ts)  # shutter-time telemetry, not "whatever is newest now"
        return Response(
            content=frame.jpeg,
            media_type="image/jpeg",
            headers={
                "X-Frame-Id": str(frame.frame_id),
                "X-Frame-Ts": f"{frame.ts:.3f}",
                "X-Telemetry": json.dumps(tel.to_dict()),
                "Cache-Control": "no-store",
            },
        )

    @app.get("/telemetry")
    def tel() -> JSONResponse:
        return JSONResponse(telemetry.latest().to_dict())

    @app.get("/health")
    def health() -> JSONResponse:
        now = time.time()
        frame, t = camera.latest(), telemetry.latest()
        return JSONResponse(
            {
                "frame_age_s": round(now - frame.ts, 2) if frame else None,
                "telemetry_age_s": round(now - t.ts, 2) if t.ts else None,
                "telemetry_source": t.source,
                "simulation": simulation,
                "mode": t.mode,
                "armed": t.armed,
                "gps_fix": t.gps_fix,
                "satellites": t.satellites,
                "battery_v": t.battery_v,
                "alt_rel_m": t.alt_rel_m,
            }
        )

    return app
