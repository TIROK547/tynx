"""Deliver queued account emails. Only hashes of usable links enter Postgres."""
import asyncio
import hashlib
import os
import secrets

import httpx
import psycopg
from psycopg.rows import dict_row


async def deliver(db, client):
    async with db.transaction():
        row = await (await db.execute("""
            select * from music.email_links where delivery_origin is not null and expires_at > now()
            order by expires_at limit 1 for update skip locked
        """)).fetchone()
        if not row:
            return False
        token = secrets.token_urlsafe(32)
        purpose = row["purpose"]
        label = "Verify your recovery email" if purpose == "verify" else "Reset your password"
        response = await client.post("https://api.resend.com/emails", headers={
            "Authorization": "Bearer " + os.environ["RESEND_API_KEY"],
        }, json={
            "from": os.environ["RECOVERY_FROM"], "to": [row["email"]], "subject": f"{label} · tynx",
            "text": f"{label}: {row['delivery_origin']}/#account?{purpose}={token}\n\nThis link expires in 30 minutes.",
        })
        response.raise_for_status()
        await db.execute("""update music.email_links set delivery_origin = null, token_hash = %s
                            where token_hash = %s""", (hashlib.sha256(token.encode()).hexdigest(), row["token_hash"]))
    return True


async def main():
    async with await psycopg.AsyncConnection.connect(autocommit=True, row_factory=dict_row) as db, \
            httpx.AsyncClient(timeout=10) as client:
        await db.execute("listen mail")
        while True:
            try:
                while await deliver(db, client):
                    pass
                async for _ in db.notifies(stop_after=1):
                    break
            except httpx.HTTPError as error:
                print("Mail failed", type(error).__name__, flush=True)
                await asyncio.sleep(60)


if __name__ == "__main__":
    asyncio.run(main())
