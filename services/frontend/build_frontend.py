"""Render the public pages without a running API or production credentials."""
import asyncio
import os
import shutil
from pathlib import Path

# No production credentials are needed to render these pages.
os.environ["DATABASE_URL"] = "build-only"
from fastapi import Request

import app


async def build():
    output = Path("dist")
    output.mkdir(exist_ok=True)
    shutil.copytree(app.BASE / "static", output / "static", dirs_exist_ok=True)
    shutil.copyfile(app.BASE / "static/sw.js", output / "sw.js")
    request = Request({"type": "http", "query_string": b""})
    for name, response in (
        ("index.html", await app.landing_page(request)),
        ("listen.html", await app.index(request)),
        ("privacy.html", await app.privacy_page()),
        ("manifest.webmanifest", await app.web_manifest()),
    ):
        (output / name).write_bytes(response.body)


if __name__ == "__main__":
    asyncio.run(build())
