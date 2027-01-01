"""Export the application schema with the two existing read-restricted roles."""
import os
import subprocess
import sys
from pathlib import Path

import psycopg
from psycopg import sql
from psycopg.conninfo import conninfo_to_dict

os.umask(0o077)
output = Path(sys.argv[1])
web = conninfo_to_dict(os.environ["SUPABASE_DB_URL"])
sync = conninfo_to_dict(os.environ["SUPABASE_SYNC_DB_URL"])
# Session mode is needed for pg_dump and exported snapshots.
web["port"] = sync["port"]
for config in (web, sync):
    config.update(sslmode="require", connect_timeout="15")


def schema(section, file, snapshot, tables):
    file.flush()
    # pg_dump locks tables even in schema-only mode. The web role cannot
    # lock the collector queue, so dump it separately in the same snapshot.
    parts = [(web, ["--schema=music", "--exclude-table=music.collect_jobs"])]
    if "collect_jobs" in tables:
        parts.append((sync, ["--table=music.collect_jobs"]))
    for role, filters in parts:
        env = {**os.environ, **{"PG" + k.upper(): v for k, v in role.items()}}
        env["PGDATABASE"] = role["dbname"]
        subprocess.run(["pg_dump", *filters, "--schema-only", "--no-owner", "--no-acl",
                        "--snapshot=" + snapshot, "--section=" + section], env=env, stdout=file, check=True)


with psycopg.connect(**web) as db, psycopg.connect(**sync) as worker, output.open("xb") as file:
    db.execute("set transaction isolation level repeatable read, read only")
    snapshot = db.execute("select pg_export_snapshot()").fetchone()[0]
    worker.execute("set transaction isolation level repeatable read, read only")
    worker.execute(sql.SQL("set transaction snapshot {}").format(sql.Literal(snapshot)))
    tables = [name for (name,) in db.execute("select tablename from pg_tables where schemaname='music' order by 1")]
    schema("pre-data", file, snapshot, tables)
    for name in tables:
        conn = worker if name in {"media_deletions", "collect_jobs"} else db
        cols = conn.execute("""select attname from pg_attribute where attrelid=%s::regclass
            and attnum>0 and not attisdropped and attgenerated='' order by attnum""", ("music." + name,))
        table = sql.SQL("{} ({})").format(sql.Identifier("music", name),
                                           sql.SQL(", ").join(sql.Identifier(c) for c, in cols))
        file.write(sql.SQL("COPY {} FROM stdin;\n").format(table).as_bytes(conn))
        with conn.cursor() as cur, cur.copy(sql.SQL("COPY {} TO stdout").format(table)) as stream:
            for chunk in stream:
                file.write(chunk)
        file.write(b"\\.\n")
        print(name, conn.execute(sql.SQL("SELECT count(*) FROM {}").format(sql.Identifier("music", name))).fetchone()[0])
    # Restricted app roles cannot SELECT the sequences. Never reuse an existing ID.
    file.write(b"SELECT setval('music.notifications_id_seq', coalesce(max(id),1), max(id) is not null) FROM music.notifications;\n")
    if "collect_jobs" in tables:
        file.write(b"SELECT setval('music.collect_jobs_job_seq', coalesce(max(job),1), max(job) is not null) FROM music.collect_jobs;\n")
    schema("post-data", file, snapshot, tables)
