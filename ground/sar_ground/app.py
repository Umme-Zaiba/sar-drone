"""Ground dashboard (FastAPI). Open http://127.0.0.1:8000 on the laptop.

GET  /                      live dashboard (video, map, incidents, simulation controls)
GET  /history               flight history browser (every stored frame, per flight)
GET  /api/state             everything the dashboard needs, polled once per second
GET  /api/flights           list of flights in the local database
GET  /api/history           frames of one flight (history + hits)
POST /api/incidents/{id}/status/{status}   confirm / dismiss / rescued
GET  /api/sim/faults        proxy to the edge's fault switches (simulation only)
POST /api/sim/faults        e.g. {"wifi_drop": true}
GET  /media/...             stored images
"""

from __future__ import annotations

from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

STATIC = Path(__file__).parent / "static"


def create_app(cfg, store, worker) -> FastAPI:
    import requests

    app = FastAPI(title="SAR Ground Station")
    app.mount("/media", StaticFiles(directory=store.root), name="media")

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
                **worker.state,
                "incidents": store.incidents(),
            }
        )

    @app.get("/api/flights")
    def flights():
        return store.flights()

    @app.get("/api/history")
    def history(flight_id: str | None = None, limit: int = 300):
        return store.history(flight_id, limit)

    @app.post("/api/incidents/{incident_id}/status/{status}")
    def set_status(incident_id: int, status: str):
        if status not in {"new", "confirmed", "dismissed", "rescued"}:
            raise HTTPException(400, "bad status")
        store.set_status(incident_id, status)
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
