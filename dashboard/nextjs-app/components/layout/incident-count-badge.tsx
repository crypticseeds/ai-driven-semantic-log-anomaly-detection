"use client";

import { useIncidentSummary } from "@/components/incidents/use-incident-summary";

/** Open-incident count shown next to the "Incidents" navigation item */
export function IncidentCountBadge() {
    const { summary } = useIncidentSummary();

    if (!summary?.open) return null;

    return (
        <span
            data-testid="incident-count-badge"
            className="ml-auto hidden rounded-full bg-destructive px-2 py-0.5 text-xs font-semibold tabular-nums text-destructive-foreground md:block"
        >
            {summary.open}
        </span>
    );
}
