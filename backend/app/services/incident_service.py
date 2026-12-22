"""Incident service: turns anomaly detection output into operator-facing incidents."""

import logging
from datetime import datetime, timedelta
from uuid import UUID, uuid4

from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.config import get_settings
from app.db.postgres import AnomalyResult, Incident, IncidentStatusEvent, LogEntry
from app.models.incident import IncidentSeverity, IncidentStatus, classify_severity

logger = logging.getLogger(__name__)

# Newest source logs retained per incident, so grouping cannot grow the payload without bound
MAX_SOURCE_LOGS = 100

# Detector names as exposed in Incident.anomaly_sources
STATISTICAL_SOURCES = {"IsolationForest": "isolation_forest", "Z-score": "zscore", "IQR": "iqr"}
HDBSCAN_OUTLIER_SOURCE = "hdbscan_outlier"
LLM_VALIDATION_SOURCE = "llm_validation"
SOURCE_ORDER = ["isolation_forest", "zscore", "iqr", HDBSCAN_OUTLIER_SOURCE, LLM_VALIDATION_SOURCE]

# Log levels ordered by operational impact, highest first
LOG_LEVEL_ORDER = ["FATAL", "CRITICAL", "ERROR", "WARN", "WARNING", "INFO", "DEBUG", "TRACE"]

# Most recently active incident first; the incident_id tie-break keeps merges deterministic
ACTIVITY_ORDER = (Incident.last_detected_at.desc(), Incident.incident_id)


