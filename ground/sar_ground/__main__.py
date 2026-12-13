"""Entry point:  python -m sar_ground   (run from the ground/ folder)."""

import uvicorn

from .alerts import make_alerter
from .app import create_app
from .config import CONFIG
from .detectors import make_detector
from .storage import LocalStore, SupabaseMirror
from .verifiers import make_verifier
from .worker import Worker


def main() -> None:
    store = LocalStore(CONFIG.data_dir, CONFIG.history_max_mb, CONFIG.mode, CONFIG.edge_url)
    mirror = (
        SupabaseMirror(CONFIG.supabase_url, CONFIG.supabase_key, CONFIG.supabase_bucket, store.root)
        if CONFIG.supabase_url and CONFIG.supabase_key
        else None
    )
    worker = Worker(
        CONFIG, store, make_detector(CONFIG), make_verifier(CONFIG), make_alerter(CONFIG), mirror
    )
    worker.start()
    print(
        f"[ground] edge={CONFIG.edge_url} detector={CONFIG.detector} verifier={CONFIG.verifier} "
        f"supabase={'on' if mirror else 'off'} -> http://{CONFIG.host}:{CONFIG.port}"
    )
    uvicorn.run(
        create_app(CONFIG, store, worker),
        host=CONFIG.host,
        port=CONFIG.port,
        log_level="warning",
        timeout_graceful_shutdown=2,
    )
    # Ctrl+C: save the final summary. A simulation run also deletes its frames and photos here.
    store.close(worker.summary())


if __name__ == "__main__":
    main()
