"""Unit tests for incidents: severity classification, generation and the incident API."""

import re
from contextlib import contextmanager
from datetime import datetime, timedelta
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event
from sqlalchemy.dialects import postgresql
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.config import Settings
from app.db.postgres import AnomalyResult, Incident, IncidentStatusEvent, LogEntry
from app.db.session import Base, get_db
from app.main import app
from app.models.incident import IncidentSeverity, IncidentStatus, classify_severity
from app.services.anomaly_detection_service import AnomalyDetectionService
from app.services.clustering_service import ClusteringService
from app.services.incident_service import MAX_SOURCE_LOGS, IncidentService, incident_service
from app.services.storage_service import StorageService

client = TestClient(app)


def _grouping(mode, idle_minutes=30):
    """Select the incident grouping the way the pipeline reads it: from Settings."""
    settings = Settings()
    settings.incident_grouping = mode
    settings.incident_episode_idle_minutes = idle_minutes
    return patch("app.services.incident_service.get_settings", return_value=settings)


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


@contextmanager
def _incident_reads(db):
    """Collect the SQL the session reads from incidents, as PostgreSQL renders it.

    SQLite ignores row locks, so locking is asserted on the statement PostgreSQL
    would run, not on what SQLite executes.
    """
    reads = []

    def collect(state):
        if state.is_select:
            sql = str(state.statement.compile(dialect=postgresql.dialect()))
            if "FROM incidents" in sql:
                reads.append(sql)

    event.listen(db, "do_orm_execute", collect)
    try:
        yield reads
    finally:
        event.remove(db, "do_orm_execute", collect)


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

    def test_stored_reasoning_alone_does_not_validate_incident(self, db):
        entry = _log(db)
        _flag(db, entry, reasoning="Timeout is anomalous")

        _generate(db, [entry.id])

        stored = db.query(Incident).one()
        assert stored.status == IncidentStatus.DETECTED.value
        assert stored.anomaly_sources == ["isolation_forest"]

    def test_positive_llm_verdict_validates_incident(self, db):
        entry = _log(db)
        _flag(db, entry)

        incidents = IncidentService().generate_incidents([entry.id], db, llm_validated=True)
        db.commit()

        stored = db.query(Incident).one()
        assert incidents == [stored]
        assert stored.status == IncidentStatus.VALIDATED.value
        assert stored.anomaly_sources == ["isolation_forest", "llm_validation"]
        # The automatic transition is part of the incident's audit trail
        event = db.query(IncidentStatusEvent).one()
        assert (event.incident_id, event.status) == (stored.incident_id, "validated")

    def test_detection_alone_records_no_status_change(self, db):
        entry = _log(db)
        _flag(db, entry)

        _generate(db, [entry.id])

        assert db.query(IncidentStatusEvent).count() == 0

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
        _flag(db, later)

        _generate(db, [later.id])

        assert stored.status == IncidentStatus.ACKNOWLEDGED.value

    def test_last_detected_at_tracks_every_merge(self, db):
        entry = _log(db)
        later = _log(db)
        _flag(db, entry)
        _flag(db, later)
        _generate(db, [entry.id])
        stored = db.query(Incident).one()
        first_seen = stored.detected_at
        stale = datetime.utcnow() - timedelta(hours=1)
        stored.last_detected_at = stale
        db.commit()

        _generate(db, [later.id])

        assert stored.detected_at == first_seen
        assert stored.last_detected_at > stale

    def test_source_log_ids_keep_only_the_newest_100(self, db):
        entries = [_log(db) for _ in range(MAX_SOURCE_LOGS)]
        late_arrival = _log(db, timestamp=datetime(2025, 1, 1))
        for entry in entries:
            _flag(db, entry)
        _flag(db, late_arrival)
        _generate(db, [entry.id for entry in entries])
        stored = db.query(Incident).one()
        assert len(stored.source_log_ids) == MAX_SOURCE_LOGS

        _generate(db, [late_arrival.id])

        # The cap keeps the newest logs by timestamp, whatever their arrival order
        assert len(stored.source_log_ids) == MAX_SOURCE_LOGS
        assert str(late_arrival.id) not in stored.source_log_ids
        assert {str(entry.id) for entry in entries} == set(stored.source_log_ids)
        assert db.query(Incident).count() == 1


