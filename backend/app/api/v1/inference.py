"""Standardized inference and readiness endpoints."""

import time
from datetime import UTC, datetime

from fastapi import APIRouter, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from app.observability.metrics import (
    anomalies_detected_total,
    http_requests_total,
    inference_requests_total,
    model_inference_latency_ms,
)
from app.services.anomaly_detection_service import anomaly_detection_service
from app.services.embedding_service import embedding_service
from app.services.qdrant_service import qdrant_service

router = APIRouter(tags=["inference"])
_METHOD_NAMES = {"IsolationForest": "isolation_forest", "Z-score": "zscore", "IQR": "iqr"}


class InferenceMetadata(BaseModel):
    """Optional operational metadata for one inference request."""

    service: str | None = None
    level: str | None = None


class InferenceRequest(BaseModel):
    """Standardized text inference request."""

    log_message: str = Field(min_length=1)
    metadata: InferenceMetadata = Field(default_factory=InferenceMetadata)


@router.post("/api/v1/infer")
async def infer(request: InferenceRequest) -> dict:
    """Run text through the existing anomaly pipeline and return structured output."""
    inference_requests_total.inc()
    started = time.perf_counter()
    method = "IsolationForest"
    log_level = request.metadata.level or "INFO"
    result = anomaly_detection_service.score_text(request.log_message, log_level, method)
    inference_time_ms = (time.perf_counter() - started) * 1000
    method_name = _METHOD_NAMES[method]
    model_inference_latency_ms.labels(method=method_name).observe(inference_time_ms)

    if result is None:
        http_requests_total.labels(method="POST", endpoint="/infer", status=503).inc()
        raise HTTPException(status_code=503, detail="Inference pipeline is unavailable")

    if result["is_anomaly"]:
        anomalies_detected_total.labels(method=method_name, severity=log_level.upper()).inc()

    http_requests_total.labels(method="POST", endpoint="/infer", status=200).inc()
    return {
        "anomaly_score": result["anomaly_score"],
        "is_anomaly": result["is_anomaly"],
        "method": method_name,
        "confidence": result.get("confidence", result["anomaly_score"]),
        "semantic_validation": "not_requested",
        "timestamp": datetime.now(UTC).isoformat(),
        "inference_time_ms": round(inference_time_ms, 3),
    }


@router.get("/ready")
async def ready() -> JSONResponse:
    """Report whether inference's embedding and vector-store clients are configured."""
    dependencies = {
        "embedding": embedding_service.client is not None,
        "qdrant": qdrant_service.client is not None,
    }
    is_ready = all(dependencies.values())
    status_code = 200 if is_ready else 503
    http_requests_total.labels(method="GET", endpoint="/ready", status=status_code).inc()
    return JSONResponse(
        {"status": "ready" if is_ready else "not_ready", "dependencies": dependencies},
        status_code=status_code,
    )
