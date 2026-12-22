"use client";

import { IncidentSeverity, IncidentStatus } from "@/lib/api";
import { INCIDENT_SEVERITIES, INCIDENT_STATUSES, IncidentSort, IncidentTimeRange } from "@/lib/incidents";

export interface IncidentFilters {
    status: IncidentStatus | "";
    severity: IncidentSeverity | "";
    timeRange: IncidentTimeRange;
}

interface IncidentFiltersProps {
    filters: IncidentFilters;
    sort: IncidentSort;
    onFilterChange: (filters: IncidentFilters) => void;
    onSortChange: (sort: IncidentSort) => void;
}

const selectClass =
    "h-10 rounded-md border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring";

const capitalize = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);

export function IncidentFilters({ filters, sort, onFilterChange, onSortChange }: IncidentFiltersProps) {
    const update = (field: keyof IncidentFilters, value: IncidentFilters[keyof IncidentFilters]) => {
        onFilterChange({ ...filters, [field]: value });
    };

    return (
        <div className="flex flex-wrap gap-4">
            <div className="flex flex-col gap-1.5">
                <label htmlFor="incident-status" className="text-sm text-muted-foreground">
                    Status
                </label>
                <select
                    id="incident-status"
                    className={selectClass}
                    value={filters.status}
                    onChange={(event) => update("status", event.target.value as IncidentFilters["status"])}
                >
                    <option value="">All statuses</option>
                    {INCIDENT_STATUSES.map((status) => (
                        <option key={status} value={status}>
                            {capitalize(status)}
                        </option>
                    ))}
                </select>
            </div>

            <div className="flex flex-col gap-1.5">
                <label htmlFor="incident-severity" className="text-sm text-muted-foreground">
                    Severity
                </label>
                <select
                    id="incident-severity"
                    className={selectClass}
                    value={filters.severity}
                    onChange={(event) =>
                        update("severity", event.target.value as IncidentFilters["severity"])
                    }
                >
                    <option value="">All severities</option>
                    {INCIDENT_SEVERITIES.map((severity) => (
                        <option key={severity} value={severity}>
                            {severity}
                        </option>
                    ))}
                </select>
            </div>

            <div className="flex flex-col gap-1.5">
                <label htmlFor="incident-time-range" className="text-sm text-muted-foreground">
                    Detected
                </label>
                <select
                    id="incident-time-range"
                    className={selectClass}
                    value={filters.timeRange}
                    onChange={(event) =>
                        update("timeRange", event.target.value as IncidentTimeRange)
                    }
                >
                    <option value="1h">Last hour</option>
                    <option value="24h">Last 24 hours</option>
                    <option value="7d">Last 7 days</option>
                    <option value="all">Any time</option>
                </select>
            </div>

            <div className="flex flex-col gap-1.5">
                <label htmlFor="incident-sort" className="text-sm text-muted-foreground">
                    Sort by
                </label>
                <select
                    id="incident-sort"
                    className={selectClass}
                    value={sort}
                    onChange={(event) => onSortChange(event.target.value as IncidentSort)}
                >
                    <option value="detected_at">Newest first</option>
                    <option value="severity">Severity</option>
                    <option value="confidence">Confidence</option>
                </select>
            </div>
        </div>
    );
}
