"""Resumable metadata scans and sequential audio uploads for managed channels."""
import asyncio
import logging
import os
from contextlib import contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory

import psycopg
from botocore.exceptions import ClientError
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from pydantic import AnyHttpUrl
from telethon import TelegramClient
from telethon.sessions import StringSession
from telethon.tl.types import Channel, InputMessagesFilterMusic, PeerChannel

from queries import one, rows
from library import PublishedTrack
from scripts.sync_library import (
    PrivateChannelMembershipRequired, S3Bucket, download_telegram_media, private_invite_entity,
    publish_track, resolve_private_invite, stored_music_tags, track_metadata,
)
from storage import S3_PREFIX, channel_prefix

logger = logging.getLogger(__name__)
SCAN_PAGE = 20
LOCK = 672934609  # Also used by the legacy managed importer during cutover.
CHANNEL_FIELDS = "c.id, c.generation, c.tier, c.telegram_invite, c.telegram_channel_id"
MISSING_OBJECT = {"404", "NoSuchKey", "NotFound"}
CHECK_PAGE = 300


@contextmanager
def collector_bucket():
    bucket = S3Bucket(
        os.environ["S3_ENDPOINT_URL"].rstrip("/"), os.environ["S3_BUCKET"],
        os.getenv("S3_REGION") or "ir", os.environ["S3_ACCESS_KEY_ID"], os.environ["S3_SECRET_ACCESS_KEY"],
        private=True,
    )
    try:
        yield bucket
    finally:
        bucket.client.close()


async def telegram_entity(tg, db, channel, cache, *, inspect_only=False):
    name = channel["id"]
    if name not in cache:
        if channel["telegram_invite"]:
            invite = channel["telegram_invite"]
            entity = (await private_invite_entity(tg, invite) if inspect_only
                      else await resolve_private_invite(tg, db, name, channel["generation"], invite))
        elif channel["telegram_channel_id"]:
            peer_id = channel["telegram_channel_id"]
            try:
                entity = await tg.get_entity(PeerChannel(peer_id))
            except ValueError:
                entity = None
                async for dialog in tg.iter_dialogs():
                    if isinstance(dialog.entity, Channel) and dialog.entity.id == peer_id:
                        entity = dialog.entity
                        break
        else:
            entity = await tg.get_entity(name)
        if not isinstance(entity, Channel) or not entity.broadcast:
            raise ValueError("Telegram channel is unavailable")
        cache[name] = entity
    return cache[name]


async def check_channel_data(tg, db, check):
    try:
        async with asyncio.timeout(18):
            entity = await telegram_entity(tg, db, check, {}, inspect_only=True)
            offset = check["offset_id"]
            posts = tracks = seconds = size = missing = 0
            async for message in tg.iter_messages(
                entity, filter=InputMessagesFilterMusic, offset_id=offset, limit=CHECK_PAGE,
            ):
                offset = message.id
                posts += 1
                if message.file and message.document:
                    tracks += 1
                    seconds += message.file.duration or 0
                    size += message.file.size or 0
                    missing += not message.file.duration
    except Exception as error:
        logger.warning("Telegram data check failed (%s)", type(error).__name__)
        message = ("The Telegram sync account must be a member of this channel."
                   if isinstance(error, PrivateChannelMembershipRequired)
                   else "Could not read the Telegram channel. Check its link and sync account, then retry.")
        await db.execute("""
            update music.channel_checks set status = 'failed', source_invite = null, error = %s, updated_at = now()
            where job_id = %s
            """, (message, check["job_id"]))
        return
    more = posts == CHECK_PAGE
    await db.execute("""
        update music.channel_checks set status = %s, offset_id = %s, tracks = tracks + %s,
            seconds = seconds + %s, bytes = bytes + %s, missing_duration = missing_duration + %s, updated_at = now(),
            source_invite = case when %s then source_invite end
        where job_id = %s
        """, ("queued" if more else "complete", offset, tracks, seconds, size, missing, more, check["job_id"]))


async def seed_import(db, storage, channel, prefix):
    try:
        library = await asyncio.to_thread(storage.read_index, f"{prefix}/index.json")
    except ClientError as error:
        if error.response["Error"]["Code"] not in MISSING_OBJECT:
            raise
        library = None
    if library and library.channel != channel["id"]:
        raise ValueError("Stored index does not match the channel")
    generation = channel["generation"]
    async with db.transaction():
        if not await one(db, """
            select id from music.channels where generation = %s and status = 'approved' for share
            """, (generation,)):
            return
        await db.execute("""
            insert into music.imports (generation, title, photo_url)
            values (%s, %s, %s)
            """, (generation, library.channel_title if library else "",
                  str(library.photo_url) if library and library.photo_url else None))
        if library and library.tracks:
            async with db.cursor() as cursor:
                await cursor.executemany("""
                    insert into music.import_tracks (generation, id, data) values (%s, %s, %s)
                    """, [(generation, track.id, Jsonb(track.model_dump(mode="json"))) for track in library.tracks.values()])


