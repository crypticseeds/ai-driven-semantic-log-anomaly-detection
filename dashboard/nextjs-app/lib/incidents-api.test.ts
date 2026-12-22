/**
 * Tests for the incident endpoints of the API client.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "./api";

function jsonResponse(body: unknown, ok = true) {
    return {
        ok,
        status: ok ? 200 : 409,
        statusText: ok ? "OK" : "Conflict",
        headers: new Headers({ "content-type": "application/json" }),
        json: async () => body,
    } as unknown as Response;
}

function requested(fetchMock: ReturnType<typeof vi.spyOn>) {
    const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit | undefined];
    const parsed = new URL(url);
    return { path: parsed.pathname, query: parsed.search, options };
}

describe("Incident API client", () => {
    afterEach(() => vi.restoreAllMocks());

    it("lists incidents with only the given filters in the query string", async () => {
        const fetchMock = vi
            .spyOn(global, "fetch")
            .mockResolvedValue(jsonResponse({ incidents: [], total: 0, limit: 1000, offset: 0 }));

        await api.getIncidents({ status: "detected", start_time: "2026-12-21T12:00:00.000", limit: 1000 });

        expect(requested(fetchMock)).toMatchObject({
            path: "/api/v1/incidents",
            query: "?status=detected&start_time=2026-12-21T12%3A00%3A00.000&limit=1000",
        });
    });

    it("moves an incident's status with a PATCH carrying the new status", async () => {
        const fetchMock = vi
            .spyOn(global, "fetch")
            .mockResolvedValue(jsonResponse({ incident_id: "inc-1", status: "acknowledged" }));

        const updated = await api.updateIncidentStatus("inc-1", "acknowledged");

        expect(requested(fetchMock)).toMatchObject({
            path: "/api/v1/incidents/inc-1",
            options: { method: "PATCH", body: JSON.stringify({ status: "acknowledged" }) },
        });
        expect(updated.status).toBe("acknowledged");
    });

    it("fetches a single incident's detail and the open-incident summary", async () => {
        const fetchMock = vi.spyOn(global, "fetch").mockResolvedValue(jsonResponse({}));

        await api.getIncident("inc-1");
        await api.getIncidentSummary();

        expect(fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
            "/api/v1/incidents/inc-1",
            "/api/v1/incidents/summary",
        ]);
    });
});
