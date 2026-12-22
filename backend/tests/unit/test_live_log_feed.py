"""Tests for the live log WebSocket feed and its resume/reconnect behaviour."""

import asyncio
import importlib
import time
from datetime import datetime
from unittest.mock import Mock, patch
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from app.api.v1.live_logs import live_logs
from app.models.log import ProcessedLogEntry
from app.services.live_log_feed import LiveLogFeed, live_log_feed
from app.services.storage_service import storage_service


def make_log(message: str = "Request failed", level: str = "ERROR") -> ProcessedLogEntry:
    """Build a processed log entry shaped like the ingestion pipeline output."""
    return ProcessedLogEntry(
        timestamp=datetime(2026, 12, 22, 10, 0, 0),
        level=level,
        service="api",
        message=message,
        raw_log="{}",
        pii_redacted=True,
    )


async def settle() -> None:
    """Let queued deliveries run on this event loop."""
    for _ in range(5):
        await asyncio.sleep(0)


async def publish(feed: LiveLogFeed, message: str = "Request failed") -> None:
    """Publish from a worker thread, as the ingestion pipeline does."""
    log_id = uuid4()
    loop = asyncio.get_running_loop()
    await loop.run_in_executor(None, feed.publish, log_id, make_log(message))
    await settle()


def sequences(subscription) -> list[int]:
    """Collect every event currently queued for a subscriber."""
    events = []
    while not subscription.queue.empty():
        events.append(subscription.queue.get_nowait())
    return [event["sequence"] for event in events]


class TestLiveLogFeed:
    @pytest.fixture
    def feed(self):
        return LiveLogFeed()

    async def test_first_subscription_requests_a_snapshot_reload(self, feed):
        subscription = feed.subscribe(None)

        assert subscription.backlog == [{"type": "reset", "sequence": 0}]

    async def test_publish_delivers_ingested_logs_to_every_subscriber_in_order(self, feed):
        first = feed.subscribe(None)
        second = feed.subscribe(None)

        await publish(feed, "first")
        await publish(feed, "second")

        assert sequences(first) == [1, 2]
        assert sequences(second) == [1, 2]

    async def test_published_event_matches_the_search_result_shape(self, feed):
        subscription = feed.subscribe(None)
        log_id = uuid4()

        feed.publish(log_id, make_log("user at [EMAIL] failed"))
        await settle()

        event = subscription.queue.get_nowait()
        assert event["type"] == "log"
        assert event["log"] == {
            "id": str(log_id),
            "timestamp": "2026-12-22T10:00:00",
            "level": "ERROR",
            "service": "api",
            "message": "user at [EMAIL] failed",
            "metadata": {},
            "pii_redacted": True,
            "created_at": event["log"]["created_at"],
            "is_anomaly": False,
            "anomaly_score": None,
        }
        datetime.fromisoformat(event["log"]["created_at"])
        assert "raw_log" not in event["log"]

    async def test_resubscribe_replays_only_logs_missed_while_disconnected(self, feed):
        subscription = feed.subscribe(None)
        await publish(feed)
        await publish(feed)
        delivered = sequences(subscription)[-1]
        feed.unsubscribe(subscription)

        # Reconnectors pass the last sequence they rendered.
        replay = feed.subscribe(delivered)
        assert replay.backlog == []

        older = feed.subscribe(delivered - 1)
        assert [event["sequence"] for event in older.backlog] == [delivered]

        await publish(feed)
        assert sequences(older) == [delivered + 1]

    async def test_resubscribe_beyond_retained_history_requests_a_reload(self, feed):
        feed = LiveLogFeed(history_size=2)
        subscription = feed.subscribe(None)
        for _ in range(4):
            await publish(feed)
        feed.unsubscribe(subscription)

        stale = feed.subscribe(1)
        assert stale.backlog == [{"type": "reset", "sequence": 4}]

        edge = feed.subscribe(2)
        assert [event["sequence"] for event in edge.backlog] == [3, 4]

    async def test_resubscribe_after_a_server_restart_requests_a_reload(self, feed):
        await publish(feed)
        await publish(feed)

        # The client kept a sequence from before the restart, so it is ahead of the feed.
        restarted = feed.subscribe(900)
        assert restarted.backlog == [{"type": "reset", "sequence": 2}]

        await publish(feed)
        assert sequences(restarted) == [3]

    async def test_slow_subscriber_drops_oldest_pending_log_instead_of_growing(self, feed):
        feed = LiveLogFeed(queue_size=2)
        subscription = feed.subscribe(None)

        for _ in range(3):
            await publish(feed)

        # The client sees a sequence gap (1 is missing) and reloads through REST.
        assert sequences(subscription) == [2, 3]

    async def test_unsubscribed_client_receives_nothing(self, feed):
        subscription = feed.subscribe(None)
        feed.unsubscribe(subscription)

        await publish(feed)

        assert subscription.queue.empty()
        assert feed.subscriber_count() == 0

    async def test_publish_failure_never_reaches_the_other_subscribers(self, feed):
        subscription = feed.subscribe(None)

        feed.publish(uuid4(), None)
        await publish(feed)

        assert sequences(subscription) == [1]


