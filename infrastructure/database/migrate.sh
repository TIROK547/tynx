#!/bin/sh
set -eu
sql() { psql -X -v ON_ERROR_STOP=1 "$@"; }
if [ "${1:-}" = restore ]; then
    if [ "$(sql -Atc "select to_regnamespace('music') is not null")" != f ]; then
        echo 'Restore requires an empty target database.' >&2
        exit 1
    fi
    pg_restore -d "$PGDATABASE" --no-owner --no-acl --exit-on-error --single-transaction
fi
if [ "$(sql -Atc "select to_regnamespace('music') is null")" = t ]; then
    for migration in "${MIGRATIONS:-/migrations}"/2026120*.sql; do
        sql -f "$migration"
    done
fi
if [ "$(sql -Atc "select to_regclass('music.channel_checks') is null")" = t ]; then
    echo 'Incomplete base schema. Restore a complete snapshot before continuing.' >&2
    exit 1
fi
if [ "$(sql -Atc "select to_regclass('music.collect_jobs') is null")" = t ]; then
    sql -f "${MIGRATIONS:-/migrations}/202612260001_services.sql"
fi
if [ "$(sql -Atc "select to_regclass('music.playlists') is null")" = t ]; then
    sql -f "${MIGRATIONS:-/migrations}/202612290001_playlists.sql"
fi
if [ "$(sql -Atc "select to_regclass('music.one_liked_playlist_per_user') is null")" = t ]; then
    sql -f "${MIGRATIONS:-/migrations}/202612300001_liked_playlists.sql"
fi
sql <<'SQL'
\getenv web WEB_PASSWORD
\getenv collector COLLECTOR_PASSWORD
\getenv backup BACKUP_PASSWORD
select format('create role %I login', name) from (values ('tynx_web'),('tynx_collector'),('tynx_backup')) as roles(name)
where not exists(select from pg_roles where rolname=name) \gexec
alter role tynx_web password :'web';
alter role tynx_collector password :'collector';
alter role tynx_backup password :'backup';
grant usage on schema music to tynx_web,tynx_collector,tynx_backup;
grant select on all tables in schema music to tynx_backup;
grant select on all sequences in schema music to tynx_backup;
grant select,insert,update,delete on music.users,music.sessions,music.auth_limits,music.email_links,
    music.blacklist,music.favorites,music.follows,music.listening,music.channels,music.channel_checks,
    music.notifications,music.playlists,music.playlist_tracks,music.playlist_follows to tynx_web;
grant usage on sequence music.notifications_id_seq to tynx_web;
grant select,delete on music.imports to tynx_web;
grant insert on music.media_deletions to tynx_web;
grant select,update(requested_at,retry_at,attempts) on music.import_tracks to tynx_web;
grant select,insert,update,delete on music.imports,music.import_tracks,music.collect_jobs to tynx_collector;
grant select,update on music.channel_checks to tynx_collector;
grant select,update(telegram_invite,telegram_channel_id,title) on music.channels to tynx_collector;
grant select on music.follows to tynx_collector;
grant insert on music.notifications to tynx_collector;
grant usage on all sequences in schema music to tynx_collector;
grant select,delete on music.media_deletions to tynx_collector;
SQL
