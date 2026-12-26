"""Private SSE and media transport for the Go worker."""
import hmac
import os
from uuid import UUID

import psycopg
from fastapi import Depends, FastAPI, Header, HTTPException, Response
from fastapi.responses import StreamingResponse

from telegram import lifespan


def authorize(authorization: str = Header("")):
    token = os.environ["COLLECTOR_TOKEN"]
    if not token or not hmac.compare_digest(authorization.encode(), f"Bearer {token}".encode()):
        raise HTTPException(401)


app = FastAPI(lifespan=lifespan, dependencies=[Depends(authorize)], docs_url=None,
              redoc_url=None, openapi_url=None)


@app.get("/events")
async def events():
    async def stream():
        async with await psycopg.AsyncConnection.connect(autocommit=True) as db:
            await db.execute("listen songs")
            # Always drain after LISTEN, including on reconnect, so wakeups cannot be lost.
            yield "event: songs\ndata: ready\n\n"
            while True:
                async for _ in db.notifies(timeout=15, stop_after=1):
                    yield "event: songs\ndata: ready\n\n"
                yield ": keepalive\n\n"

    return StreamingResponse(stream(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})


@app.get("/media/{generation}/{mid}/{document}")
async def media(generation: UUID, mid: int, document: int, thumb: bool = False):
    peer = app.state.peers.get(generation)
    if not peer:
        raise HTTPException(503)
    tg = app.state.tg
    message = await tg.get_messages(peer, ids=mid)
    if not message or not message.audio or message.document.id != document:
        raise HTTPException(404)
    if thumb:
        data = await tg.download_media(message, file=bytes, thumb=-1) if message.document.thumbs else None
        return Response(data, status_code=200 if data else 204, media_type="image/jpeg")
    return StreamingResponse(tg.iter_download(message.media), media_type="application/octet-stream",
                             headers={"Content-Length": str(message.file.size)})
