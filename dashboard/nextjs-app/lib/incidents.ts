/**
 * Incident display rules shared by the incident views.
 */

import { Incident, IncidentSeverity, IncidentStatus } from "./api";

/** Lifecycle order, as the backend enforces it */
export const INCIDENT_STATUSES: IncidentStatus[] = [
    "detected",
    "validated",
    "acknowledged",
    "investigating",
    "resolved",
];

/** Most severe first */
export const INCIDENT_SEVERITIES: IncidentSeverity[] = ["CRITICAL", "HIGH", "MEDIUM", "LOW"];

export type IncidentSort = "severity" | "confidence" | "detected_at";

export type IncidentTimeRange = "1h" | "24h" | "7d" | "all";

const TIME_RANGE_MS: Record<Exclude<IncidentTimeRange, "all">, number> = {
    "1h": 3_600_000,
    "24h": 86_400_000,
    "7d": 604_800_000,
};

/**
 * Parse a backend timestamp. The backend stores UTC without an offset,
 * which JavaScript would otherwise read as local time.
 */
export function parseUtc(value: string): Date {
    const hasOffset = /(?:Z|[+-]\d{2}:?\d{2})$/.test(value);
    return new Date(hasOffset ? value : `${value}Z`);
}

/** Start of a time range, in the backend's offset-less UTC format */
export function timeRangeStart(range: IncidentTimeRange): string | undefined {
    if (range === "all") return undefined;
    return new Date(Date.now() - TIME_RANGE_MS[range]).toISOString().slice(0, -1);
}

export function sortIncidents(incidents: Incident[], sort: IncidentSort): Incident[] {
    // Ranked least severe first, so the generic descending sort puts CRITICAL first
    const severity = [...INCIDENT_SEVERITIES].reverse();
    const valueOf: Record<IncidentSort, (incident: Incident) => number> = {
        severity: (incident) => severity.indexOf(incident.severity) + 1,
        confidence: (incident) => incident.confidence,
        detected_at: (incident) => parseUtc(incident.detected_at).getTime(),
    };
    return [...incidents].sort((a, b) => valueOf[sort](b) - valueOf[sort](a));
}

/**
 * Statuses an operator can move an incident to from its current status.
 * "validated" is set by LLM validation, not by an operator.
 */
export function nextStatuses(status: IncidentStatus): IncidentStatus[] {
    const ahead = INCIDENT_STATUSES.slice(INCIDENT_STATUSES.indexOf(status) + 1);
    return ahead.filter((candidate) => candidate !== "validated");
}