async def discover_page(tg, db, storage, channel, entity, prefix, deadline):
    generation = channel["generation"]
    state = await one(db, "select * from music.imports where generation = %s", (generation,))
    if state is None:
        return

    # Start a new snapshot at the newest message, then resume older pages by message ID.
    cycle = state["scan_started"] or (await one(db, "select now() as ts"))["ts"]
    messages = [message async for message in tg.iter_messages(
        entity, filter=InputMessagesFilterMusic, offset_id=state["scan_before"], limit=SCAN_PAGE,
    )]
    photo_id, photo_url = state["photo_id"], state["photo_url"]
    if not state["scan_before"]:
        current_photo = getattr(entity.photo, "photo_id", None)
        if photo_id != current_photo or (current_photo is None and photo_url):
            try:
                photo = await tg.download_profile_photo(entity, file=bytes) if current_photo else None
                if photo:
                    key = f"{prefix}/avatar/{current_photo}.jpg"
                    await asyncio.to_thread(storage.upload_bytes, key, photo, "image/jpeg")
                    photo_id, photo_url = current_photo, storage.url(key)
                elif current_photo is None:
                    photo_id = photo_url = None
            except Exception as error:
                logger.warning("Telegram avatar import failed (%s)", type(error).__name__)

    ids = [message.id for message in messages]
    previous = {row["id"]: row for row in await rows(db, """
        select id, document_id, data from music.import_tracks where generation = %s and id = any(%s)
        """, (generation, ids))}
    # When a recent complete scan already saw the entire newest page, skip
    # the remaining history. A partial look must never prune older tracks.
    if (not state["scan_started"] and len(messages) == SCAN_PAGE
            and all(m.document and m.id in previous and previous[m.id]["document_id"] == m.document.id
                    for m in messages)
            and not await one(db, """
                select 1 from music.import_tracks where generation = %s
                and (seen_at is null or seen_at < now() - interval '24 hours') limit 1
                """, (generation,))):
        await db.execute("""
            update music.imports set title = %s, photo_id = %s, photo_url = %s,
                scan_at = now() + interval '30 minutes' where generation = %s
            """, (entity.title, photo_id, photo_url, generation))
        return

    replaced = []
    cursor = 0
    processed = 0
    for message in messages:
        if processed and asyncio.get_running_loop().time() >= deadline:
            break
        cursor = message.id
        processed += 1
        if not message.file or not message.document:
            continue
        track, base = track_metadata(message, prefix)
        prior = previous.get(message.id)
        if prior and (prior["document_id"] == message.document.id or (
            prior["document_id"] is None and (prior["data"].get("audio_url") or "").startswith(storage.url(base) + "/")
        )):
            saved = PublishedTrack.model_validate(prior["data"])
            track.audio_url = saved.audio_url
            track.cover_url, track.cover_version = saved.cover_url, saved.cover_version
            track.cover = saved.cover
            track.duration = track.duration or saved.duration
            track.genre, track.release_year = saved.genre, saved.release_year
            if (track.title, track.artist) == (saved.title, saved.artist):
                track.metadata_version = saved.metadata_version
                track.official, track.metadata_retry_at = saved.official, saved.metadata_retry_at
            elif saved.official:
                replaced.append(saved.official.model_dump(mode="json"))
        elif prior:
            replaced.append(prior["data"])
        if not track.cover and message.document.thumbs:
            try:
                async with asyncio.timeout(5):
                    image = await download_telegram_media(tg, message)
                    if isinstance(image, bytes) and image:
                        key = f"{base}/cover.jpg"
                        await asyncio.to_thread(storage.upload_bytes, key, image, "image/jpeg")
                        track.cover_url, track.cover = AnyHttpUrl(storage.url(key)), True
            except Exception as error:
                logger.warning("Track thumbnail import failed (%s)", type(error).__name__)

        async with db.transaction():
            saved = await one(db, """
                insert into music.import_tracks as existing (generation, id, document_id, data, seen_at)
                select generation, %s, %s, %s, %s from music.imports where generation = %s
                on conflict (generation, id) do update set document_id = excluded.document_id,
                    data = excluded.data, seen_at = excluded.seen_at,
                    attempts = case when existing.document_id = excluded.document_id then existing.attempts else 0 end,
                    retry_at = case when existing.document_id = excluded.document_id then existing.retry_at else now() end
                returning id
                """, (message.id, message.document.id, Jsonb(track.model_dump(mode="json")), cycle, generation))
            if saved and not prior:
                await db.execute("""
                    insert into music.notifications (user_id, channel_id, generation, track_id, title)
                    select f.user_id, c.id, c.generation, %s, %s
                    from music.follows f join music.channels c on c.id = f.channel_id
                    where c.generation = %s and c.status = 'approved' and f.notify_since <= %s
                        and (c.visibility = 'public' or f.user_id = c.owner_id or f.invited)
                    on conflict do nothing
                    """, (message.id, track.title, generation, message.date))

    async with db.transaction():
        more = processed < len(messages) or len(messages) == SCAN_PAGE
        await db.execute("""
            update music.imports set title = %s, photo_id = %s, photo_url = %s,
                scan_before = %s, scan_started = %s,
                scan_at = now() + case when %s then interval '0' else interval '30 minutes' end
            where generation = %s
            """, (entity.title, photo_id, photo_url, cursor if more else 0, cycle if more else None, more, generation))
        if not more:
            deleted = await rows(db, """
                delete from music.import_tracks where generation = %s and seen_at is distinct from %s returning data
                """, (generation, cycle))
            replaced.extend(row["data"] for row in deleted)

    retired_keys = {
        storage.key(AnyHttpUrl(url)) for track in replaced
        for url in (track.get("audio_url"), track.get("cover_url"), (track.get("official") or {}).get("cover_url"))
        if url and url.startswith(storage.url(prefix + "/tracks/"))
    }
    if retired_keys:
        await asyncio.to_thread(storage.delete_objects, sorted(retired_keys))


