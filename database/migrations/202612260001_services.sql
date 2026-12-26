begin;
alter table music.email_links add column delivery_origin text;
create table music.collect_jobs (
    generation uuid not null,
    id bigint not null,
    job bigint generated always as identity unique,
    attempts integer not null default 0,
    ready_at timestamptz not null default now(),
    primary key (generation, id),
    foreign key (generation, id) references music.import_tracks on delete cascade
);
create index collect_due on music.collect_jobs (ready_at, job) where attempts < 8;

create function music.signal_work() returns trigger language plpgsql set search_path = pg_catalog as $$
begin
    perform pg_notify(tg_argv[0], '');
    return null;
end;
$$;
create trigger queued after insert or update of job on music.collect_jobs
    for each statement execute function music.signal_work('songs');
create trigger channels_updated after insert or delete or update of status, generation on music.channels
    for each statement execute function music.signal_work('sources');
create trigger check_requested after insert or update on music.channel_checks
    for each row when (new.status = 'queued') execute function music.signal_work('checks');
create trigger mail_requested after insert or update on music.email_links
    for each row when (new.delivery_origin is not null) execute function music.signal_work('mail');

-- Existing tracks are already playable. Queue them for enrichment without replacing their audio.
insert into music.collect_jobs(generation,id)
    select generation,id from music.import_tracks where document_id is not null
    order by id desc;
commit;
