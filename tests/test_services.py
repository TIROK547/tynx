import os
import unittest
from datetime import UTC, datetime
from pathlib import Path
from subprocess import CalledProcessError
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

import psycopg

from services.scheduler.scheduler import backup
from telegram import enqueue

TEST_DB = os.getenv("TTV_TEST_DATABASE_URL")


class BackupTest(unittest.TestCase):
    def test_failed_validation_preserves_previous_dump(self):
        with TemporaryDirectory() as tmp:
            directory = Path(tmp)
            previous = directory / "music-20261101T000000Z.dump"
            previous.write_bytes(b"last good")
            with patch("subprocess.run", side_effect=[None, CalledProcessError(1, "pg_restore")]):
                with self.assertRaises(CalledProcessError):
                    backup(directory, 1)
            self.assertEqual(list(directory.iterdir()), [previous])
            self.assertEqual(previous.read_bytes(), b"last good")


@unittest.skipUnless(TEST_DB, "needs disposable PostgreSQL")
class EventTest(unittest.IsolatedAsyncioTestCase):
    async def test_duplicate_replacement_and_revoke(self):
        async with await psycopg.AsyncConnection.connect(TEST_DB) as db:
            channel = "test_" + uuid4().hex[:12]
            generation = uuid4()
            await db.execute("insert into music.channels(id,generation,status) values(%s,%s,'approved')",
                             (channel, generation))
            await db.execute("insert into music.imports(generation,title) values(%s,'sample')", (generation,))
            message = SimpleNamespace(id=13, document=SimpleNamespace(id=45), audio=True, date=datetime.now(UTC),
                                      file=SimpleNamespace(ext=".mp3", title="Song", performer="A", size=5, duration=12))

            async def jobs():
                return await (await db.execute("select job from music.collect_jobs where generation=%s",
                                               (generation,))).fetchall()

            await enqueue(db, generation, message)
            first = await jobs()
            self.assertEqual(len(first), 1)
            await enqueue(db, generation, message)
            self.assertEqual(await jobs(), first)
            message.document.id += 1
            await enqueue(db, generation, message)
            self.assertNotEqual(await jobs(), first)
            await db.execute("update music.channels set status='rejected' where generation=%s", (generation,))
            self.assertFalse(await jobs())
            await db.rollback()

    async def test_sse_signals_committed_jobs_and_reconnect(self):
        import asyncio
        from api.main import events
        from psycopg.conninfo import conninfo_to_dict

        params = conninfo_to_dict(TEST_DB)
        # Match the bridge container, which connects via PG* environment variables.
        env = {"PG" + key.upper(): value for key, value in params.items()}
        env["PGDATABASE"] = params["dbname"]
        with patch.dict(os.environ, env):
            async with await psycopg.AsyncConnection.connect(TEST_DB, autocommit=True) as db:
                stream = (await events()).body_iterator
                try:
                    self.assertIn("data: ready", await anext(stream))
                    await db.execute("notify songs")
                    self.assertIn("data: ready", await asyncio.wait_for(anext(stream), 3))
                finally:
                    await stream.aclose()
