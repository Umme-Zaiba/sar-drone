"""Ground dashboard (FastAPI). Open http://127.0.0.1:8000 on the laptop.

GET  /                      live dashboard (video, map, incidents, simulation controls)
GET  /history               flight history browser (every stored frame, per flight)
GET  /api/state             everything the dashboard needs, polled once per second
GET  /api/flights           every flight/simulation run: mode, start, end, summary totals
GET  /api/flights/{id}/incidents   people found on a stored flight
GET  /api/flights/{id}/events      the stored event log of a flight
GET  /api/cloud             cloud copy (Supabase) status
GET  /api/history           frames of one flight (history + hits)
GET  /api/events?after=N    structured log lines newer than sequence number N
GET  /api/analytics         totals, skip reasons, confidence histogram, 10-second timeline
GET  /api/snapshots         every detection: image, box, confidence (the hit history)
POST /api/incidents/{id}/status/{status}   confirm / dismiss / rescued
GET  /api/sim/faults        proxy to the edge's fault switches (simulation only)
POST /api/sim/faults        e.g. {"wifi_drop": true}
GET  /media/...             stored images

Read-only GET requests are also allowed from the documentation site's "Drone" tab
(https://sar-drone.onrender.com), so it can show this ground station's live data. Chrome asks
the user before a public site may talk to localhost; nothing can be changed from there.
"""

from __future__ import annotations

import os
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles

STATIC = Path(__file__).parent / "static"
# The docs site's Drone tab reads (GET only) from this laptop. Add more origins, e.g. a local
# copy of the docs, with SAR_DOCS_ORIGINS=http://localhost:8099,http://other:1234
DOCS_ORIGINS = {"https://sar-drone.onrender.com"} | {
    o.strip().rstrip("/") for o in os.environ.get("SAR_DOCS_ORIGINS", "").split(",") if o.strip()
}


def create_app(cfg, store, worker) -> FastAPI:
    import requests

    app = FastAPI(title="SAR Ground Station")
    app.mount("/media", StaticFiles(directory=store.root), name="media")
    app.mount("/static", StaticFiles(directory=STATIC), name="static")

    @app.middleware("http")
    async def docs_site_read_only(request: Request, call_next):
        """CORS + Private Network Access for GETs from the docs site. Writes stay local-only."""
        origin = request.headers.get("origin")
        allowed = origin in DOCS_ORIGINS
        if request.method == "OPTIONS" and allowed:
            headers = {
                "Access-Control-Allow-Origin": origin,
                "Access-Control-Allow-Methods": "GET",
                "Access-Control-Max-Age": "600",
                "Vary": "Origin",
            }
            if request.headers.get("access-control-request-private-network"):
                headers["Access-Control-Allow-Private-Network"] = "true"
            return Response(status_code=204, headers=headers)
        if request.method not in ("GET", "HEAD", "OPTIONS") and origin:
            # Writes (confirm/dismiss, faults) only from this dashboard itself. A plain cross-site
            # POST needs no preflight, so without this check any web page could change incidents.
            if origin.split("://", 1)[-1] != request.headers.get("host", ""):
                return JSONResponse({"detail": "cross-site write refused"}, status_code=403)
        response = await call_next(request)
        if allowed and request.method == "GET":
            response.headers["Access-Control-Allow-Origin"] = origin
            response.headers["Vary"] = "Origin"
        return response

    @app.get("/")
    def index():
        return FileResponse(STATIC / "dashboard.html")

    @app.get("/history")
    def history_page():
        return FileResponse(STATIC / "history.html")

    @app.get("/api/state")
    def state():
        v = worker.verifier
        ai = {"provider": cfg.verifier, "status": "off"}
        if v is not None:
            ai = {
                "provider": cfg.verifier,
                "model": cfg.ai_model,
                "status": v.last_status,
                "spent_inr": round(v.budget.spent(), 2),
                "budget_inr": cfg.ai_budget_inr,
            }
        return JSONResponse(
            {
                "mode": cfg.mode,
                "edge_url": cfg.edge_url,
                "flight_id": store.flight_id,
                "ai": ai,
                "cloud": dict(worker.mirror.status) if worker.mirror else {"on": False},
                **worker.state,
                "incidents": store.incidents(),
            }
        )

    @app.get("/api/events")
    def events(after: int = 0, limit: int = 500):
        return {
            "seq": worker.log.seq,
            "events": worker.log.since(after, min(limit, 2000)),
        }

    @app.get("/api/analytics")
    def analytics():
        a = worker.analytics()
        a["totals"]["disk_bytes"] = store.disk_bytes()
        return a

    @app.get("/api/snapshots")
    def snapshots(flight_id: str | None = None, min_conf: float = 0.0, limit: int = 200):
        return store.snapshots(flight_id, min_conf, min(limit, 1000))

    @app.get("/api/flights")
    def flights():
        return store.flights()

    @app.get("/api/cloud")
    def cloud():
        """Cloud copy (Supabase) status: on/off, rows waiting, last upload, last error."""
        return dict(worker.mirror.status) if worker.mirror else {"on": False}

    @app.get("/api/flights/{flight_id}/incidents")
    def flight_incidents(flight_id: str):
        return store.incidents(flight_id)

    @app.get("/api/flights/{flight_id}/events")
    def flight_events(flight_id: str, limit: int = 2000):
        return store.events(flight_id, min(limit, 10000))

    @app.get("/api/history")
    def history(flight_id: str | None = None, limit: int = 300):
        return store.history(flight_id, limit)

    @app.post("/api/incidents/{incident_id}/status/{status}")
    def set_status(incident_id: int, status: str):
        if status not in {"new", "confirmed", "dismissed", "rescued"}:
            raise HTTPException(400, "bad status")
        store.set_status(incident_id, status)
        inc = store.incident(incident_id)
        if worker.mirror and inc and store.mode != "simulation":
            worker.mirror.push_incident(store.flight_id, incident_id, inc)  # status to the cloud
        return {"ok": True}

    @app.get("/api/sim/faults")
    def get_faults():
        try:
            return requests.get(f"{cfg.edge_url}/sim/faults", timeout=2).json()
        except Exception:
            return {"simulation": False}

    @app.post("/api/sim/faults")
    async def set_faults(request: Request):
        body = await request.json()
        try:
            r = requests.post(f"{cfg.edge_url}/sim/faults", json=body, timeout=2)
            return JSONResponse(r.json(), status_code=r.status_code)
        except Exception as exc:
            raise HTTPException(502, f"edge unreachable: {exc!r}") from exc

    return app
