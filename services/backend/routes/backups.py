import os
import re
from pathlib import Path

from fastapi import HTTPException, Request
from fastapi.responses import FileResponse

from accounts import Admin, api


@api.get("/admin/backups/latest")
async def latest_backup(request: Request, _admin: Admin):
    if request.headers.get("sec-fetch-site") not in {None, "same-origin"}:
        raise HTTPException(403, "Open the backup from the admin panel.")
    directory = Path(os.getenv("BACKUP_DIR", "/backups"))
    latest = max((path for path in directory.glob("music-*.dump")
                  if re.fullmatch(r"music-\d{8}T\d{6}Z\.dump", path.name)
                  and not path.is_symlink() and path.is_file()), default=None)
    if not latest:
        raise HTTPException(404, "No completed database backup is available yet.")
    return FileResponse(latest, media_type="application/octet-stream", filename=latest.name,
                        headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"})
