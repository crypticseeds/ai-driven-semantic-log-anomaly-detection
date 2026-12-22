import React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, APIError, Incident, IncidentListResponse } from "@/lib/api";
import IncidentsPage from "./page";

Object.assign(globalThis, { React });

// The first render loads the page's modules, which is slow under a parallel test run
vi.setConfig({ testTimeout: 15000 });

const detectedAt = "2026-12-22T10:42:11";

function incident(overrides: Partial<Incident> = {}): Incident {
    return {
        incident_id: "inc-2026-12-22-00000001",
        service: "payments-api",
        severity: "CRITICAL",
        confidence: 0.9,
        anomaly_sources: ["isolation_forest", "llm_validation"],
        detected_at: detectedAt,
        last_detected_at: detectedAt,
        status: "detected",
        impact: "1 anomalous log(s) detected in payments-api (highest level: ERROR)",
        recommended_actions: ["Review the source logs linked to the incident"],
        log_level: "ERROR",
        source_log_ids: ["6f9b2a3c-1234-5678-9abc-def012345678"],
        source_logs: [],
        status_history: [],
        created_at: detectedAt,
        updated_at: detectedAt,
        ...overrides,
    };
}

const sourceLog = {
    id: "6f9b2a3c-1234-5678-9abc-def012345678",
    timestamp: "2026-12-22T10:42:11.345",
    level: "ERROR",
    service: "payments-api",
    message: "Upstream timeout after 3000ms",
    anomaly_score: 0.9,
    detection_method: "IsolationForest",
    llm_reasoning: "Timeouts repeat far beyond the usual error rate",
};

function listed(...incidents: Incident[]): IncidentListResponse {
    return { incidents, total: incidents.length, limit: 1000, offset: 0, has_more: false };
}

function listedIds() {
    return screen.getAllByRole("button", { name: /^inc-/ }).map((button) => button.textContent);
}

