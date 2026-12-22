"""Pydantic models for incidents."""

from datetime import datetime
from enum import Enum
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator


class IncidentSeverity(str, Enum):
    """Operational impact of an incident."""

    LOW = "LOW"
    MEDIUM = "MEDIUM"
    HIGH = "HIGH"
    CRITICAL = "CRITICAL"


class IncidentStatus(str, Enum):
    """Incident lifecycle, declared in lifecycle order."""

    DETECTED = "detected"  # Anomaly detected by ML pipeline
    VALIDATED = "validated"  # Confirmed by LLM validation
    ACKNOWLEDGED = "acknowledged"  # Operator has seen the incident
    INVESTIGATING = "investigating"  # Active investigation in progress
    RESOLVED = "resolved"  # Incident closed


INCIDENT_STATUS_ORDER = [status.value for status in IncidentStatus]

# Severity is derived from a 0-1 impact score built from three inputs:
# detector confidence, log level (ERROR > WARN > INFO) and the number of
# detection methods that flagged the incident.
CONFIDENCE_WEIGHT = 0.5
LOG_LEVEL_WEIGHT = 0.3
SOURCE_WEIGHT = 0.2
MAX_COUNTED_SOURCES = 3
LOG_LEVEL_IMPACT = {"ERROR": 1.0, "WARN": 0.6, "WARNING": 0.6}
DEFAULT_LOG_LEVEL_IMPACT = 0.1
SEVERITY_THRESHOLDS = (
    (0.75, IncidentSeverity.CRITICAL),
    (0.55, IncidentSeverity.HIGH),
    (0.35, IncidentSeverity.MEDIUM),
)


def classify_severity(confidence: float, log_level: str, source_count: int) -> IncidentSeverity:
    """Classify an incident from detector confidence, log level and detector agreement.

    Args:
        confidence: Highest detector confidence (0.0 to 1.0)
        log_level: Highest log level among the incident's source logs
        source_count: Number of detection methods that flagged the incident
    """
    level_impact = LOG_LEVEL_IMPACT.get(str(log_level).upper(), DEFAULT_LOG_LEVEL_IMPACT)
    source_impact = min(source_count, MAX_COUNTED_SOURCES) / MAX_COUNTED_SOURCES
    impact = (
        CONFIDENCE_WEIGHT * min(1.0, max(0.0, confidence))
        + LOG_LEVEL_WEIGHT * level_impact
        + SOURCE_WEIGHT * source_impact
    )
    for threshold, severity in SEVERITY_THRESHOLDS:
        if impact >= threshold:
            return severity
    return IncidentSeverity.LOW


class IncidentStatusUpdate(BaseModel):
    """Partial update of an incident."""

    status: IncidentStatus


class IncidentStatusEvent(BaseModel):
    """A recorded lifecycle transition of an incident."""

    model_config = ConfigDict(from_attributes=True)

    status: IncidentStatus
    changed_at: datetime


class IncidentSourceLog(BaseModel):
    """A source log linked to an incident."""

    model_config = ConfigDict(from_attributes=True)

    id: str
    timestamp: datetime
    level: str
    service: str
    message: str
    anomaly_score: float | None = None
    detection_method: str | None = None
    llm_reasoning: str | None = None

    @field_validator("id", mode="before")
    @classmethod
    def stringify_id(cls, value: UUID) -> str:
        """Accept UUID objects from the database."""
        return str(value)


class IncidentResponse(BaseModel):
    """Incident as returned by the API."""

    model_config = ConfigDict(from_attributes=True)

    incident_id: str
    service: str
    severity: IncidentSeverity
    confidence: float
    anomaly_sources: list[str]
    detected_at: datetime
    last_detected_at: datetime
    status: IncidentStatus
    impact: str
    recommended_actions: list[str]
    log_level: str
    source_log_ids: list[str] = Field(default_factory=list)
    source_logs: list[IncidentSourceLog] = Field(default_factory=list)
    status_history: list[IncidentStatusEvent] = Field(default_factory=list)
    created_at: datetime
    updated_at: datetime