def detection_sources(anomaly_result: AnomalyResult) -> list[str]:
    """List the detectors that flagged one anomaly result.

    LLM validation is deliberately absent: stored reasoning text may be an
    explanation or a negative verdict, so callers pass ``llm_validated``
    only after a positive, threshold-passing LLM verdict.
    """
    sources = []
    if anomaly_result.is_anomaly and anomaly_result.detection_method in STATISTICAL_SOURCES:
        sources.append(STATISTICAL_SOURCES[anomaly_result.detection_method])
    if anomaly_result.cluster_id == -1:
        sources.append(HDBSCAN_OUTLIER_SOURCE)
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
    count = len(incident.source_log_ids)
    capped = "+" if count == MAX_SOURCE_LOGS else ""
    return (
        f"{count}{capped} anomalous log(s) detected in {incident.service} "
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


def record_status_change(incident: Incident, status: IncidentStatus) -> None:
    """Move an incident to a lifecycle status and append the change to its audit trail.

    The caller owns the transaction and commits; nothing is committed here.
    A request for the status the incident already has records no change.
    """
    if incident.status == status.value:
        return
    incident.status = status.value
    incident.status_events.append(IncidentStatusEvent(status=status.value))


class IncidentService:
    """Service that raises and maintains incidents from anomaly detection results."""

    def generate_incidents(
        self, log_ids: list[UUID], db: Session, *, llm_validated: bool = False
    ) -> list[Incident]:
        """Create or update incidents for logs flagged by any detector.

        The caller owns the transaction and commits; nothing is committed here.

        Args:
            log_ids: Log entries whose anomaly results may have changed
            db: Database session
            llm_validated: The LLM positively confirmed these logs above the
                confidence threshold; marks their incident validated

        Returns:
            The incidents created or updated
        """
        if not log_ids:
            return []
        settings = get_settings()
        grouping = settings.incident_grouping
        now = datetime.utcnow()
        idle_before = now - timedelta(minutes=settings.incident_episode_idle_minutes)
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
        # Detections of one call share the incident looked up for their group
        open_incidents: dict[UUID | str, Incident] = {}
        touched = {}
        for result in flagged:
            log = logs.get(result.log_entry_id)
            if log is None:
                continue
            group = log.id if grouping == "detection" else log.service
            incident = open_incidents.get(group)
            if incident is None:
                found = self._find_open(db, log, grouping, idle_before)
                incident = found if found is not None else self._create(db, log, grouping, now)
                open_incidents[group] = incident
            self._merge(incident, log, result, db, llm_validated=llm_validated, now=now)
            touched[incident.incident_id] = incident
        return list(touched.values())

    def _find_open(
        self, db: Session, log: LogEntry, grouping: str, idle_before: datetime
    ) -> Incident | None:
        """Return the open incident a detection merges into, or None to start a new one.

        PostgreSQL holds the row until the caller commits, so concurrent merges of
        one incident read each other's writes. SQLite ignores the lock.
        """
        if grouping == "episode":
            latest = (
                db.query(Incident)
                .filter(Incident.service == log.service)
                .order_by(*ACTIVITY_ORDER)
                .with_for_update()
                .first()
            )
            if (
                latest is not None
                and latest.status != IncidentStatus.RESOLVED.value
                and latest.last_detected_at >= idle_before
            ):
                return latest
            return None
        return self._find_open_by_key(db, self._grouping_key(log, grouping))

    def _find_open_by_key(self, db: Session, key: str) -> Incident | None:
        """Return the open incident holding a grouping key, locked until the caller commits."""
        return (
            db.query(Incident)
            .filter(Incident.grouping_key == key, Incident.status != IncidentStatus.RESOLVED.value)
            .order_by(*ACTIVITY_ORDER)
            .with_for_update()
            .first()
        )

    def _grouping_key(self, log: LogEntry, grouping: str, episode_id: str = "") -> str:
        """Build the key shared by the incidents one detection merges into.

        An episode is keyed by the incident that opened it, a detection by its log.
        """
        if grouping == "detection":
            return f"{log.service}:detection:{log.id}"
        if grouping == "episode":
            return f"{log.service}:episode:{episode_id}"
        return log.service

    def _create(self, db: Session, log: LogEntry, grouping: str, now: datetime) -> Incident:
        """Insert a new open incident, or return the rival that won the same grouping key.

        The insert runs in a savepoint, so a uniqueness violation caused by a
        concurrent transaction leaves the caller's transaction usable.
        """
        incident_id = new_incident_id()
        key = self._grouping_key(log, grouping, incident_id)
        incident = Incident(
            incident_id=incident_id,
            grouping_key=key,
            service=log.service,
            severity=IncidentSeverity.LOW.value,
            status=IncidentStatus.DETECTED.value,
            confidence=0.0,
            log_level=log.level,
            anomaly_sources=[],
            source_log_ids=[],
            impact="",
            recommended_actions=[],
            detected_at=now,
            last_detected_at=now,
        )
        try:
            # The insert must run inside the savepoint: beginning one flushes pending state first
            with db.begin_nested():
                db.add(incident)
                db.flush()
        except IntegrityError:
            rival = self._find_open_by_key(db, key)
            if rival is None:
                raise
            logger.info(f"Merged detection into concurrently created incident {rival.incident_id}")
            return rival
        return incident

    def _merge(
        self,
        incident: Incident,
        log: LogEntry,
        result: AnomalyResult,
        db: Session,
        *,
        llm_validated: bool,
        now: datetime,
    ) -> None:
        """Fold one flagged log into its group's open incident."""
        log_id = str(log.id)
        if log_id not in incident.source_log_ids:
            ids = [*incident.source_log_ids, log_id]
            if len(ids) > MAX_SOURCE_LOGS:
                # Keep the newest logs by their own timestamp, not by arrival order
                timestamps = {log.id: log.timestamp}
                timestamps.update(
                    db.query(LogEntry.id, LogEntry.timestamp)
                    .filter(LogEntry.id.in_([UUID(value) for value in ids]))
                    .all()
                )
                ids = [str(key) for key, _ in sorted(timestamps.items(), key=lambda kv: kv[1])][
                    -MAX_SOURCE_LOGS:
                ]
            incident.source_log_ids = ids
        sources = set(incident.anomaly_sources) | set(detection_sources(result))
        if llm_validated:
            sources.add(LLM_VALIDATION_SOURCE)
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
            record_status_change(incident, IncidentStatus.VALIDATED)
        incident.last_detected_at = now
        incident.severity = classify_severity(
            incident.confidence, incident.log_level, len(incident.anomaly_sources)
        )
        incident.impact = build_impact(incident)
        incident.recommended_actions = build_recommended_actions(incident)


# Global instance
incident_service = IncidentService()
