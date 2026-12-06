"""Ground dashboard (FastAPI). Open http://127.0.0.1:8000 on the laptop."""

from __future__ import annotations

from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

STATIC = Path(__file__).parent / "static"


def create_app(cfg, store, worker) -> FastAPI:
    app = FastAPI(title="SAR Ground Station")
    app.mount("/media", StaticFiles(directory=store.root), name="media")

    @app.get("/")
    def index():
        return FileResponse(STATIC / "dashboard.html")

    @app.get("/api/state")
    def state():
        return JSONResponse(
            {
                "edge_url": cfg.edge_url,
                "flight_id": store.flight_id,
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

    return app
