"""Incident service: turns anomaly detection output into operator-facing incidents."""

import logging
from datetime import datetime
from uuid import UUID, uuid4

from sqlalchemy.orm import Session

from app.db.postgres import AnomalyResult, Incident, LogEntry
from app.models.incident import IncidentSeverity, IncidentStatus, classify_severity

logger = logging.getLogger(__name__)

# Detector names as exposed in Incident.anomaly_sources
STATISTICAL_SOURCES = {"IsolationForest": "isolation_forest", "Z-score": "zscore", "IQR": "iqr"}
HDBSCAN_OUTLIER_SOURCE = "hdbscan_outlier"
LLM_VALIDATION_SOURCE = "llm_validation"
SOURCE_ORDER = ["isolation_forest", "zscore", "iqr", HDBSCAN_OUTLIER_SOURCE, LLM_VALIDATION_SOURCE]

# Log levels ordered by operational impact, highest first
LOG_LEVEL_ORDER = ["FATAL", "CRITICAL", "ERROR", "WARN", "WARNING", "INFO", "DEBUG", "TRACE"]


def detection_sources(anomaly_result: AnomalyResult) -> list[str]:
    """List the detectors that flagged one anomaly result."""
    sources = []
    if anomaly_result.is_anomaly and anomaly_result.detection_method in STATISTICAL_SOURCES:
        sources.append(STATISTICAL_SOURCES[anomaly_result.detection_method])
    if anomaly_result.cluster_id == -1:
        sources.append(HDBSCAN_OUTLIER_SOURCE)
    if anomaly_result.llm_reasoning is not None:
        sources.append(LLM_VALIDATION_SOURCE)
    return sources


def confidence_for_score(method: str, score: float) -> float:
    """Map a detector's raw anomaly score to a 0-1 confidence."""
    if method == "IsolationForest":
        # -score_samples is already on a 0-1-like scale
        return min(1.0, max(0.0, score))
    if method == "Z-score":
        return min(1.0, max(0.0, score / 6.0))
    if method == "IQR":
        return min(1.0, max(0.0, score / 3.0))
    return 0.0


def _higher_level(first: str, second: str) -> str:
    """Return the operationally more severe of two log levels."""
    known = [level for level in (first, second) if level in LOG_LEVEL_ORDER]
    if len(known) < 2:
        return first if first in known else second
    return min(known, key=LOG_LEVEL_ORDER.index)


def build_impact(incident: Incident) -> str:
    """Describe the incident's operational impact in plain language."""
    return (
        f"{len(incident.source_log_ids)} anomalous log(s) detected in {incident.service} "
        f"(highest level: {incident.log_level})"
    )


def build_recommended_actions(incident: Incident) -> list[str]:
    """Suggest the next operator actions for the incident's lifecycle state."""
    if incident.status == IncidentStatus.RESOLVED.value:
        return []
    actions = ["Review the source logs linked to the incident"]
    if LLM_VALIDATION_SOURCE not in incident.anomaly_sources:
        actions.append("Run LLM validation to confirm the anomaly")
    if incident.status in (IncidentStatus.DETECTED.value, IncidentStatus.VALIDATED.value):
        actions.append("Acknowledge the incident")
    if incident.status in (IncidentStatus.ACKNOWLEDGED.value, IncidentStatus.INVESTIGATING.value):
        actions.append("Resolve the incident once the service has recovered")
    actions.append(f"Investigate recent changes in {incident.service}")
    return actions


def new_incident_id() -> str:
    """Generate a readable, unique incident ID (inc-YYYY-MM-DD-xxxxxxxx)."""
    return f"inc-{datetime.utcnow():%Y-%m-%d}-{uuid4().hex[:8]}"


class IncidentService:
    """Service that raises and maintains incidents from anomaly detection results."""

    def generate_incidents(self, log_ids: list[UUID], db: Session) -> list[Incident]:
        """Create or update incidents for logs flagged by any detector.

        The caller owns the transaction and commits; nothing is committed here.

        Args:
            log_ids: Log entries whose anomaly results may have changed
            db: Database session

        Returns:
            The incidents created or updated
        """
        if not log_ids:
            return []
        # Make freshly added anomaly results visible to the query below
        db.flush()
        flagged = [
            result
            for result in db.query(AnomalyResult)
            .filter(AnomalyResult.log_entry_id.in_(log_ids))
            .all()
            if detection_sources(result)
        ]
        if not flagged:
            return []
        logs = {
            log.id: log
            for log in db.query(LogEntry)
            .filter(LogEntry.id.in_([result.log_entry_id for result in flagged]))
            .all()
        }
        services = list(
            {logs[result.log_entry_id].service for result in flagged if result.log_entry_id in logs}
        )
        open_incidents = {
            incident.service: incident
            for incident in db.query(Incident)
            .filter(
                Incident.status != IncidentStatus.RESOLVED.value, Incident.service.in_(services)
            )
            .all()
        }
        touched = {}
        for result in flagged:
            log = logs.get(result.log_entry_id)
            if log is None:
                continue
            incident = open_incidents.get(log.service)
            if incident is None:
                incident = Incident(
                    incident_id=new_incident_id(),
                    service=log.service,
                    severity=IncidentSeverity.LOW.value,
                    status=IncidentStatus.DETECTED.value,
                    confidence=0.0,
                    log_level=log.level,
                    anomaly_sources=[],
                    source_log_ids=[],
                    impact="",
                    recommended_actions=[],
                )
                db.add(incident)
                open_incidents[log.service] = incident
            self._merge(incident, log, result)
            touched[incident.incident_id] = incident
        return list(touched.values())

    def _merge(self, incident: Incident, log: LogEntry, result: AnomalyResult) -> None:
        """Fold one flagged log into its service's open incident."""
        log_id = str(log.id)
        if log_id not in incident.source_log_ids:
            incident.source_log_ids = [*incident.source_log_ids, log_id]
        sources = set(incident.anomaly_sources) | set(detection_sources(result))
        incident.anomaly_sources = [source for source in SOURCE_ORDER if source in sources]
        if result.is_anomaly:
            incident.confidence = max(
                incident.confidence,
                confidence_for_score(result.detection_method, result.anomaly_score),
            )
        incident.log_level = _higher_level(incident.log_level, log.level)
        if (
            incident.status == IncidentStatus.DETECTED.value
            and LLM_VALIDATION_SOURCE in incident.anomaly_sources
        ):
            incident.status = IncidentStatus.VALIDATED.value
        incident.severity = classify_severity(
            incident.confidence, incident.log_level, len(incident.anomaly_sources)
        )
        incident.impact = build_impact(incident)
        incident.recommended_actions = build_recommended_actions(incident)


# Global instance
incident_service = IncidentService()
