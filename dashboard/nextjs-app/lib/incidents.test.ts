import { describe, expect, it, vi } from "vitest";
import { Incident } from "@/lib/api";
import { nextStatuses, parseUtc, sortIncidents, timeRangeStart } from "./incidents";

const base: Incident = {
    incident_id: "inc-2026-12-22-00000000",
    service: "payments-api",
    severity: "MEDIUM",
    confidence: 0.5,
    anomaly_sources: ["isolation_forest"],
    detected_at: "2026-12-22T10:00:00",
    last_detected_at: "2026-12-22T10:00:00",
    status: "detected",
    impact: "",
    recommended_actions: [],
    log_level: "ERROR",
    source_log_ids: [],
    source_logs: [],
    status_history: [],
    created_at: "2026-12-22T10:00:00",
    updated_at: "2026-12-22T10:00:00",
};

const incident = (overrides: Partial<Incident>): Incident => ({ ...base, ...overrides });

describe("incident helpers", () => {
    it("reads offset-less backend timestamps as UTC", () => {
        expect(parseUtc("2026-12-22T10:11:12.345").toISOString()).toBe("2026-12-22T10:11:12.345Z");
        expect(parseUtc("2026-12-22T10:11:12Z").toISOString()).toBe("2026-12-22T10:11:12.000Z");
    });

    it("sorts by severity, most severe first", () => {
        const order = sortIncidents(
            [
                incident({ severity: "LOW", incident_id: "low" }),
                incident({ severity: "CRITICAL", incident_id: "critical" }),
                incident({ severity: "MEDIUM", incident_id: "medium" }),
                incident({ severity: "HIGH", incident_id: "high" }),
            ],
            "severity",
        );

        expect(order.map((item) => item.incident_id)).toEqual(["critical", "high", "medium", "low"]);
    });

    it("sorts by confidence and by detected time, highest and newest first", () => {
        const items = [
            incident({ incident_id: "old-high", confidence: 0.9, detected_at: "2026-12-20T10:00:00" }),
            incident({ incident_id: "new-low", confidence: 0.2, detected_at: "2026-12-22T09:00:00" }),
        ];

        expect(sortIncidents(items, "confidence").map((item) => item.incident_id)).toEqual([
            "old-high",
            "new-low",
        ]);
        expect(sortIncidents(items, "detected_at").map((item) => item.incident_id)).toEqual([
            "new-low",
            "old-high",
        ]);
        // Sorting never reorders the list it was given
        expect(items[0].incident_id).toBe("old-high");
    });

    it("offers the operator actions ahead of the current status", () => {
        expect(nextStatuses("detected")).toEqual(["acknowledged", "investigating", "resolved"]);
        expect(nextStatuses("acknowledged")).toEqual(["investigating", "resolved"]);
        expect(nextStatuses("resolved")).toEqual([]);
    });

    it("filters time ranges with a UTC start the backend can compare", () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-12-22T12:00:00.000Z"));
        try {
            expect(timeRangeStart("24h")).toBe("2026-12-21T12:00:00.000");
            expect(timeRangeStart("1h")).toBe("2026-12-22T11:00:00.000");
            expect(timeRangeStart("7d")).toBe("2026-12-15T12:00:00.000");
        } finally {
            vi.useRealTimers();
        }
    });

    it("does not restrict the all-time range", () => {
        expect(timeRangeStart("all")).toBeUndefined();
    });
});