function changeSelect(label: string, value: string) {
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

describe("IncidentsPage", () => {
    beforeEach(() => {
        vi.spyOn(api, "getIncidents").mockResolvedValue(listed(incident()));
        vi.spyOn(api, "getIncident").mockResolvedValue(
            incident({
                source_logs: [sourceLog],
                status_history: [{ status: "validated", changed_at: "2026-12-22T10:45:00" }],
            }),
        );
        vi.spyOn(api, "updateIncidentStatus").mockResolvedValue(incident({ status: "acknowledged" }));
    });

    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
    });

    it("lists every incident with its severity, status, confidence and detection methods", async () => {
        render(<IncidentsPage />);

        expect(await screen.findByRole("button", { name: "inc-2026-12-22-00000001" })).toBeInTheDocument();
        const row = screen.getByText("payments-api").closest("tr") as HTMLElement;
        expect(within(row).getByText("CRITICAL")).toBeInTheDocument();
        expect(within(row).getByText("detected")).toBeInTheDocument();
        expect(within(row).getByText("90%")).toBeInTheDocument();
        expect(within(row).getByText("isolation forest")).toBeInTheDocument();
        expect(within(row).getByText("llm validation")).toBeInTheDocument();
        expect(screen.getByText(`Showing 1 of 1 incident`)).toBeInTheDocument();
        expect(api.getIncidents).toHaveBeenCalledWith(
            expect.objectContaining({ status: undefined, severity: undefined, start_time: undefined, limit: 1000 }),
        );
    });

    it("filters by status, severity and time range", async () => {
        render(<IncidentsPage />);
        await screen.findByRole("button", { name: /^inc-/ });

        changeSelect("Status", "acknowledged");

        await waitFor(() => {
            expect(api.getIncidents).toHaveBeenLastCalledWith(
                expect.objectContaining({ status: "acknowledged", severity: undefined }),
            );
        });

        changeSelect("Severity", "HIGH");
        await waitFor(() => {
            expect(api.getIncidents).toHaveBeenLastCalledWith(expect.objectContaining({ severity: "HIGH" }));
        });

        changeSelect("Detected", "24h");
        await waitFor(() => {
            expect(api.getIncidents).toHaveBeenLastCalledWith(
                expect.objectContaining({ start_time: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) }),
            );
        });
    });

    it("sorts by time, severity and confidence", async () => {
        vi.mocked(api.getIncidents).mockResolvedValue(
            listed(
                incident({ incident_id: "inc-older-critical", detected_at: "2026-12-20T10:00:00", confidence: 0.95 }),
                incident({
                    incident_id: "inc-newer-low",
                    severity: "LOW",
                    detected_at: "2026-12-22T09:00:00",
                    confidence: 0.3,
                }),
            ),
        );
        render(<IncidentsPage />);
        await screen.findByRole("button", { name: "inc-newer-low" });

        // Newest first by default
        expect(listedIds()).toEqual(["inc-newer-low", "inc-older-critical"]);

        changeSelect("Sort by", "severity");
        expect(listedIds()).toEqual(["inc-older-critical", "inc-newer-low"]);

        changeSelect("Sort by", "confidence");
        expect(listedIds()).toEqual(["inc-older-critical", "inc-newer-low"]);

        changeSelect("Sort by", "detected_at");
        expect(listedIds()).toEqual(["inc-newer-low", "inc-older-critical"]);
    });

    it("expands an incident into its source logs, LLM analysis, actions and status history", async () => {
        render(<IncidentsPage />);

        fireEvent.click(await screen.findByRole("button", { name: "inc-2026-12-22-00000001" }));

        expect(await screen.findByText("Upstream timeout after 3000ms")).toBeInTheDocument();
        expect(api.getIncident).toHaveBeenCalledWith("inc-2026-12-22-00000001");
        expect(screen.getByText(/Timeouts repeat far beyond the usual error rate/)).toBeInTheDocument();
        expect(screen.getByText("Review the source logs linked to the incident")).toBeInTheDocument();

        // Source logs link into the log explorer, narrowed to the log's service and level
        const link = screen.getByRole("link", { name: /View in log explorer/ });
        expect(link).toHaveAttribute(
            "href",
            "/logs?service=payments-api&level=ERROR&is_anomaly=true",
        );

        const history = screen.getByRole("region", { name: "Status history" });
        expect(within(history).getByText("detected")).toBeInTheDocument();
        expect(within(history).getByText("validated")).toBeInTheDocument();
    });

    it("changes the status only after the operator confirms it", async () => {
        render(<IncidentsPage />);
        fireEvent.click(await screen.findByRole("button", { name: "inc-2026-12-22-00000001" }));
        await screen.findByText("Upstream timeout after 3000ms");

        fireEvent.click(screen.getByRole("button", { name: "Acknowledge" }));
        expect(screen.getByText(/Change status to/)).toHaveTextContent("acknowledged");
        expect(api.updateIncidentStatus).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole("button", { name: "Confirm" }));

        await waitFor(() => {
            expect(api.updateIncidentStatus).toHaveBeenCalledWith(
                "inc-2026-12-22-00000001",
                "acknowledged",
            );
        });
        // The list is reloaded to show the incident as the backend now holds it
        await waitFor(() => {
            expect(api.getIncidents).toHaveBeenCalledTimes(2);
        });
    });

    it("leaves the status untouched when the operator cancels", async () => {
        render(<IncidentsPage />);
        fireEvent.click(await screen.findByRole("button", { name: "inc-2026-12-22-00000001" }));
        await screen.findByText("Upstream timeout after 3000ms");

        fireEvent.click(screen.getByRole("button", { name: "Acknowledge" }));
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

        expect(screen.queryByText(/Change status to/)).not.toBeInTheDocument();
        expect(api.updateIncidentStatus).not.toHaveBeenCalled();
    });

    it("reports a status change the backend refused", async () => {
        vi.mocked(api.updateIncidentStatus).mockRejectedValue(new APIError(409, "Conflict"));
        render(<IncidentsPage />);
        fireEvent.click(await screen.findByRole("button", { name: "inc-2026-12-22-00000001" }));
        await screen.findByText("Upstream timeout after 3000ms");

        fireEvent.click(screen.getByRole("button", { name: "Acknowledge" }));
        fireEvent.click(screen.getByRole("button", { name: "Confirm" }));

        expect(await screen.findByRole("alert")).toHaveTextContent(
            "This incident has already moved past that status.",
        );
    });

    it("offers no status actions for a resolved incident", async () => {
        vi.mocked(api.getIncidents).mockResolvedValue(listed(incident({ status: "resolved" })));
        render(<IncidentsPage />);

        fireEvent.click(await screen.findByRole("button", { name: "inc-2026-12-22-00000001" }));

        expect(await screen.findByText("This incident is resolved.")).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Acknowledge" })).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Resolve" })).not.toBeInTheDocument();
    });

    it("shows a retry when incidents cannot be loaded", async () => {
        vi.mocked(api.getIncidents).mockRejectedValueOnce(new Error("Network error"));
        render(<IncidentsPage />);

        expect(await screen.findByText(/Failed to load incidents/)).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: /Retry/ }));

        expect(await screen.findByRole("button", { name: /^inc-/ })).toBeInTheDocument();
    });
});
