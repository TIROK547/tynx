"""Purge retired generations away from playback."""
import asyncio

import psycopg
from psycopg.rows import dict_row

from storage import S3_PREFIX
from scripts.collect import collector_bucket, maintain_storage


async def run():
    async with await psycopg.AsyncConnection.connect(autocommit=True, row_factory=dict_row) as db:
        with collector_bucket() as storage:
            await asyncio.to_thread(storage.check_private, S3_PREFIX)
            while True:
                await maintain_storage(db, storage)
                await asyncio.sleep(300)


if __name__ == "__main__":
    asyncio.run(run())
