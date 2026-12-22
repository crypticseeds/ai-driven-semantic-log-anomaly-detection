"""Unit tests for incidents: severity classification, generation and the incident API."""

import re
from datetime import datetime
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.db.postgres import AnomalyResult, Incident, LogEntry
from app.db.session import Base, get_db
from app.main import app
from app.models.incident import IncidentSeverity, IncidentStatus, classify_severity
from app.services.anomaly_detection_service import AnomalyDetectionService
from app.services.clustering_service import ClusteringService
from app.services.incident_service import IncidentService, incident_service
from app.services.storage_service import StorageService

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


def _generate(db, log_ids):
    """Generate incidents the way the pipeline does, then commit like the pipeline caller."""
    incidents = IncidentService().generate_incidents(log_ids, db)
    db.commit()
    return incidents


def _log(db, level="ERROR", service="payments-api", message="Upstream timeout", timestamp=None):
    entry = LogEntry(
        timestamp=timestamp or datetime(2025, 9, 12, 10, 42, 11),
        level=level,
        service=service,
        message=message,
        raw_log=message,
        pii_redacted=False,
        created_at=datetime.utcnow(),
    )
    db.add(entry)
    db.commit()
    return entry


def _flag(
    db, entry, method="IsolationForest", score=0.6, is_anomaly=True, cluster_id=None, reasoning=None
):
    db.add(
        AnomalyResult(
            log_entry_id=entry.id,
            anomaly_score=score,
            is_anomaly=is_anomaly,
            detection_method=method,
            cluster_id=cluster_id,
            llm_reasoning=reasoning,
            created_at=datetime.utcnow(),
        )
    )
    db.commit()


class TestSeverityClassification:
    """Severity reflects detector confidence, log level and detector agreement."""

    @pytest.mark.parametrize(
        ("confidence", "level", "sources", "expected"),
        [
            (0.87, "ERROR", 3, IncidentSeverity.CRITICAL),
            (0.5, "ERROR", 1, IncidentSeverity.HIGH),
            (0.2, "ERROR", 1, IncidentSeverity.MEDIUM),
            (0.3, "WARN", 1, IncidentSeverity.MEDIUM),
            (0.9, "INFO", 3, IncidentSeverity.HIGH),
            (0.5, "INFO", 1, IncidentSeverity.LOW),
            (0.1, "DEBUG", 1, IncidentSeverity.LOW),
        ],
    )
    def test_table(self, confidence, level, sources, expected):
        assert classify_severity(confidence, level, sources) == expected

    def test_more_detectors_raise_severity(self):
        assert classify_severity(0.5, "WARN", 3) == IncidentSeverity.HIGH
        assert classify_severity(0.5, "WARN", 1) == IncidentSeverity.MEDIUM

    def test_error_level_outweighs_info(self):
        rank = list(IncidentSeverity)
        assert rank.index(classify_severity(0.4, "ERROR", 1)) > rank.index(
            classify_severity(0.4, "INFO", 1)
        )