class TestGroupingModes:
    """Settings choose how detections are grouped into incidents."""

    def test_default_grouping_is_one_open_incident_per_service(self):
        assert Settings().incident_grouping == "service"
        assert Settings().incident_episode_idle_minutes == 30
        with pytest.raises(ValueError):
            Settings(incident_grouping="weekly")

    def test_detection_grouping_creates_an_incident_per_detection(self, db):
        first = _log(db)
        second = _log(db)
        _flag(db, first)
        _flag(db, second)

        with _grouping("detection"):
            _generate(db, [first.id, second.id])
            incidents = db.query(Incident).all()

            assert {tuple(incident.source_log_ids) for incident in incidents} == {
                (str(first.id),),
                (str(second.id),),
            }
            assert len({incident.grouping_key for incident in incidents}) == 2

            # Re-detecting a log merges into that detection's own incident
            firsts = next(i for i in incidents if i.source_log_ids == [str(first.id)])
            assert _generate(db, [first.id]) == [firsts]
            assert db.query(Incident).count() == 2

    def test_episode_grouping_merges_while_the_episode_is_active(self, db):
        first = _log(db)
        second = _log(db)
        _flag(db, first)
        _flag(db, second)
        with _grouping("episode"):
            _generate(db, [first.id])
            episode = db.query(Incident).one()
            episode.last_detected_at = datetime.utcnow() - timedelta(minutes=29)
            db.commit()

            assert _generate(db, [second.id]) == [episode]
        assert db.query(Incident).count() == 1
        assert episode.source_log_ids == [str(first.id), str(second.id)]

    def test_episode_grouping_starts_a_new_episode_after_the_idle_interval(self, db):
        first = _log(db)
        second = _log(db)
        _flag(db, first)
        _flag(db, second)
        _generate(db, [first.id])
        older = db.query(Incident).one()
        older.status = IncidentStatus.ACKNOWLEDGED.value
        older.last_detected_at = datetime.utcnow() - timedelta(minutes=31)
        db.commit()

        with _grouping("episode"):
            incidents = _generate(db, [second.id])

        assert sorted(incident.status for incident in db.query(Incident).all()) == sorted(
            [IncidentStatus.ACKNOWLEDGED.value, IncidentStatus.DETECTED.value]
        )
        # Older episodes keep their lifecycle status and their own grouping key
        assert len(incidents) == 1
        assert older not in incidents
        assert len({incident.grouping_key for incident in db.query(Incident)}) == 2
        assert older.source_log_ids == [str(first.id)]

    def test_episode_idle_interval_is_configurable(self, db):
        first = _log(db)
        second = _log(db)
        _flag(db, first)
        _flag(db, second)
        _generate(db, [first.id])
        db.query(Incident).one().last_detected_at = datetime.utcnow() - timedelta(minutes=10)
        db.commit()

        with _grouping("episode", idle_minutes=5):
            _generate(db, [second.id])

        assert db.query(Incident).count() == 2


