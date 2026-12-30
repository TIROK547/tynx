-- Run with psql -v channel=example -v track_id=123 -f scripts/rescan_lyrics.sql
-- Only queue an existing playable document from the active channel generation.
\set ON_ERROR_STOP on
with requested as (
    update music.import_tracks t
    set data = t.data || '{"rescan_lyrics":true}'::jsonb
    from music.channels c
    where t.generation = c.generation and c.status = 'approved'
      and c.id = :'channel' and t.id = :'track_id'::bigint
      and t.document_id is not null and t.data->>'audio_url' is not null
    returning t.generation, t.id
)
insert into music.collect_jobs(generation, id)
select generation, id from requested
on conflict (generation, id) do update set attempts = 0, ready_at = now(), job = default;
