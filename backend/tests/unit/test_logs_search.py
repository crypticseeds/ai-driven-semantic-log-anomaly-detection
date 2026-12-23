"""Unit tests for anomaly confidence filtering in the log search API."""

from datetime import datetime
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.db.postgres import AnomalyResult, LogEntry
from app.db.session import Base, get_db
from app.main import app

client = TestClient(app)


@pytest.fixture
def db():
    """Provide a real relational session without external infrastructure."""
    engine = create_engine(
        "sqlite://", poolclass=StaticPool, connect_args={"check_same_thread": False}
    )
    Base.metadata.create_all(engine)
    session = sessionmaker(bind=engine, autoflush=False)()
    try:
        yield session
    finally:
        session.close()
        engine.dispose()


def _log(db, message):
    entry = LogEntry(
        timestamp=datetime(2025, 9, 12, 10, 42, 11),
        level="ERROR",
        service="payments-api",
        message=message,
        raw_log=message,
        pii_redacted=False,
        created_at=datetime.utcnow(),
    )
    db.add(entry)
    db.commit()
    return entry


def _flag(db, entry, score, method="IsolationForest", is_anomaly=True):
    db.add(
        AnomalyResult(
            log_entry_id=entry.id,
            anomaly_score=score,
            is_anomaly=is_anomaly,
            detection_method=method,
            created_at=datetime.utcnow(),
        )
    )
    db.commit()


class TestConfidenceFilter:
    """The search endpoint narrows results to a range of anomaly confidence."""

    @pytest.fixture(autouse=True)
    def _api_db(self, db):
        app.dependency_overrides[get_db] = lambda: db
        low = _log(db, "cache miss")
        high = _log(db, "disk full")
        # A log without a detection result has no confidence.
        _log(db, "routine request")
        _flag(db, low, score=0.25)
        _flag(db, high, score=0.9)
        try:
            yield db
        finally:
            app.dependency_overrides.pop(get_db, None)

    @staticmethod
    def _messages(**params):
        body = client.get("/api/v1/logs/search", params=params).json()
        return sorted(result["message"] for result in body["results"])

    def test_min_confidence_returns_logs_at_or_above_it(self):
        assert self._messages(min_confidence=0.5) == ["disk full"]

    def test_max_confidence_returns_logs_at_or_below_it(self):
        assert self._messages(max_confidence=0.5) == ["cache miss"]

    def test_bounds_are_inclusive(self):
        assert self._messages(min_confidence=0.25, max_confidence=0.9) == [
            "cache miss",
            "disk full",
        ]

    def test_confidence_combines_with_the_anomaly_status_filter(self, db):
        _flag(db, _log(db, "flapping health check"), score=0.95, is_anomaly=False)

        assert self._messages(min_confidence=0.5, is_anomaly="false") == ["flapping health check"]

    def test_confidence_is_the_anomaly_score_clamped_to_the_unit_range(self, db):
        _flag(db, _log(db, "slow query"), score=3.2, method="Z-score")

        assert self._messages(max_confidence=0.99) == ["cache miss", "disk full"]
        assert self._messages(min_confidence=0.95) == ["slow query"]

    @pytest.mark.parametrize(
        "params",
        [
            {"min_confidence": -0.1},
            {"min_confidence": 1.5},
            {"max_confidence": -1},
            {"max_confidence": 2},
        ],
    )
    def test_confidence_outside_the_unit_range_is_rejected(self, params):
        response = client.get("/api/v1/logs/search", params=params)

        assert response.status_code == 422

    def test_semantic_search_applies_the_confidence_filter(self, db):
        low, high, plain = db.query(LogEntry).order_by(LogEntry.message).all()
        assert (low.message, high.message, plain.message) == (
            "cache miss",
            "disk full",
            "routine request",
        )
        embedding = MagicMock()
        embedding.generate_embedding.return_value = {"embedding": [0.1, 0.2]}
        qdrant = MagicMock()
        qdrant.search_vectors.return_value = [
            {"id": str(high.id), "score": 0.9},
            {"id": str(low.id), "score": 0.8},
        ]

        with (
            patch("app.api.v1.logs.embedding_service", embedding),
            patch("app.api.v1.logs.qdrant_service", qdrant),
        ):
            response = client.get(
                "/api/v1/logs/search",
                params={
                    "query": "timeout",
                    "use_semantic_search": "true",
                    "min_confidence": 0.5,
                },
            )

        assert response.status_code == 200
        assert [result["message"] for result in response.json()["results"]] == ["disk full"]
