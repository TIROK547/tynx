begin;

-- Keep a stable, followable playlist ID. The contents come from favorites.
alter table music.playlists add column is_liked boolean not null default false;
create unique index one_liked_playlist_per_user on music.playlists (owner_id) where is_liked;

create function music.create_liked_playlist() returns trigger
    language plpgsql set search_path = pg_catalog as $$
begin
    insert into music.playlists (owner_id, name, visibility, is_liked)
    values (new.id, 'Liked', 'public', true);
    return new;
end;
$$;
create trigger create_liked_playlist after insert on music.users
    for each row execute function music.create_liked_playlist();

insert into music.playlists (owner_id, name, visibility, is_liked)
    select id, 'Liked', 'public', true from music.users
    on conflict do nothing;

commit;
