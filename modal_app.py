"""Optional owner-operated CPU host. Requires an authenticated Modal client.

Create a Modal secret named signalproof-owner containing SIGNALPROOF_ACCESS_TOKEN.
Add FIREWORKS_API_KEY and FIREWORKS_MODEL only when enabling model requests.
Never put credentials in this file. Deployment is not performed by this recipe.
"""

from __future__ import annotations

import logging
import os
import subprocess
from pathlib import Path

import modal

logger = logging.getLogger(__name__)

BUNDLE_FILES: tuple[str, ...] = (
    "server.mjs",
    "engine.mjs",
    "comparison.mjs",
    "app.mjs",
    "index.html",
    "style.css",
    "api/analyze.mjs",
    "docs/verified_live_responses.json",
)


def build_image(source_dir: Path) -> modal.Image:
    """Build the Debian Node.js container image containing all allowlisted runtime assets."""
    container_image = modal.Image.debian_slim(python_version="3.12").apt_install("nodejs")
    for rel_path in BUNDLE_FILES:
        local_path = source_dir / rel_path
        if not local_path.is_file():
            msg = f"Missing required SignalProof asset for Modal bundle: {local_path}"
            raise FileNotFoundError(msg)
        container_image = container_image.add_local_file(str(local_path), f"/app/{rel_path}")
    return container_image


source: Path = Path(__file__).resolve().parent
image: modal.Image = build_image(source)
app = modal.App("signalproof")


@app.function(
    image=image,
    cpu=1,
    memory=512,
    max_containers=1,
    secrets=[modal.Secret.from_name("signalproof-owner")],
    timeout=300,
)
@modal.web_server(8000, startup_timeout=30)
def web() -> subprocess.Popen[bytes]:
    """Launch the stateless SignalProof Node.js server bound to container port 8000."""
    logger.info("Starting SignalProof HTTP server on 0.0.0.0:8000")
    return subprocess.Popen(
        ["node", "/app/server.mjs"],
        env={**os.environ, "HOST": "0.0.0.0", "PORT": "8000"},
    )