class TestAtomicGrouping:
    """At most one open incident exists per grouping key, even under a race."""

    def test_open_incident_is_unique_per_grouping_key(self, db):
        entry = _log(db)
        _flag(db, entry)
        _generate(db, [entry.id])
        original = db.query(Incident).one()

        rival = Incident(
            incident_id="inc-2025-09-12-ffffffff",
            grouping_key=original.grouping_key,
            service="payments-api",
            severity="LOW",
            status=IncidentStatus.DETECTED.value,
            confidence=0.0,
            log_level="ERROR",
            anomaly_sources=[],
            source_log_ids=[],
            impact="",
            recommended_actions=[],
            last_detected_at=datetime.utcnow(),
        )
        db.add(rival)
        with pytest.raises(IntegrityError):
            db.commit()
        db.rollback()

        # A resolved incident frees its grouping key for the next incident
        original.status = IncidentStatus.RESOLVED.value
        db.commit()
        db.add(rival)
        db.commit()
        assert db.query(Incident).filter(Incident.status != "resolved").count() == 1

    @pytest.mark.parametrize("mode", ["service", "episode", "detection"])
    def test_merge_reads_the_existing_incident_under_a_row_lock(self, db, mode):
        first = _log(db)
        second = _log(db)
        _flag(db, first)
        _flag(db, second)
        with _grouping(mode), _incident_reads(db) as reads:
            _generate(db, [first.id])
            first_reads = list(reads)

            _generate(db, [second.id])

        # Every read of an incident that already exists holds its row until the caller commits
        assert len(reads) == len(first_reads) + 1
        assert all("FOR UPDATE" in sql for sql in reads)

    def test_concurrent_insert_of_one_grouping_key_merges_into_one_incident(self, tmp_path):
        engine = create_engine(f"sqlite:///{tmp_path}/incidents.db")
        Base.metadata.create_all(engine)
        sessions = sessionmaker(bind=engine, autoflush=False)
        db, rival_session = sessions(), sessions()
        try:
            entry = _log(db)
            _flag(db, entry)
            rival_entry_id = "00000000-0000-0000-0000-000000000000"
            rival_session.add(
                Incident(
                    incident_id="inc-2025-09-12-ffffffff",
                    grouping_key="payments-api",
                    service="payments-api",
                    severity="LOW",
                    status=IncidentStatus.DETECTED.value,
                    confidence=0.0,
                    log_level="ERROR",
                    anomaly_sources=["zscore"],
                    source_log_ids=[rival_entry_id],
                    impact="",
                    recommended_actions=[],
                    last_detected_at=datetime.utcnow(),
                )
            )
            rival_session.commit()

            # The open-incident lookup misses the rival, as when both ran before either committed
            with (
                patch.object(IncidentService, "_find_open", return_value=None),
                _incident_reads(db) as reads,
            ):
                incidents = IncidentService().generate_incidents([entry.id], db)
            db.commit()

            # The row the merge falls back to after the collision is read under a row lock
            assert len(reads) == 1
            assert "FOR UPDATE" in reads[0]
            assert len(incidents) == 1
            assert db.query(Incident).count() == 1
            merged = incidents[0]
            assert merged.incident_id == "inc-2025-09-12-ffffffff"
            assert merged.source_log_ids == [rival_entry_id, str(entry.id)]
            assert merged.anomaly_sources == ["isolation_forest", "zscore"]
            assert len(db.new) == 0
        finally:
            rival_session.close()
            db.close()
            engine.dispose()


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

    @pytest.mark.parametrize(
        "verdict",
        [
            {"is_anomaly": False, "confidence": 0.95, "reasoning": "Looks normal"},
            {"is_anomaly": True, "confidence": 0.3, "reasoning": "Unsure"},
            None,
        ],
        ids=["negative", "below-threshold", "failed"],
    )
    def test_negative_or_failed_llm_verdict_leaves_incident_detected(self, db, verdict):
        entry = _log(db)
        _flag(db, entry)
        _generate(db, [entry.id])
        llm = MagicMock()
        llm.detect_anomaly.return_value = verdict

        StorageService()._run_llm_validation(
            entry.id, entry.message, {"level": "ERROR", "service": entry.service}, db, llm
        )

        stored = db.query(Incident).one()
        assert stored.status == IncidentStatus.DETECTED.value
        assert stored.anomaly_sources == ["isolation_forest"]

    @pytest.mark.parametrize(
        "verdicts",
        [
            [{"is_anomaly": True, "confidence": 0.9, "reasoning": "Odd"}],
            [{"is_anomaly": False, "confidence": 0.9, "reasoning": "Fine"}],
            [{"is_anomaly": True, "confidence": 0.3, "reasoning": "Unsure"}],
            [None],
        ],
        ids=["confirmed", "negative", "below-threshold", "failed"],
    )
    @patch("app.services.clustering_service.llm_reasoning_service")
    def test_clustering_llm_verdicts_update_incident_only_when_confirmed(
        self, mock_llm, verdicts, db
    ):
        outlier = _log(db)
        _flag(db, outlier, method="HDBSCAN", is_anomaly=False, cluster_id=-1)
        ClusteringService()._store_cluster_assignments({str(outlier.id): -1}, db)
        stored = db.query(Incident).one()
        stale = datetime.utcnow() - timedelta(hours=1)
        stored.last_detected_at = stale
        db.commit()
        mock_llm.detect_anomalies_batch.return_value = verdicts
        mock_llm.detect_anomaly.return_value = None
        mock_llm.analyze_anomaly.return_value = "explanation only"

        ClusteringService()._analyze_outliers_with_llm({str(outlier.id): -1}, db)

        assert stored.anomaly_sources[0] == "hdbscan_outlier"
        confirmed = verdicts == [{"is_anomaly": True, "confidence": 0.9, "reasoning": "Odd"}]
        assert (stored.status == IncidentStatus.VALIDATED.value) is confirmed
        assert ("llm_validation" in stored.anomaly_sources) is confirmed
        assert (stored.last_detected_at > stale) is confirmed
        assert db.query(AnomalyResult).one().llm_reasoning is not None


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
        assert payments["last_detected_at"] is not None

    def test_list_orders_by_latest_activity(self, db):
        checkout = db.query(Incident).filter(Incident.service == "checkout-api").one()
        checkout.last_detected_at = datetime.utcnow() + timedelta(minutes=5)
        db.commit()

        incidents = client.get("/api/v1/incidents").json()["incidents"]

        assert [incident["service"] for incident in incidents] == [
            "checkout-api",
            "payments-api",
        ]
        # Time-range filters still apply to the first detection
        in_range = client.get(
            "/api/v1/incidents", params={"start_time": "2025-09-10T00:00:00"}
        ).json()
        assert [incident["service"] for incident in in_range["incidents"]] == ["payments-api"]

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

    def test_patch_keeps_an_audit_trail(self, db):
        incident_id = (
            db.query(Incident).filter(Incident.service == "payments-api").one().incident_id
        )

        for status in ("acknowledged", "investigating"):
            client.patch(f"/api/v1/incidents/{incident_id}", json={"status": status})

        history = client.get(f"/api/v1/incidents/{incident_id}").json()["status_history"]
        assert [event["status"] for event in history] == ["acknowledged", "investigating"]

        # A refused backward move leaves no trace
        client.patch(f"/api/v1/incidents/{incident_id}", json={"status": "detected"})
        assert len(client.get(f"/api/v1/incidents/{incident_id}").json()["status_history"]) == 2

    def test_repeated_same_status_patch_records_one_event(self, db):
        incident_id = (
            db.query(Incident).filter(Incident.service == "payments-api").one().incident_id
        )
        patch = {"status": "acknowledged"}

        assert client.patch(f"/api/v1/incidents/{incident_id}", json=patch).status_code == 200
        # A retried request for the status the incident already has is not a change
        repeated = client.patch(f"/api/v1/incidents/{incident_id}", json=patch)

        assert repeated.status_code == 200
        assert repeated.json()["status"] == "acknowledged"
        history = client.get(f"/api/v1/incidents/{incident_id}").json()["status_history"]
        assert [event["status"] for event in history] == ["acknowledged"]

    def test_get_detail_includes_llm_reasoning(self, db):
        explained = _log(db, service="orders-api")
        _flag(db, explained, reasoning="Timeouts repeat beyond the usual error rate")
        incident_service.generate_incidents([explained.id], db)
        db.commit()
        explained_id = db.query(Incident).filter(Incident.service == "orders-api").one().incident_id
        quiet_id = db.query(Incident).filter(Incident.service == "payments-api").one().incident_id

        explained_log = client.get(f"/api/v1/incidents/{explained_id}").json()["source_logs"][0]
        assert explained_log["llm_reasoning"] == "Timeouts repeat beyond the usual error rate"

        quiet_log = client.get(f"/api/v1/incidents/{quiet_id}").json()["source_logs"][0]
        assert quiet_log["llm_reasoning"] is None

    def test_summary_counts_open_incidents(self):
        def summary():
            return client.get("/api/v1/incidents/summary").json()

        assert summary() == {
            "open": 2,
            "by_status": {"detected": 2},
            "by_severity": {"CRITICAL": 1, "MEDIUM": 1},
        }

        payments = client.get("/api/v1/incidents").json()["incidents"][0]
        client.patch(
            f"/api/v1/incidents/{payments['incident_id']}", json={"status": "acknowledged"}
        )
        assert summary() == {
            "open": 2,
            "by_status": {"detected": 1, "acknowledged": 1},
            "by_severity": {"CRITICAL": 1, "MEDIUM": 1},
        }

        client.patch(f"/api/v1/incidents/{payments['incident_id']}", json={"status": "resolved"})
        assert summary() == {
            "open": 1,
            "by_status": {"detected": 1},
            "by_severity": {"MEDIUM": 1},
        }
