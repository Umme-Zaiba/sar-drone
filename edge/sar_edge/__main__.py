"""Entry point:  python -m sar_edge   (run from the edge/ folder)."""

import uvicorn

from .camera import make_camera
from .config import CONFIG
from .recorder import BlackBoxRecorder
from .server import create_app
from .telemetry import make_telemetry


def main() -> None:
    telemetry = make_telemetry(CONFIG.mavlink, CONFIG.home_lat, CONFIG.home_lon)
    telemetry.start()
    camera = make_camera(CONFIG, telemetry)
    camera.start()
    BlackBoxRecorder(
        camera, telemetry, CONFIG.record_dir, CONFIG.record_every_s, CONFIG.record_max_mb
    ).start()
    print(
        f"[edge] camera={CONFIG.camera} mavlink={CONFIG.mavlink} -> http://{CONFIG.host}:{CONFIG.port}"
    )
    uvicorn.run(
        create_app(camera, telemetry, simulation=CONFIG.simulation),
        host=CONFIG.host,
        port=CONFIG.port,
        log_level="warning",
        timeout_graceful_shutdown=2,  # the MJPEG stream never ends on its own
    )


if __name__ == "__main__":
    main()
