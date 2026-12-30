begin;

create table music.playlists (
    id text primary key default ('user-' || gen_random_uuid()::text),
    owner_id uuid not null references music.users on delete cascade,
    name text not null check (length(name) between 1 and 100),
    visibility text not null default 'private' check (visibility in ('private','public')),
    created_at timestamptz not null default now()
);
create index on music.playlists (owner_id);

-- Channel + message ID also works for channels still served from an S3 index.
create table music.playlist_tracks (
    playlist_id text not null references music.playlists on delete cascade,
    channel_id text not null references music.channels on delete cascade,
    track_id bigint not null check (track_id > 0),
    primary key (playlist_id, channel_id, track_id)
);
create index on music.playlist_tracks (channel_id);

-- Generated playlists have stable metadata keys but no row in music.playlists.
create table music.playlist_follows (
    user_id uuid not null references music.users on delete cascade,
    playlist_id text not null check (length(playlist_id) between 1 and 1024),
    custom_id text generated always as (case when playlist_id like 'user-%' then playlist_id end)
        stored references music.playlists on delete cascade,
    selected boolean not null default true,
    primary key (user_id, playlist_id)
);
create index on music.playlist_follows (custom_id);

create function music.prune_playlist_tracks() returns trigger
    language plpgsql set search_path = pg_catalog as $$
begin
    delete from music.playlist_tracks t using music.playlists p
    where t.channel_id = new.id and p.id = t.playlist_id
      and (new.status <> 'approved' or (new.visibility = 'private' and p.visibility = 'public'));
    return new;
end;
$$;
create trigger prune_playlist_tracks after update of visibility, status on music.channels
    for each row when (new.visibility = 'private' or new.status <> 'approved')
    execute function music.prune_playlist_tracks();

commit;
