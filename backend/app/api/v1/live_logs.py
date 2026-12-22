"""Live log WebSocket endpoint."""

from typing import Annotated

from fastapi import APIRouter, Query, WebSocket

from app.services.live_log_feed import live_log_feed

router = APIRouter(prefix="/api/v1/logs", tags=["logs"])


@router.websocket("/live")
async def live_logs(
    websocket: WebSocket,
    last_sequence: Annotated[
        int | None, Query(description="Last event sequence the client rendered")
    ] = None,
):
    """Stream newly ingested logs to the browser.

    The first message is either the events missed since ``last_sequence`` (nothing
    the client already rendered is repeated) or a ``reset`` event telling the
    client to load a snapshot through ``/api/v1/logs/search``. Every later
    message is a ``log`` event carrying one ingested entry.
    """
    await websocket.accept()
    subscription = live_log_feed.subscribe(last_sequence)
    try:
        for event in subscription.backlog:
            await websocket.send_json(event)
        while True:
            await websocket.send_json(await subscription.queue.get())
    finally:
        live_log_feed.unsubscribe(subscription)