class TestIncidentGeneration:
    """Anomaly detection output becomes one open incident per service."""

    def test_creates_incident_from_flagged_log(self, db):
        entry = _log(db)
        _flag(db, entry, score=0.87)

        incidents = _generate(db, [entry.id])
        db.commit()

        assert len(incidents) == 1
        stored = db.query(Incident).one()
        assert re.fullmatch(r"inc-\d{4}-\d{2}-\d{2}-[0-9a-f]{8}", stored.incident_id)
        assert stored.service == "payments-api"
        assert stored.status == IncidentStatus.DETECTED.value
        assert stored.anomaly_sources == ["isolation_forest"]
        assert stored.confidence == pytest.approx(0.87)
        assert stored.source_log_ids == [str(entry.id)]
        assert stored.log_level == "ERROR"
        assert stored.impact == "1 anomalous log(s) detected in payments-api (highest level: ERROR)"
        assert stored.recommended_actions
        assert stored.severity == classify_severity(0.87, "ERROR", 1)

    def test_creates_incident_from_clustering_outlier(self, db):
        entry = _log(db)
        _flag(db, entry, method="HDBSCAN", score=0.0, is_anomaly=False, cluster_id=-1)

        _generate(db, [entry.id])

        stored = db.query(Incident).one()
        assert stored.anomaly_sources == ["hdbscan_outlier"]

    def test_ignores_unflagged_log(self, db):
        entry = _log(db)
        _flag(db, entry, is_anomaly=False)

        assert _generate(db, [entry.id]) == []
        assert db.query(Incident).count() == 0

    def test_llm_validation_marks_incident_validated(self, db):
        entry = _log(db)
        _flag(db, entry, reasoning="Timeout is anomalous")

        _generate(db, [entry.id])

        stored = db.query(Incident).one()
        assert stored.status == IncidentStatus.VALIDATED.value
        assert stored.anomaly_sources == ["isolation_forest", "llm_validation"]

    def test_new_detections_merge_into_open_incident_of_same_service(self, db):
        first = _log(db)
        second = _log(db, level="WARN")
        _flag(db, first, score=0.3)
        _flag(db, second, method="Z-score", score=5.0)

        _generate(db, [first.id])
        single = db.query(Incident).one()
        single_actions = list(single.recommended_actions)

        incidents = _generate(db, [second.id])

        assert incidents == [single]
        assert single.source_log_ids == [str(first.id), str(second.id)]
        assert single.anomaly_sources == ["isolation_forest", "zscore"]
        assert single.confidence == pytest.approx(0.833333, abs=1e-4)
        assert single.log_level == "ERROR"
        assert single.severity == classify_severity(single.confidence, "ERROR", 2)
        assert single.severity == IncidentSeverity.CRITICAL.value
        assert "Run LLM validation" in single_actions[1]
        assert db.query(Incident).count() == 1

    def test_services_get_separate_incidents(self, db):
        payments = _log(db)
        checkout = _log(db, service="checkout-api")
        _flag(db, payments)
        _flag(db, checkout)

        _generate(db, [payments.id, checkout.id])

        assert sorted(i.service for i in db.query(Incident).all()) == [
            "checkout-api",
            "payments-api",
        ]

    def test_resolved_incident_is_not_reopened(self, db):
        first = _log(db)
        _flag(db, first)
        _generate(db, [first.id])
        db.query(Incident).one().status = IncidentStatus.RESOLVED.value
        db.commit()

        second = _log(db)
        _flag(db, second)
        _generate(db, [second.id])

        assert db.query(Incident).count() == 2

    def test_acknowledged_incident_keeps_its_status_when_merged(self, db):
        entry = _log(db)
        _flag(db, entry)
        _generate(db, [entry.id])
        stored = db.query(Incident).one()
        stored.status = IncidentStatus.ACKNOWLEDGED.value
        db.commit()
        later = _log(db)
        _flag(db, later, reasoning="x")

        _generate(db, [later.id])

        assert stored.status == IncidentStatus.ACKNOWLEDGED.value


class TestPipelineIntegration:
    """Every detection path raises incidents automatically."""

    @patch("app.services.anomaly_detection_service.qdrant_service")
    def test_isolation_forest_batch_creates_incidents(self, mock_qdrant, db):
        entries = [_log(db) for _ in range(4)]
        mock_qdrant.get_all_embeddings.return_value = [
            {"id": str(entry.id), "vector": [0.1] * 8} for entry in entries[:3]
        ] + [{"id": str(entries[3].id), "vector": [10.0] * 8}]

        result = AnomalyDetectionService().detect_with_isolation_forest(contamination=0.25, db=db)

        assert result["anomalies"]
        stored = db.query(Incident).one()
        assert stored.source_log_ids == [result["anomalies"][0]["log_id"]]
        assert stored.anomaly_sources == ["isolation_forest"]

    def test_clustering_outliers_create_incidents(self, db):
        outlier = _log(db)
        member = _log(db)
        assignments = {str(outlier.id): -1, str(member.id): 0}

        ClusteringService()._store_cluster_assignments(assignments, db)

        stored = db.query(Incident).one()
        assert stored.source_log_ids == [str(outlier.id)]
        assert stored.anomaly_sources == ["hdbscan_outlier"]

    @patch("app.services.anomaly_detection_service.qdrant_service")
    def test_real_time_scoring_creates_incident(self, mock_qdrant, db):
        entry = _log(db)
        mock_qdrant.get_vector.return_value = {"id": str(entry.id), "vector": [10.0] * 8}
        mock_qdrant.get_all_embeddings.return_value = [
            {"vector": [0.1 + i * 0.001] * 8} for i in range(20)
        ]

        result = AnomalyDetectionService().score_log_entry(entry.id, "IsolationForest", db=db)

        assert result["is_anomaly"] is True
        assert db.query(Incident).one().source_log_ids == [str(entry.id)]

    def test_incident_failure_does_not_break_detection(self, db):
        entry = _log(db)
        service = AnomalyDetectionService()

        with patch.object(incident_service, "generate_incidents", side_effect=RuntimeError("boom")):
            ClusteringService()._store_cluster_assignments({str(entry.id): -1}, db)
            try:
                service._generate_incidents(db, [{"log_id": str(entry.id)}])
            except RuntimeError:
                pytest.fail("incident failure must not propagate")

    def test_llm_validation_path_validates_incident(self, db):
        entry = _log(db)
        _flag(db, entry)
        _generate(db, [entry.id])
        llm = MagicMock()
        llm.detect_anomaly.return_value = {
            "is_anomaly": True,
            "confidence": 0.95,
            "reasoning": "Odd",
        }

        StorageService()._run_llm_validation(
            entry.id, entry.message, {"level": "ERROR", "service": entry.service}, db, llm
        )

        stored = db.query(Incident).one()
        assert stored.status == IncidentStatus.VALIDATED.value
        assert "llm_validation" in stored.anomaly_sources


