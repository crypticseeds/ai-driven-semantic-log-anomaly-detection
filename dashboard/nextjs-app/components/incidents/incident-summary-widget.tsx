"use client";

import Link from "next/link";
import { AlertCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { INCIDENT_SEVERITIES, INCIDENT_STATUSES } from "@/lib/incidents";
import { SeverityBadge } from "./incident-badges";
import { useIncidentSummary } from "./use-incident-summary";

export function IncidentSummaryWidget() {
    const { summary, failed, reload } = useIncidentSummary();

    return (
        <Card className="max-w-xl" data-testid="incident-summary">
            <CardHeader>
                <CardTitle className="text-xl">Incidents</CardTitle>
                <CardDescription>Open incidents across all services</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
                {failed && !summary ? (
                    <div className="flex flex-col gap-2 text-sm text-destructive">
                        <span className="inline-flex items-center gap-2">
                            <AlertCircle className="h-4 w-4" />
                            Incident counts are unavailable
                        </span>
                        <Button variant="outline" size="sm" onClick={reload}>
                            Retry
                        </Button>
                    </div>
                ) : !summary ? (
                    <Skeleton className="h-8 w-24" data-testid="incident-summary-loading" />
                ) : (
                    <>
                        <p className="text-3xl font-bold tabular-nums">{summary.open}</p>

                        <div className="space-y-1.5">
                            {INCIDENT_SEVERITIES.map((severity) =>
                                summary.by_severity[severity] ? (
                                    <div key={severity} className="flex items-center gap-2 text-sm">
                                        <SeverityBadge severity={severity} />
                                        <span className="tabular-nums">{summary.by_severity[severity]}</span>
                                    </div>
                                ) : null,
                            )}
                        </div>

                        <p className="text-sm text-muted-foreground">
                            {INCIDENT_STATUSES
                                .filter((status) => status !== "resolved" && summary.by_status[status])
                                .map(
                                    (status) =>
                                        `${summary.by_status[status]} ${status}`,
                                )
                                .join(" · ")}
                        </p>

                        <Button asChild variant="outline" size="sm">
                            <Link href="/incidents">View all incidents</Link>
                        </Button>
                    </>
                )}
            </CardContent>
        </Card>
    );
}
