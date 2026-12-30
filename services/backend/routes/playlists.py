from typing import Annotated

from fastapi import HTTPException, Request
from pydantic import BaseModel, Field, StringConstraints

from accounts import CHANNEL_ACCESS, DB, Selection, User, Visibility, api, limit, one, rows

TrackKey = Annotated[str, StringConstraints(pattern=r"^[a-z0-9_]{1,64}:[1-9][0-9]{0,18}$")]
PlaylistId = Annotated[str, StringConstraints(
    max_length=1024, pattern=r"^(user-[a-f0-9-]{36}|(artist|genre|decade|mix)-([A-Za-z0-9_~!.*'()-]|%[0-9A-F]{2})+)$"
)]


class PlaylistVisibility(BaseModel):
    visibility: Visibility


class PlaylistInput(PlaylistVisibility):
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100, pattern=r"^[^\x00]+$")]
    tracks: list[TrackKey] = Field(max_length=1000)


async def catalog_playlists(db, user_id):
    # Recheck source access even for owners. A playlist never grants channel access.
    return await rows(db, f"""
        select p.id, p.name, p.visibility, p.is_liked, coalesce(p.owner_id = %s, false) as owned,
               u.username as creator, case when p.is_liked then array(
                   select favorite.channel_id || ':' || favorite.track_id
                   from music.favorites favorite join music.channels c on c.id = favorite.channel_id
                   where favorite.user_id = p.owner_id and {CHANNEL_ACCESS}
                     and (c.visibility = 'public' or p.owner_id = %s)
                   order by favorite.channel_id, favorite.track_id
               ) else array(
                   select t.channel_id || ':' || t.track_id
                   from music.playlist_tracks t join music.channels c on c.id = t.channel_id
                   where t.playlist_id = p.id and {CHANNEL_ACCESS}
                     and (p.visibility = 'private' or c.visibility = 'public')
                   order by t.channel_id, t.track_id
               ) end as tracks
        from music.playlists p join music.users u on u.id = p.owner_id
        where p.visibility = 'public' or p.owner_id = %s
        order by owned desc, p.is_liked desc, p.created_at desc, p.id
        """, (user_id,) * 7)


async def validate_tracks(request, db, user_id, body):
    keys = list(dict.fromkeys(body.tracks))
    channels, ids = [], []
    for key in keys:
        channel, tid = key.split(":")
        if int(tid) > 2**63 - 1:
            raise HTTPException(422, "Invalid track ID.")
        channels.append(channel)
        ids.append(int(tid))
    sources = await rows(db, f"""
        select c.id, c.generation, c.visibility, i.generation is not null as imported
        from music.channels c left join music.imports i using (generation)
        where c.id = any(%s) and {CHANNEL_ACCESS} order by c.id for share of c
        """, (channels, user_id, user_id))
    if len(sources) != len(set(channels)):
        raise HTTPException(404, "A selected track is no longer available.")
    if body.visibility == "public" and any(c["visibility"] != "public" for c in sources):
        raise HTTPException(422, "Remove private channel tracks before making this playlist public.")
    found = await rows(db, """
        select c.id || ':' || t.id as key from unnest(%s::text[], %s::bigint[]) k(channel, tid)
        join music.channels c on c.id = k.channel
        join music.import_tracks t on t.generation = c.generation and t.id = k.tid
        """, (channels, ids))
    remaining = set(keys) - {row["key"] for row in found}
    for source in sources:
        if not source["imported"]:
            library, _ = await request.app.state.managed_library(request, source)
            if library:
                remaining.difference_update(f"{source['id']}:{tid}" for tid in library.tracks)
    if remaining:
        raise HTTPException(404, "A selected track is no longer available.")
    return channels, ids


async def save_playlist(request, db, user_id, body, playlist_id=None):
    async with db.transaction():
        if playlist_id and not await one(db, """
            select id from music.playlists where id = %s and owner_id = %s and not is_liked for update
            """, (playlist_id, user_id)):
            raise HTTPException(404, "Playlist not found.")
        channels, ids = await validate_tracks(request, db, user_id, body)
        if playlist_id:
            await db.execute("update music.playlists set name = %s, visibility = %s where id = %s",
                             (body.name, body.visibility, playlist_id))
            if body.visibility == "private":
                await db.execute("delete from music.playlist_follows where custom_id = %s and user_id <> %s",
                                 (playlist_id, user_id))
            await db.execute("delete from music.playlist_tracks where playlist_id = %s", (playlist_id,))
        else:
            playlist_id = (await one(db, """
                insert into music.playlists (owner_id, name, visibility) values (%s, %s, %s) returning id
                """, (user_id, body.name, body.visibility)))["id"]
        await db.execute("""
            insert into music.playlist_tracks (playlist_id, channel_id, track_id)
            select %s, channel, tid from unnest(%s::text[], %s::bigint[]) k(channel, tid)
            """, (playlist_id, channels, ids))
    return {"id": playlist_id}


@api.post("/playlists", status_code=201)
async def create_playlist(body: PlaylistInput, request: Request, db: DB, user: User):
    await limit(request, db, "create-playlist", 60, user["id"])
    return await save_playlist(request, db, user["id"], body)


@api.put("/playlists/{playlist_id}")
async def edit_playlist(playlist_id: PlaylistId, body: PlaylistInput, request: Request, db: DB, user: User):
    return await save_playlist(request, db, user["id"], body, playlist_id)


@api.delete("/playlists/{playlist_id}")
async def delete_playlist(playlist_id: PlaylistId, db: DB, user: User):
    if not await one(db, "delete from music.playlists where id = %s and owner_id = %s and not is_liked returning id",
                     (playlist_id, user["id"])):
        raise HTTPException(404, "Playlist not found.")
    return {"ok": True}


@api.patch("/playlists/{playlist_id}/visibility")
async def liked_visibility(playlist_id: PlaylistId, body: PlaylistVisibility, db: DB, user: User):
    async with db.transaction():
        if not await one(db, """
            update music.playlists set visibility = %s
            where id = %s and owner_id = %s and is_liked returning id
            """, (body.visibility, playlist_id, user["id"])):
            raise HTTPException(404, "Playlist not found.")
        if body.visibility == "private":
            await db.execute("delete from music.playlist_follows where custom_id = %s and user_id <> %s",
                             (playlist_id, user["id"]))
    return {"visibility": body.visibility}


@api.put("/playlist-follows")
async def follow_playlist(playlist_id: PlaylistId, db: DB, user: User):
    async with db.transaction():
        if playlist_id.startswith("user-") and not await one(db, """
            select id from music.playlists where id = %s and (visibility = 'public' or owner_id = %s) for share
            """, (playlist_id, user["id"])):
            raise HTTPException(404, "Playlist not found.")
        await db.execute("""
            insert into music.playlist_follows (user_id, playlist_id) values (%s, %s) on conflict do nothing
            """, (user["id"], playlist_id))
    return {"ok": True}


@api.patch("/playlist-follows")
async def select_playlist(playlist_id: PlaylistId, body: Selection, db: DB, user: User):
    if not await one(db, """
        update music.playlist_follows set selected = %s where user_id = %s and playlist_id = %s returning playlist_id
        """, (body.selected, user["id"], playlist_id)):
        raise HTTPException(404, "You are no longer following this playlist.")
    return {"ok": True}


@api.delete("/playlist-follows")
async def unfollow_playlist(playlist_id: PlaylistId, db: DB, user: User):
    await db.execute("delete from music.playlist_follows where user_id = %s and playlist_id = %s",
                     (user["id"], playlist_id))
    return {"ok": True}
