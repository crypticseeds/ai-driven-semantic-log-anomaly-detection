"use client";

import { IncidentSummaryWidget } from "@/components/incidents/incident-summary-widget";

export default function Home() {
    return (
        <div className="space-y-6">
            <div>
                <h2 className="text-2xl font-bold">Dashboard</h2>
                <p className="text-muted-foreground mt-1">Operational status at a glance</p>
            </div>
            <IncidentSummaryWidget />
        </div>
    );
}
