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


def schema(section, file, snapshot):
    file.flush()
    env = {**os.environ, **{"PG" + k.upper(): v for k, v in web.items()}}
    env["PGDATABASE"] = web["dbname"]
    subprocess.run(["pg_dump", "--schema=music", "--schema-only", "--no-owner", "--no-acl",
                    "--snapshot=" + snapshot, "--section=" + section], env=env, stdout=file, check=True)


with psycopg.connect(**web) as db, psycopg.connect(**sync) as worker, output.open("xb") as file:
    db.execute("set transaction isolation level repeatable read, read only")
    snapshot = db.execute("select pg_export_snapshot()").fetchone()[0]
    worker.execute("set transaction isolation level repeatable read, read only")
    worker.execute(sql.SQL("set transaction snapshot {}").format(sql.Literal(snapshot)))
    schema("pre-data", file, snapshot)
    for (name,) in db.execute("select tablename from pg_tables where schemaname='music' order by 1"):
        conn = worker if name == "media_deletions" else db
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
    # Restricted app roles cannot SELECT the sequence. Never reuse an existing ID.
    file.write(b"SELECT setval('music.notifications_id_seq', coalesce(max(id),1), max(id) is not null) FROM music.notifications;\n")
    schema("post-data", file, snapshot)
