"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { AlertCircle, ExternalLink } from "lucide-react";
import { api, APIError, Incident, IncidentSourceLog, IncidentStatus } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Loading } from "@/components/ui/loading";
import { nextStatuses, parseUtc } from "@/lib/incidents";
import { StatusBadge } from "./incident-badges";

interface IncidentDetailProps {
    /** The incident as listed; its detail is fetched on mount and whenever it changes */
    incident: Incident;
    /** Called once a status change request has settled, so the list reloads */
    onSettled: () => void;
}

const ACTION_LABEL: Partial<Record<IncidentStatus, string>> = {
    acknowledged: "Acknowledge",
    investigating: "Investigate",
    resolved: "Resolve",
};

function formatTime(value: string) {
    return parseUtc(value).toLocaleString();
}

function sourceLogHref(log: IncidentSourceLog) {
    // No page accepts a log ID, so link to the explorer narrowed to this log's service and level
    const params = new URLSearchParams({
        service: log.service,
        level: log.level,
        is_anomaly: "true",
    });
    return `/logs?${params.toString()}`;
}

export function IncidentDetail({ incident, onSettled }: IncidentDetailProps) {
    const [detail, setDetail] = useState<Incident | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [pendingStatus, setPendingStatus] = useState<IncidentStatus | null>(null);
    const [updating, setUpdating] = useState(false);
    const [updateError, setUpdateError] = useState<string | null>(null);

    useEffect(() => {
        let cancelled = false;
        setDetail(null);
        setError(null);
        setUpdateError(null);
        api.getIncident(incident.incident_id)
            .then((response) => {
                if (!cancelled) setDetail(response);
            })
            .catch((err) => {
                if (cancelled) return;
                console.error("Error fetching incident:", err);
                setError("Failed to load the incident details. Please try again.");
            });
        return () => {
            cancelled = true;
        };
    }, [incident.incident_id, incident.updated_at]);

    const confirmStatusChange = async () => {
        if (!pendingStatus) return;
        setUpdating(true);
        try {
            await api.updateIncidentStatus(incident.incident_id, pendingStatus);
        } catch (err) {
            console.error("Error updating incident status:", err);
            setUpdateError(
                err instanceof APIError && err.status === 409
                    ? "This incident has already moved past that status."
                    : "Failed to update the status. Please try again.",
            );
        } finally {
            setPendingStatus(null);
            setUpdating(false);
            onSettled();
        }
    };

    return (
        <div className="space-y-6 rounded-md border bg-background p-4" data-testid="incident-detail">
            {error ? (
                <p className="inline-flex items-center gap-2 text-sm text-destructive">
                    <AlertCircle className="h-4 w-4" />
                    {error}
                </p>
            ) : !detail ? (
                <Loading text="Loading incident details..." />
            ) : (
                <>
                    <div className="grid gap-6 md:grid-cols-2">
                        <div className="space-y-6">
                            <section aria-label="Impact and recommended actions">
                                <h4 className="mb-2 text-sm font-semibold">Impact</h4>
                                <p className="text-sm">{detail.impact}</p>
                                {detail.recommended_actions.length > 0 && (
                                    <>
                                        <h4 className="mb-2 mt-4 text-sm font-semibold">
                                            Recommended actions
                                        </h4>
                                        <ul className="list-disc space-y-1 pl-5 text-sm">
                                            {detail.recommended_actions.map((action) => (
                                                <li key={action}>{action}</li>
                                            ))}
                                        </ul>
                                    </>
                                )}
                            </section>

                            <section aria-label="Status history">
                                <h4 className="mb-2 text-sm font-semibold">Status history</h4>
                                <ol className="space-y-1.5 text-sm">
                                    <li className="flex flex-wrap items-center gap-2">
                                        <StatusBadge status="detected" />
                                        <time dateTime={detail.detected_at}>
                                            {formatTime(detail.detected_at)}
                                        </time>
                                    </li>
                                    {detail.status_history.map((event) => (
                                        <li
                                            key={event.changed_at}
                                            className="flex flex-wrap items-center gap-2"
                                        >
                                            <StatusBadge status={event.status} />
                                            <time dateTime={event.changed_at}>
                                                {formatTime(event.changed_at)}
                                            </time>
                                        </li>
                                    ))}
                                </ol>
                            </section>
                        </div>

                        <div className="space-y-6">
                            <section aria-label="Status update">
                                <h4 className="mb-2 text-sm font-semibold">Status update</h4>
                                {pendingStatus ? (
                                    <div className="space-y-3">
                                        <p className="text-sm">
                                            Change status to <span className="font-semibold capitalize">{pendingStatus}</span>?
                                        </p>
                                        <div className="flex gap-2">
                                            <Button size="sm" onClick={confirmStatusChange} disabled={updating}>
                                                {updating ? "Updating..." : "Confirm"}
                                            </Button>
                                            <Button
                                                size="sm"
                                                variant="outline"
                                                onClick={() => setPendingStatus(null)}
                                                disabled={updating}
                                            >
                                                Cancel
                                            </Button>
                                        </div>
                                    </div>
                                ) : (
                                    <div className="flex flex-wrap gap-2">
                                        {nextStatuses(incident.status).map((status) => (
                                            <Button
                                                key={status}
                                                size="sm"
                                                variant="outline"
                                                onClick={() => {
                                                    setUpdateError(null);
                                                    setPendingStatus(status);
                                                }}
                                            >
                                                {ACTION_LABEL[status]}
                                            </Button>
                                        ))}
                                        {incident.status === "resolved" && (
                                            <span className="text-sm text-muted-foreground">
                                                This incident is resolved.
                                            </span>
                                        )}
                                    </div>
                                )}
                                {updateError && (
                                    <p
                                        role="alert"
                                        className="mt-3 inline-flex items-center gap-2 text-sm text-destructive"
                                    >
                                        <AlertCircle className="h-4 w-4" />
                                        {updateError}
                                    </p>
                                )}
                            </section>

                            <section aria-label="Source logs">
                                <h4 className="mb-2 text-sm font-semibold">Source logs</h4>
                                {detail.source_logs.length === 0 ? (
                                    <p className="text-sm text-muted-foreground">
                                        No source logs are available.
                                    </p>
                                ) : (
                                    <ul className="space-y-3">
                                        {detail.source_logs.map((log) => (
                                            <li
                                                key={log.id}
                                                className="space-y-1 rounded-md border bg-card p-3 text-sm"
                                            >
                                                <div className="flex flex-wrap items-center gap-2">
                                                    <span className="font-semibold">{log.level}</span>
                                                    <time dateTime={log.timestamp} className="text-muted-foreground">
                                                        {formatTime(log.timestamp)}
                                                    </time>
                                                    <span className="text-muted-foreground">{log.service}</span>
                                                    {log.detection_method && (
                                                        <span className="rounded bg-muted px-1.5 py-0.5 text-xs">
                                                            {log.detection_method}
                                                        </span>
                                                    )}
                                                </div>
                                                <p className="break-words font-mono">{log.message}</p>
                                                {log.llm_reasoning && (
                                                    <p className="rounded bg-muted/60 p-2 text-muted-foreground">
                                                        <span className="font-semibold text-foreground">
                                                            LLM analysis:{" "}
                                                        </span>
                                                        {log.llm_reasoning}
                                                    </p>
                                                )}
                                                <Link
                                                    href={sourceLogHref(log)}
                                                    className="inline-flex items-center gap-1 text-xs text-primary"
                                                >
                                                    View in log explorer
                                                    <ExternalLink className="h-3 w-3" />
                                                </Link>
                                            </li>
                                        ))}
                                    </ul>
                                )}
                            </section>
                        </div>
                    </div>
                </>
            )}
        </div>
    );
}
