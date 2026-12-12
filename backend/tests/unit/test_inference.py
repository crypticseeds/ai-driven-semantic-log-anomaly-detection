"""Tests for standardized text inference and readiness."""

from unittest.mock import MagicMock, patch

from fastapi.testclient import TestClient

from app.main import app
from app.services.anomaly_detection_service import AnomalyDetectionService

client = TestClient(app)


def test_score_text_uses_existing_vector_pipeline_without_persistence():
    service = AnomalyDetectionService()
    with (
        patch.object(
            service.embedding_service,
            "generate_embedding",
            return_value={"embedding": [10.0, 10.0]},
        ),
        patch.object(
            service.qdrant_service,
            "get_all_embeddings",
            return_value=[{"vector": [0.0, 0.0]}, {"vector": [0.1, 0.1]}],
        ),
    ):
        result = service.score_text("database timeout", "ERROR", "IsolationForest")

    assert result is not None
    assert result["method"] == "IsolationForest"
    assert isinstance(result["anomaly_score"], float)
    assert isinstance(result["is_anomaly"], bool)
    assert 0.0 <= result["confidence"] <= 1.0


def test_inference_returns_structured_response_and_metrics():
    score = {
        "anomaly_score": 0.84,
        "is_anomaly": True,
        "method": "IsolationForest",
        "confidence": 0.63,
    }
    with (
        patch(
            "app.services.anomaly_detection_service.anomaly_detection_service.score_text",
            return_value=score,
            create=True,
        ) as score_text,
        patch("app.observability.metrics.inference_requests_total.inc") as requests_inc,
        patch("app.observability.metrics.model_inference_latency_ms.labels") as latency_labels,
        patch("app.observability.metrics.anomalies_detected_total.labels") as anomaly_labels,
    ):
        response = client.post(
            "/api/v1/infer",
            json={
                "log_message": "Connection timeout to database after 30s",
                "metadata": {"service": "api-gateway", "level": "ERROR"},
            },
        )

    assert response.status_code == 200
    body = response.json()
    assert body["anomaly_score"] == 0.84
    assert body["is_anomaly"] is True
    assert body["method"] == "isolation_forest"
    assert body["confidence"] == 0.63
    assert body["semantic_validation"] == "not_requested"
    assert body["timestamp"].endswith("+00:00")
    assert 0 <= body["inference_time_ms"] < 500
    score_text.assert_called_once_with(
        "Connection timeout to database after 30s", "ERROR", "IsolationForest"
    )
    requests_inc.assert_called_once_with()
    latency_labels.assert_called_once_with(method="isolation_forest")
    latency_labels.return_value.observe.assert_called_once()
    anomaly_labels.assert_called_once_with(method="isolation_forest", severity="ERROR")
    anomaly_labels.return_value.inc.assert_called_once_with()


def test_inference_returns_503_when_pipeline_is_unavailable():
    with patch(
        "app.services.anomaly_detection_service.anomaly_detection_service.score_text",
        return_value=None,
        create=True,
    ):
        response = client.post("/api/v1/infer", json={"log_message": "test"})
    assert response.status_code == 503


def test_ready_reports_inference_dependencies():
    with (
        patch("app.services.embedding_service.embedding_service.client", MagicMock()),
        patch("app.services.qdrant_service.qdrant_service.client", MagicMock()),
    ):
        response = client.get("/ready")
    assert response.status_code == 200
    assert response.json()["status"] == "ready"