async def next_audio(tg, db, storage, cache, *, priority_only=False):
    job = await one(db, f"""
        with next as (
            select t.generation, t.id
            from music.import_tracks t join music.channels c using (generation)
            where c.status = 'approved' and t.data->>'audio_url' is null and t.retry_at <= now()
            and (not %s or t.requested_at is not null)
            order by t.requested_at desc nulls last, t.id desc, t.generation limit 1
            for update of t skip locked
        )
        update music.import_tracks t set attempts = least(t.attempts + 1, 8),
            retry_at = now() + least(1800, 120 * (1 << t.attempts)) * interval '1 second'
        from next, music.channels c
        where t.generation = next.generation and t.id = next.id and c.generation = t.generation
        returning {CHANNEL_FIELDS}, t.id as track_id, t.document_id, t.data
        """, (priority_only,))
    if not job:
        return False
    try:
        entity = await telegram_entity(tg, db, job, cache)
        message = await tg.get_messages(entity, ids=job["track_id"])
        if message is None or not message.document or message.document.id != job["document_id"]:
            # Reconcile a removed or replaced post on the next scan.
            await db.execute("update music.imports set scan_at = now() where generation = %s", (job["generation"],))
            return True

        prefix = channel_prefix(job["id"], job["generation"])
        _, base = track_metadata(message, prefix)
        existing = await asyncio.to_thread(storage.list_objects, f"{base}/")
        with TemporaryDirectory(prefix="tynx-track-") as directory:
            track = await publish_track(tg, message, storage, existing, prefix, Path(directory),
                                        PublishedTrack.model_validate(job["data"]))
        await db.execute("""
            update music.import_tracks set data = %s, attempts = 0, requested_at = null, retry_at = now()
            where generation = %s and id = %s and document_id = %s
            """, (Jsonb(track.model_dump(mode="json")), job["generation"], job["track_id"], job["document_id"]))
    except Exception as error:
        logger.warning("Telegram audio import failed (%s)", type(error).__name__)
    return True


async def index_public_track(db, storage):
    # Older imports lack tags. Inspect one stored file per spare tick, without
    # downloading the whole library or holding a transaction during S3 reads.
    row = await one(db, """
        select c.id as channel, t.generation, t.id, t.data from music.import_tracks t
        join music.channels c using (generation)
        where c.status = 'approved' and c.visibility = 'public'
          and t.data->>'audio_url' is not null and t.data->>'genre' is null
        order by random() limit 1
        """)
    if not row:
        return
    track = PublishedTrack.model_validate(row["data"])
    prefix = channel_prefix(row["channel"], row["generation"]) + "/tracks/"
    if not str(track.audio_url).startswith(storage.url(prefix)):
        return
    key = storage.key(track.audio_url)
    genre, year = await asyncio.to_thread(stored_music_tags, storage, key, track.size)
    await db.execute("""
        update music.import_tracks set data = data || %s
        where generation = %s and id = %s and data->>'audio_url' = %s
        """, (Jsonb({"genre": genre, "release_year": year}), row["generation"], row["id"], str(track.audio_url)))


async def maintain_storage(db, storage):
    retired = await one(db, "select channel_id, generation from music.media_deletions limit 1")
    if retired:
        prefix = channel_prefix(retired["channel_id"], retired["generation"]) + "/"
        objects = await asyncio.to_thread(storage.list_objects, prefix)
        await asyncio.to_thread(storage.delete_objects, list(objects))
        await db.execute("delete from music.media_deletions where generation = %s", (retired["generation"],))
