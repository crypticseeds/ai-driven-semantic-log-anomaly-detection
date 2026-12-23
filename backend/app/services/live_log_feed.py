"""Fan-out of newly ingested logs to live WebSocket subscribers.

Ingestion runs on worker threads, so ``publish`` is thread-safe and only schedules
delivery onto each subscriber's event loop. Each subscriber owns a bounded queue;
a client that stops reading loses its oldest pending events instead of growing
without limit, and the client reloads through REST when it sees the sequence gap.
"""

import asyncio
import logging
import threading
from collections import deque
from contextlib import suppress
from dataclasses import dataclass
from datetime import UTC, datetime
from uuid import UUID, uuid4

from app.models.log import ProcessedLogEntry

logger = logging.getLogger(__name__)

HISTORY_SIZE = 256
QUEUE_SIZE = 256


class _Subscriber:
    """A connected client: its event loop and bounded delivery queue."""

    __slots__ = ("loop", "queue")

    def __init__(self, loop: asyncio.AbstractEventLoop, queue: asyncio.Queue):
        self.loop = loop
        self.queue = queue


@dataclass
class LiveLogSubscription:
    """A client's pending backlog and the queue receiving its live events."""

    backlog: list[dict]
    queue: asyncio.Queue


class LiveLogFeed:
    """Publishes newly ingested logs to WebSocket subscribers.

    A bounded history of published events lets a reconnecting client resume from
    the last sequence it rendered without receiving anything twice. Sequences
    restart at 1 with each process, so the ``epoch`` of this feed travels with
    every reset and is what makes a client's sequence comparable: a client from
    another process, or one too far behind, is told to reload through REST.
    """

    def __init__(self, history_size: int = HISTORY_SIZE, queue_size: int = QUEUE_SIZE):
        self._lock = threading.Lock()
        self._subscribers: set[_Subscriber] = set()
        self._history: deque[dict] = deque(maxlen=history_size)
        self._queue_size = queue_size
        self._sequence = 0
        # Random per instance, so a restart can never continue an old sequence.
        self.epoch = uuid4().hex

    @property
    def last_sequence(self) -> int:
        """Sequence number of the most recently published event."""
        with self._lock:
            return self._sequence

    def subscriber_count(self) -> int:
        """Number of currently connected subscribers."""
        with self._lock:
            return len(self._subscribers)

    def publish(self, log_id: UUID, processed_log: ProcessedLogEntry) -> None:
        """Offer a newly stored log to every subscriber.

        Never raises: a feed problem must not affect ingestion.
        """
        try:
            event = self._build_event(log_id, processed_log)
            with self._lock:
                self._sequence += 1
                event["sequence"] = self._sequence
                self._history.append(event)
                subscribers = list(self._subscribers)
            for subscriber in subscribers:
                self._offer(subscriber, event)
        except Exception:
            logger.warning("Could not publish log %s to the live feed", log_id, exc_info=True)

    def subscribe(
        self, last_sequence: int | None = None, last_epoch: str | None = None
    ) -> LiveLogSubscription:
        """Register the calling event loop's client and build what it missed.

        Args:
            last_sequence: Last sequence the client rendered, or None when it has
                no snapshot yet.
            last_epoch: Epoch the client's sequences were numbered under. Only
                its own events are replayed; anything else is a reload.

        Returns:
            The backlog to send before anything live and the bounded queue that
            receives subsequent events. The backlog is a single ``reset`` event,
            carrying the epoch to resume from, when the client must reload
            through REST instead.
        """
        loop = asyncio.get_running_loop()
        subscriber = _Subscriber(loop, asyncio.Queue(maxsize=self._queue_size))
        with self._lock:
            if (
                last_sequence is None
                or last_epoch != self.epoch
                or not self._history
                or last_sequence < self._history[0]["sequence"] - 1
            ):
                backlog = [{"type": "reset", "sequence": self._sequence, "epoch": self.epoch}]
            else:
                backlog = [event for event in self._history if event["sequence"] > last_sequence]
            self._subscribers.add(subscriber)
        return LiveLogSubscription(backlog=backlog, queue=subscriber.queue)

    def unsubscribe(self, subscription: LiveLogSubscription) -> None:
        """Stop delivering events to a disconnected client."""
        with self._lock:
            self._subscribers = {s for s in self._subscribers if s.queue is not subscription.queue}

    @staticmethod
    def _build_event(log_id: UUID, processed_log: ProcessedLogEntry) -> dict:
        """Build the event payload in the same shape as ``/api/v1/logs/search`` results."""
        log = processed_log.model_dump(mode="json")
        # created_at mirrors the database default assigned moments earlier.
        log["created_at"] = datetime.now(UTC).replace(tzinfo=None).isoformat()
        return {
            "type": "log",
            "log": {
                "id": str(log_id),
                "timestamp": log["timestamp"],
                "level": log["level"],
                "service": log["service"],
                "message": log["message"],
                "metadata": log["metadata"],
                "pii_redacted": log["pii_redacted"],
                "created_at": log["created_at"],
                "is_anomaly": False,
                "anomaly_score": None,
            },
        }

    def _offer(self, subscriber: _Subscriber, event: dict) -> None:
        try:
            subscriber.loop.call_soon_threadsafe(self._enqueue, subscriber, event)
        except RuntimeError:
            # The event loop is closed, so the client is gone.
            with self._lock:
                self._subscribers.discard(subscriber)

    @staticmethod
    def _enqueue(subscriber: _Subscriber, event: dict) -> None:
        queue = subscriber.queue
        try:
            queue.put_nowait(event)
        except asyncio.QueueFull:
            with suppress(asyncio.QueueEmpty):
                queue.get_nowait()
            queue.put_nowait(event)


# Global instance
live_log_feed = LiveLogFeed()
