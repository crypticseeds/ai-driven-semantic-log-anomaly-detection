"use client";

import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { RefreshCw } from "lucide-react";
import { api, Incident } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Loading } from "@/components/ui/loading";
import { IncidentSort, parseUtc, sortIncidents, timeRangeStart } from "@/lib/incidents";
import { IncidentDetail } from "@/components/incidents/incident-detail";
import { IncidentFilters } from "@/components/incidents/incident-filters";
import { SeverityBadge, StatusBadge } from "@/components/incidents/incident-badges";
import { notifyIncidentsChanged } from "@/components/incidents/use-incident-summary";

const COLUMNS = 7;

export default function IncidentsPage() {
    const [incidents, setIncidents] = useState<Incident[]>([]);
    const [total, setTotal] = useState(0);
    const [initialized, setInitialized] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [filters, setFilters] = useState<IncidentFilters>({
        status: "",
        severity: "",
        timeRange: "all",
    });
    const [sort, setSort] = useState<IncidentSort>("detected_at");
    const [expandedId, setExpandedId] = useState<string | null>(null);

    const fetchIncidents = useCallback(async () => {
        try {
            setError(null);
            const response = await api.getIncidents({
                status: filters.status || undefined,
                severity: filters.severity || undefined,
                start_time: timeRangeStart(filters.timeRange),
                limit: 1000,
            });
            setIncidents(response.incidents || []);
            setTotal(response.total);
        } catch (err) {
            setError("Failed to load incidents. Please check your connection.");
            console.error("Error fetching incidents:", err);
        } finally {
            setInitialized(true);
        }
    }, [filters]);

    useEffect(() => {
        fetchIncidents();
    }, [fetchIncidents]);

    const sorted = useMemo(() => sortIncidents(incidents, sort), [incidents, sort]);

    const toggleExpanded = (incidentId: string) => {
        setExpandedId((current) => (current === incidentId ? null : incidentId));
    };

    // A status change settles against the backend: reload the list, and refresh the navigation count
    const handleStatusSettled = () => {
        fetchIncidents();
        notifyIncidentsChanged();
    };

    // Later reloads keep the list on screen so an expanded incident does not close
    if (!initialized) {
        return (
            <div className="flex items-center justify-center min-h-[400px]">
                <Loading text="Loading incidents..." />
            </div>
        );
    }

    return (
        <div className="space-y-6">
            <div>
                <h2 className="text-2xl font-bold">Incidents</h2>
                <p className="text-muted-foreground mt-1">
                    Active incidents across your services, by severity and confidence
                </p>
            </div>

            <IncidentFilters
                filters={filters}
                sort={sort}
                onFilterChange={setFilters}
                onSortChange={setSort}
            />

            {error && (
                <Card className="border-destructive/50 bg-destructive/5">
                    <CardContent className="flex items-center justify-between pt-6">
                        <span className="text-sm text-destructive">{error}</span>
                        <Button onClick={fetchIncidents} variant="outline" size="sm">
                            <RefreshCw className="mr-2 h-4 w-4" />
                            Retry
                        </Button>
                    </CardContent>
                </Card>
            )}

            {/* Keep the list off screen while a failed load leaves nothing trustworthy to show */}
            {(sorted.length > 0 || !error) && (
                <Card>
                    <CardContent className="p-0">
                        {sorted.length === 0 ? (
                            <div className="flex flex-col items-center justify-center gap-1 p-12 text-center">
                                <p className="font-medium">No incidents match the current filters</p>
                                <p className="text-sm text-muted-foreground">
                                    Widen the filters, or wait for anomaly detection to raise incidents
                                </p>
                            </div>
                        ) : (
                            <div className="overflow-x-auto">
                                <table className="w-full text-sm">
                                    <thead>
                                        <tr className="border-b border-border text-left text-xs text-muted-foreground">
                                            {[
                                                "Incident ID",
                                                "Service",
                                                "Severity",
                                                "Status",
                                                "Confidence",
                                                "Detected",
                                                "Detection methods",
                                            ].map((column) => (
                                                <th key={column} className="px-4 py-3 font-medium">
                                                    {column}
                                                </th>
                                            ))}
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {sorted.map((incident) => {
                                            const expanded = expandedId === incident.incident_id;
                                            return (
                                                <Fragment key={incident.incident_id}>
                                                    <tr className="border-b border-border">
                                                        <td className="px-4 py-3 font-mono text-xs">
                                                            <button
                                                                type="button"
                                                                className="text-primary hover:underline"
                                                                aria-expanded={expanded}
                                                                onClick={() => toggleExpanded(incident.incident_id)}
                                                            >
                                                                {incident.incident_id}
                                                            </button>
                                                        </td>
                                                        <td className="px-4 py-3">{incident.service}</td>
                                                        <td className="px-4 py-3">
                                                            <SeverityBadge severity={incident.severity} />
                                                        </td>
                                                        <td className="px-4 py-3">
                                                            <StatusBadge status={incident.status} />
                                                        </td>
                                                        <td className="px-4 py-3 tabular-nums">
                                                            {Math.round(incident.confidence * 100)}%
                                                        </td>
                                                        <td className="px-4 py-3">
                                                            <time dateTime={incident.detected_at}>
                                                                {parseUtc(incident.detected_at).toLocaleString()}
                                                            </time>
                                                        </td>
                                                        <td className="px-4 py-3">
                                                            {incident.anomaly_sources.map((source) => (
                                                                <span
                                                                    key={source}
                                                                    className="mr-1.5 inline-block rounded bg-muted px-1.5 py-0.5 text-xs"
                                                                >
                                                                    {source.replace(/_/g, " ")}
                                                                </span>
                                                            ))}
                                                        </td>
                                                    </tr>
                                                    {expanded && (
                                                        <tr className="border-b border-border bg-muted/20">
                                                            <td colSpan={COLUMNS} className="px-4 py-3">
                                                                <IncidentDetail
                                                                    incident={incident}
                                                                    onSettled={handleStatusSettled}
                                                                />
                                                            </td>
                                                        </tr>
                                                    )}
                                                </Fragment>
                                            );
                                        })}
                                    </tbody>
                                </table>
                            </div>
                        )}
                        <p className="border-t border-border px-4 py-2 text-xs text-muted-foreground">
                            Showing {sorted.length} of {total} incident{total === 1 ? "" : "s"}
                        </p>
                    </CardContent>
                </Card>
            )}
        </div>
    );
}
