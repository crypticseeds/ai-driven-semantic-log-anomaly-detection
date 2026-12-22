import React from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import Home from "./page";

Object.assign(globalThis, { React });

// The first render loads the page's modules, which is slow under a parallel test run
vi.setConfig({ testTimeout: 15000 });

describe("HomePage incident summary", () => {
    beforeEach(() => {
        vi.spyOn(api, "getIncidentSummary").mockResolvedValue({
            open: 3,
            by_status: { detected: 2, acknowledged: 1 },
            by_severity: { CRITICAL: 2, HIGH: 1 },
        });
    });

    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
    });

    it("summarises open incidents by severity and status and links to the incident list", async () => {
        render(<Home />);

        const summary = await screen.findByRole("heading", { name: "Incidents" });
        const widget = summary.closest("[data-testid='incident-summary']") as HTMLElement;
        expect(await within(widget).findByText("3")).toBeInTheDocument();
        expect(within(widget).getByText("2 detected · 1 acknowledged")).toBeInTheDocument();
        expect(within(widget).getByText("CRITICAL")).toBeInTheDocument();
        expect(within(widget).queryByText("MEDIUM")).not.toBeInTheDocument();
        expect(within(widget).getAllByText("2")).toHaveLength(1);
        expect(within(widget).getByText("1")).toBeInTheDocument();
        expect(within(widget).getByRole("link", { name: "View all incidents" })).toHaveAttribute(
            "href",
            "/incidents",
        );
    });

    it("reports unavailable counts instead of showing none", async () => {
        vi.mocked(api.getIncidentSummary).mockRejectedValueOnce(new Error("Network error"));
        vi.spyOn(console, "error").mockImplementation(() => {});
        render(<Home />);

        expect(await screen.findByText("Incident counts are unavailable")).toBeInTheDocument();
        expect(screen.queryByText("0")).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Retry" }));

        expect(await screen.findByText("3")).toBeInTheDocument();
    });
});
