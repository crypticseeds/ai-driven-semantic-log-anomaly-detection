"""Live log WebSocket endpoint."""

import asyncio
from typing import Annotated

from fastapi import APIRouter, Query, WebSocket

from app.services.live_log_feed import LiveLogSubscription, live_log_feed

router = APIRouter(prefix="/api/v1/logs", tags=["logs"])


@router.websocket("/live")
async def live_logs(
    websocket: WebSocket,
    last_sequence: Annotated[
        int | None, Query(description="Last event sequence the client rendered")
    ] = None,
    last_epoch: Annotated[
        str | None, Query(description="Epoch of the feed that numbered last_sequence")
    ] = None,
):
    """Stream newly ingested logs to the browser.

    The first message is either the events missed since ``last_sequence`` when
    it was numbered by ``last_epoch`` (nothing the client already rendered is
    repeated) or a ``reset`` event telling the client to load a snapshot through
    ``/api/v1/logs/search``. Every later message is a ``log`` event carrying one
    ingested entry.
    """
    await websocket.accept()
    subscription = live_log_feed.subscribe(last_sequence, last_epoch)
    try:
        for event in subscription.backlog:
            await websocket.send_json(event)
        # Only a receive notices a client that went away while no log arrives
        # to send, so the connection ends whichever of the two finishes first.
        sender = asyncio.create_task(_stream(websocket, subscription))
        departure = asyncio.create_task(websocket.receive())
        try:
            done, _ = await asyncio.wait({sender, departure}, return_when=asyncio.FIRST_COMPLETED)
            if sender in done:
                sender.result()
        finally:
            sender.cancel()
            departure.cancel()
            # Reap both helpers. asyncio.wait keeps a cancellation of this task
            # as delivered, where gather would replace it with a bare one that
            # the server's cancel scope cannot recognise as its own.
            await asyncio.wait({sender, departure})
    finally:
        live_log_feed.unsubscribe(subscription)


async def _stream(websocket: WebSocket, subscription: LiveLogSubscription) -> None:
    """Forward every queued event until a send fails."""
    while True:
        await websocket.send_json(await subscription.queue.get())
