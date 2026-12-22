"""Incident API endpoints."""

from datetime import datetime
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import JSONResponse
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.db.postgres import AnomalyResult, Incident, LogEntry
from app.db.session import get_db
from app.models.incident import (
    INCIDENT_STATUS_ORDER,
    IncidentResponse,
    IncidentSeverity,
    IncidentSourceLog,
    IncidentStatus,
    IncidentStatusEvent,
    IncidentStatusUpdate,
)
from app.observability.metrics import http_requests_total
from app.services.incident_service import (
    ACTIVITY_ORDER,
    build_recommended_actions,
    record_status_change,
)

router = APIRouter(prefix="/api/v1/incidents", tags=["incidents"])


def _parse_time(value: str, name: str) -> datetime:
    """Parse an ISO 8601 time filter."""
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as err:
        raise HTTPException(
            status_code=422, detail=f"Invalid {name} format. Use ISO format."
        ) from err


@router.get("")
async def list_incidents(
    status: Annotated[
        IncidentStatus | None, Query(description="Filter by lifecycle status")
    ] = None,
    severity: Annotated[IncidentSeverity | None, Query(description="Filter by severity")] = None,
    service: Annotated[str | None, Query(description="Filter by service name")] = None,
    start_time: Annotated[
        str | None, Query(description="Earliest detected_at (ISO format)")
    ] = None,
    end_time: Annotated[str | None, Query(description="Latest detected_at (ISO format)")] = None,
    limit: Annotated[int, Query(ge=1, le=1000, description="Maximum number of results")] = 100,
    offset: Annotated[int, Query(ge=0, description="Offset for pagination")] = 0,
    db: Session = Depends(get_db),
) -> JSONResponse:
    """List incidents with optional filtering, most recently active first."""
    filters = []
    if status:
        filters.append(Incident.status == status.value)
    if severity:
        filters.append(Incident.severity == severity.value)
    if service:
        filters.append(Incident.service.ilike(f"%{service}%"))
    if start_time:
        filters.append(Incident.detected_at >= _parse_time(start_time, "start_time"))
    if end_time:
        filters.append(Incident.detected_at <= _parse_time(end_time, "end_time"))

    query = (
        db.query(Incident).filter(*filters).order_by(*ACTIVITY_ORDER, Incident.detected_at.desc())
    )
    total = query.count()
    rows = query.offset(offset).limit(limit).all()

    http_requests_total.labels(method="GET", endpoint="/api/v1/incidents", status=200).inc()
    return JSONResponse(
        content={
            "incidents": [
                IncidentResponse.model_validate(row).model_dump(mode="json") for row in rows
            ],
            "total": total,
            "limit": limit,
            "offset": offset,
            "has_more": (offset + limit) < total,
        }
    )


@router.get("/summary")
async def incident_summary(db: Session = Depends(get_db)) -> JSONResponse:
    """Count open (unresolved) incidents by status and severity."""
    open_incidents = Incident.status != IncidentStatus.RESOLVED.value

    def counts(column):
        return dict(db.query(column, func.count()).filter(open_incidents).group_by(column).all())

    http_requests_total.labels(method="GET", endpoint="/api/v1/incidents/summary", status=200).inc()
    by_status = counts(Incident.status)
    return JSONResponse(
        content={
            "open": sum(by_status.values()),
            "by_status": by_status,
            "by_severity": counts(Incident.severity),
        }
    )


@router.get("/{incident_id}")
async def get_incident(
    incident_id: str,
    db: Session = Depends(get_db),
) -> JSONResponse:
    """Get incident details with the source logs linked to it."""
    row = db.query(Incident).filter(Incident.incident_id == incident_id).first()
    if not row:
        http_requests_total.labels(
            method="GET", endpoint="/api/v1/incidents/{incident_id}", status=404
        ).inc()
        raise HTTPException(status_code=404, detail="Incident not found")

    response = IncidentResponse.model_validate(row)
    logs = (
        db.query(
            LogEntry,
            AnomalyResult.anomaly_score,
            AnomalyResult.detection_method,
            AnomalyResult.llm_reasoning,
        )
        .join(AnomalyResult, AnomalyResult.log_entry_id == LogEntry.id)
        .filter(LogEntry.id.in_([UUID(log_id) for log_id in row.source_log_ids]))
        .order_by(LogEntry.timestamp.desc())
        .all()
    )
    response.source_logs = [
        IncidentSourceLog(
            id=log.id,
            timestamp=log.timestamp,
            level=log.level,
            service=log.service,
            message=log.message,
            anomaly_score=score,
            detection_method=method,
            llm_reasoning=reasoning,
        )
        for log, score, method, reasoning in logs
    ]
    response.status_history = [
        IncidentStatusEvent.model_validate(event) for event in row.status_events
    ]

    http_requests_total.labels(
        method="GET", endpoint="/api/v1/incidents/{incident_id}", status=200
    ).inc()
    return JSONResponse(content=response.model_dump(mode="json"))


@router.patch("/{incident_id}")
async def update_incident_status(
    incident_id: str,
    update: IncidentStatusUpdate,
    db: Session = Depends(get_db),
) -> JSONResponse:
    """Move an incident forward through its lifecycle (detected -> ... -> resolved)."""
    row = db.query(Incident).filter(Incident.incident_id == incident_id).first()
    if not row:
        http_requests_total.labels(
            method="PATCH", endpoint="/api/v1/incidents/{incident_id}", status=404
        ).inc()
        raise HTTPException(status_code=404, detail="Incident not found")

    current = INCIDENT_STATUS_ORDER.index(row.status)
    requested = INCIDENT_STATUS_ORDER.index(update.status.value)
    if requested < current:
        http_requests_total.labels(
            method="PATCH", endpoint="/api/v1/incidents/{incident_id}", status=409
        ).inc()
        raise HTTPException(
            status_code=409,
            detail=f"Cannot move incident from '{row.status}' back to '{update.status.value}'",
        )

    record_status_change(row, update.status)
    row.recommended_actions = build_recommended_actions(row)
    db.commit()

    http_requests_total.labels(
        method="PATCH", endpoint="/api/v1/incidents/{incident_id}", status=200
    ).inc()
    return JSONResponse(content=IncidentResponse.model_validate(row).model_dump(mode="json"))
