"""Private database snapshots. Publish only validated dumps, then rotate."""
import os
import re
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path
from tempfile import NamedTemporaryFile


def backup(directory, keep):
    if keep < 1:
        raise ValueError("BACKUP_KEEP must be positive")
    name = datetime.now(timezone.utc).strftime("music-%Y%m%dT%H%M%SZ.dump")
    with NamedTemporaryFile(dir=directory, delete=False, suffix=".partial") as output:
        tmp = Path(output.name)
    try:
        subprocess.run(["pg_dump", "-Fc", "--no-owner", "--no-acl", "-n", "music", "-f", tmp], check=True)
        subprocess.run(["pg_restore", "-f", os.devnull, tmp], check=True)
        tmp.replace(directory / name)
    finally:
        tmp.unlink(missing_ok=True)
    snapshots = sorted(p for p in directory.iterdir() if re.fullmatch(r"music-\d{8}T\d{6}Z\.dump", p.name))
    for old in snapshots[:-keep]:
        old.unlink()
    return name


if __name__ == "__main__":
    interval = int(os.getenv("BACKUP_INTERVAL_SECONDS", "86400"))
    if interval < 60:
        raise ValueError("Backup interval must be at least one minute")
    while True:
        try:
            print(backup(Path(os.getenv("BACKUP_DIR", "/backups")), int(os.getenv("BACKUP_KEEP", "7"))), flush=True)
        except (OSError, subprocess.CalledProcessError) as error:
            print("Backup failed", type(error).__name__, flush=True)
            time.sleep(300)
        else:
            time.sleep(interval)
