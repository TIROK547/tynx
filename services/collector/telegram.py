"""Translate Telethon push updates into durable tracks and queue entries."""
import asyncio
import logging
import os
import signal
from contextlib import asynccontextmanager, suppress

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from psycopg_pool import AsyncConnectionPool
from telethon import TelegramClient, events
from telethon.sessions import StringSession
from telethon.tl.types import InputMessagesFilterMusic

from queries import one, rows
from scripts.collect import CHANNEL_FIELDS, check_channel_data, telegram_entity
from scripts.sync_library import track_metadata

log = logging.getLogger(__name__)


async def enqueue(db, generation, message):
    if not message.audio or not message.document:
        return
    track, _ = track_metadata(message, "")
    async with db.transaction():
        updated = await one(db, """
            insert into music.import_tracks as t (generation,id,document_id,data,seen_at)
            select generation,%s,%s,%s,now() from music.imports where generation=%s
            on conflict(generation,id) do update set document_id=excluded.document_id,
                data=excluded.data,seen_at=now(),requested_at=null
            where t.document_id is distinct from excluded.document_id returning id
        """, (track.id, message.document.id, Jsonb(track.model_dump(mode="json")), generation))
        if not updated:
            return
        await db.execute("""
            insert into music.collect_jobs(generation,id) values (%s,%s)
            on conflict(generation,id) do update set job=default,attempts=0,ready_at=now()
        """, (generation, track.id))
        await db.execute("""
            insert into music.notifications(user_id,channel_id,generation,track_id,title)
            select f.user_id,c.id,c.generation,%s,%s from music.follows f
            join music.channels c on c.id=f.channel_id
            where c.generation=%s and c.status='approved' and f.notify_since<=%s
            and (c.visibility='public' or f.user_id=c.owner_id or f.invited)
            on conflict do nothing
        """, (track.id, track.title, generation, message.date))


async def reconcile(app, db):
    tg = app.state.tg
    approved = await rows(db, f"select {CHANNEL_FIELDS} from music.channels c where status='approved'")
    active = {c["generation"] for c in approved}
    for generation in list(app.state.peers):
        if generation not in active:
            del app.state.peers[generation]
    for channel in approved:
        generation = channel["generation"]
        if generation in app.state.peers:
            continue
        try:
            peer = await telegram_entity(tg, db, channel, {})
            if getattr(peer, "left", False):
                log.warning("Join the channel with the sync account to receive push updates: %s", generation)
            await db.execute("""insert into music.imports(generation,title) values (%s,%s)
                on conflict(generation) do update set title=excluded.title""", (generation, peer.title))
            # Subscribe before the one-time history recovery. Duplicates are harmless.
            app.state.peers[generation] = peer
            known = {r["id"]: r["document_id"] for r in await rows(db,
                "select id,document_id from music.import_tracks where generation=%s", (generation,))}
            async for message in tg.iter_messages(peer, filter=InputMessagesFilterMusic):
                if message.document and known.get(message.id) != message.document.id:
                    await enqueue(db, generation, message)
        except Exception as error:
            app.state.peers.pop(generation, None)
            log.warning("Channel recovery failed %s (%s)", generation, type(error).__name__)


async def checks(tg, db):
    while check := await one(db, """
        select coalesce(c.id,ch.source_id) as id,c.telegram_channel_id,
            coalesce(c.telegram_invite,ch.source_invite) as telegram_invite,ch.job_id,ch.offset_id
        from music.channel_checks ch left join music.channels c on c.id=ch.channel_id
        where ch.status='queued' order by ch.updated_at limit 1
    """):
        await check_channel_data(tg, db, check)


async def watch(app):
    async with await psycopg.AsyncConnection.connect(autocommit=True, row_factory=dict_row) as db:
        await db.execute("listen sources")
        await db.execute("listen checks")
        await reconcile(app, db)
        await checks(app.state.tg, db)
        while True:
            # Release the listener connection before running any SQL on it.
            async for notice in db.notifies(stop_after=1):
                break
            if notice.channel == "sources":
                await reconcile(app, db)
            else:
                await checks(app.state.tg, db)


@asynccontextmanager
async def lifespan(app):
    tg = TelegramClient(StringSession(os.environ["TG_SESSION"]), int(os.environ["API_ID"]),
                        os.environ["API_HASH"], sequential_updates=True, auto_reconnect=False)
    app.state.tg = tg
    app.state.peers = {}
    async with AsyncConnectionPool(open=False, min_size=1, max_size=4, kwargs={"autocommit": True}) as pool:
        @tg.on(events.NewMessage())
        @tg.on(events.MessageEdited())
        @tg.on(events.MessageDeleted())
        async def change(event):
            for generation, peer in list(app.state.peers.items()):
                if event.chat_id != -(10**12 + peer.id):
                    continue
                async with pool.connection() as db:
                    if isinstance(event, events.MessageDeleted.Event):
                        await db.execute("delete from music.import_tracks where generation=%s and id=any(%s)",
                                         (generation, event.deleted_ids))
                    else:
                        await enqueue(db, generation, event.message)

        await tg.connect()
        if not await tg.is_user_authorized():
            raise RuntimeError("Telegram session is unauthorized")
        # A lost event source must restart and recover history instead of silently serving stale SSE.
        def restart(_):
            log.error("Event source disconnected, restarting Telegram adapter")
            os.kill(os.getpid(), signal.SIGTERM)

        task = asyncio.create_task(watch(app))
        disconnected = tg.disconnected
        task.add_done_callback(restart)
        disconnected.add_done_callback(restart)
        try:
            yield
        finally:
            task.remove_done_callback(restart)
            disconnected.remove_done_callback(restart)
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task
            await tg.disconnect()