class TestIncidentApi:
    """Incident endpoints return structured, filterable data."""

    @pytest.fixture(autouse=True)
    def _api_db(self, db):
        app.dependency_overrides[get_db] = lambda: db
        high = _log(db, level="ERROR", service="payments-api", message="Upstream timeout")
        low = _log(db, level="INFO", service="checkout-api", message="Slow query")
        _flag(db, high, score=0.9)
        _flag(db, low, method="Z-score", score=3.2)
        incident_service.generate_incidents([high.id, low.id], db)
        db.commit()
        db.query(Incident).filter(Incident.service == "payments-api").one().detected_at = datetime(
            2025, 9, 12, 10, 42, 11
        )
        db.query(Incident).filter(Incident.service == "checkout-api").one().detected_at = datetime(
            2025, 9, 1, 8
        )
        db.commit()
        try:
            yield db
        finally:
            app.dependency_overrides.pop(get_db, None)

    def test_list(self):
        body = client.get("/api/v1/incidents").json()

        assert body["total"] == 2
        payments = next(i for i in body["incidents"] if i["service"] == "payments-api")
        assert payments["incident_id"].startswith("inc-")
        assert payments["severity"] == IncidentSeverity.CRITICAL.value
        assert payments["status"] == IncidentStatus.DETECTED.value
        assert set(payments["anomaly_sources"]) == {"isolation_forest"}
        assert payments["recommended_actions"] == [
            "Review the source logs linked to the incident",
            "Run LLM validation to confirm the anomaly",
            "Acknowledge the incident",
            "Investigate recent changes in payments-api",
        ]
        assert payments["detected_at"] == "2025-09-12T10:42:11"

    def test_list_filters_by_status_severity_service_and_time(self):
        by_severity = client.get(
            "/api/v1/incidents", params={"severity": IncidentSeverity.CRITICAL.value}
        ).json()
        assert [i["service"] for i in by_severity["incidents"]] == ["payments-api"]

        by_status = client.get("/api/v1/incidents", params={"status": "resolved"}).json()
        assert by_status["total"] == 0

        by_service = client.get("/api/v1/incidents", params={"service": "checkout"}).json()
        assert by_service["total"] == 1

        in_range = client.get(
            "/api/v1/incidents",
            params={"start_time": "2025-09-10T00:00:00", "end_time": "2025-09-30T00:00:00"},
        ).json()
        assert in_range["total"] == 1
        assert in_range["incidents"][0]["service"] == "payments-api"

        assert client.get("/api/v1/incidents", params={"severity": "URGENT"}).status_code == 422
        assert (
            client.get("/api/v1/incidents", params={"start_time": "not-a-date"}).status_code == 422
        )

    def test_get_detail_links_source_logs(self, db):
        payments = db.query(Incident).filter(Incident.service == "payments-api").one()

        body = client.get(f"/api/v1/incidents/{payments.incident_id}").json()

        assert body["service"] == "payments-api"
        assert body["source_log_ids"] == [body["source_logs"][0]["id"]]
        assert body["source_logs"][0]["message"] == "Upstream timeout"
        assert body["source_logs"][0]["anomaly_score"] == 0.9

        assert client.get("/api/v1/incidents/inc-0000-00-00-00000000").status_code == 404

    def test_patch_updates_status_in_lifecycle_order(self, db):
        incident_id = (
            db.query(Incident).filter(Incident.service == "payments-api").one().incident_id
        )

        for status in ("acknowledged", "investigating", "resolved"):
            response = client.patch(f"/api/v1/incidents/{incident_id}", json={"status": status})
            assert response.status_code == 200
            assert response.json()["status"] == status

        assert response.json()["recommended_actions"] == []
        assert (
            client.patch(
                f"/api/v1/incidents/{incident_id}", json={"status": "detected"}
            ).status_code
            == 409
        )
        assert (
            client.patch(f"/api/v1/incidents/{incident_id}", json={"status": "open"}).status_code
            == 422
        )
        assert (
            client.patch(
                "/api/v1/incidents/inc-0000-00-00-00000000", json={"status": "resolved"}
            ).status_code
            == 404
        )
