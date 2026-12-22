"use client";

import { useCallback, useEffect, useState } from "react";
import { IncidentSummary } from "@/lib/api";
import { api } from "@/lib/api";

/**
 * Window event telling every incident count on screen to refresh,
 * such as the navigation badge after an incident's status changes.
 */
export const INCIDENTS_CHANGED_EVENT = "incidents-changed";

export function notifyIncidentsChanged() {
    window.dispatchEvent(new Event(INCIDENTS_CHANGED_EVENT));
}

export function useIncidentSummary() {
    const [summary, setSummary] = useState<IncidentSummary | null>(null);
    const [failed, setFailed] = useState(false);

    const reload = useCallback(async () => {
        try {
            setSummary(await api.getIncidentSummary());
            setFailed(false);
        } catch (error) {
            // A count that could not be fetched is shown as unavailable, not as zero
            setFailed(true);
            console.error("Error fetching incident summary:", error);
        }
    }, []);

    useEffect(() => {
        reload();
        window.addEventListener(INCIDENTS_CHANGED_EVENT, reload);
        return () => window.removeEventListener(INCIDENTS_CHANGED_EVENT, reload);
    }, [reload]);

    return { summary, failed, reload };
}