class FakeWebSocket:
    """Minimal WebSocket double: records sent events and never receives."""

    def __init__(self):
        self.accepted = False
        self.sent = []

    async def accept(self):
        self.accepted = True

    async def send_json(self, event):
        self.sent.append(event)


class TestLiveLogsEndpoint:
    async def test_accepts_then_streams_new_logs(self):
        websocket = FakeWebSocket()
        task = asyncio.create_task(live_logs(websocket))

        await asyncio.sleep(0)
        assert websocket.accepted is True
        assert websocket.sent == [{"type": "reset", "sequence": live_log_feed.last_sequence}]
        baseline = live_log_feed.last_sequence

        live_log_feed.publish(uuid4(), make_log())
        await settle()

        assert websocket.sent[-1]["sequence"] == baseline + 1
        assert websocket.sent[-1]["log"]["message"] == "Request failed"

        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert live_log_feed.subscriber_count() == 0

    async def test_replayed_backlog_is_sent_before_live_events(self):
        websocket = FakeWebSocket()
        subscription = live_log_feed.subscribe(None)
        await publish(live_log_feed, "replayed")
        missed = sequences(subscription)[-1]
        live_log_feed.unsubscribe(subscription)

        task = asyncio.create_task(live_logs(websocket, last_sequence=missed - 1))

        await asyncio.sleep(0)
        assert [event["sequence"] for event in websocket.sent] == [missed]

        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    async def test_failed_send_releases_the_subscription(self):
        class ClosedWebSocket(FakeWebSocket):
            async def send_json(self, _event):
                raise RuntimeError("client went away")

        task = asyncio.create_task(live_logs(ClosedWebSocket()))

        with pytest.raises(RuntimeError, match="client went away"):
            await task
        assert live_log_feed.subscriber_count() == 0


def test_live_feed_is_registered_alongside_the_existing_rest_routes():
    from app.main import app

    paths = {getattr(route, "path", None) for route in app.routes}

    assert "/api/v1/logs/live" in paths
    assert "/api/v1/logs/search" in paths
    assert "/health" in paths


def test_browser_handshake_receives_live_logs_over_the_real_app():
    from app.main import app

    client = TestClient(app)
    with client.websocket_connect("/api/v1/logs/live") as websocket:
        reset = websocket.receive_json()
        assert reset["type"] == "reset"

        live_log_feed.publish(uuid4(), make_log("streamed"))

        event = websocket.receive_json()
        assert event["type"] == "log"
        assert event["sequence"] == reset["sequence"] + 1
        assert event["log"]["message"] == "streamed"

    deadline = time.monotonic() + 2
    while live_log_feed.subscriber_count() and time.monotonic() < deadline:
        time.sleep(0.01)
    assert live_log_feed.subscriber_count() == 0


class TestIngestionPublishesStoredLogs:
    @pytest.fixture
    def pipeline(self):
        # The package re-exports the instance under the module's name.
        ingestion_module = importlib.import_module("app.services.ingestion_service")
        feed = LiveLogFeed()
        with (
            patch.object(ingestion_module, "live_log_feed", feed),
            # Replace the names without inspecting the originals: any attribute
            # access on the lazy Kafka proxy dials a broker, and PII loads a large model.
            patch.object(ingestion_module, "kafka_service", Mock()),
            patch.object(
                ingestion_module, "pii_service", Mock(redact_pii=Mock(return_value=("boom", {})))
            ),
        ):
            yield ingestion_module.ingestion_service, feed

    def test_stored_log_is_published_to_the_live_feed(self, pipeline):
        ingestion, feed = pipeline
        log_id = uuid4()
        with patch.object(
            storage_service,
            "save_log_entry_fast",
            return_value=log_id,
        ):
            stored = ingestion.process_and_store(
                {"message": "boom", "level": "ERROR", "service": "api"}
            )

        assert stored is True
        assert feed.last_sequence == 1

    def test_log_that_fails_to_store_is_not_published(self, pipeline):
        ingestion, feed = pipeline
        with patch.object(
            storage_service,
            "save_log_entry_fast",
            return_value=None,
        ):
            stored = ingestion.process_and_store(
                {"message": "boom", "level": "ERROR", "service": "api"}
            )

        assert stored is False
        assert feed.last_sequence == 0
