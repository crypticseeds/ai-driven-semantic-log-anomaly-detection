import React from "react";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { Sidebar } from "./sidebar";

Object.assign(globalThis, { React });

vi.mock("next/navigation", () => ({ usePathname: () => "/logs" }));

// The first render loads the navigation's modules, which is slow under a parallel test run
vi.setConfig({ testTimeout: 15000 });

describe("Sidebar", () => {
    beforeEach(() => {
        vi.spyOn(api, "getIncidentSummary").mockResolvedValue({
            open: 3,
            by_status: { detected: 3 },
            by_severity: { HIGH: 3 },
        });
    });

    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
    });

    it("links to the incident list in the main navigation", () => {
        render(<Sidebar />);

        const link = screen.getByRole("link", { name: /Incidents/ });
        expect(link).toHaveAttribute("href", "/incidents");
    });

    it("shows the open-incident count next to the item", async () => {
        render(<Sidebar />);

        const link = screen.getByRole("link", { name: /Incidents/ });
        expect(await within(link).findByTestId("incident-count-badge")).toHaveTextContent("3");
    });

    it("shows no count when nothing is open", async () => {
        vi.mocked(api.getIncidentSummary).mockResolvedValue({
            open: 0,
            by_status: {},
            by_severity: {},
        });
        render(<Sidebar />);

        // Let the summary request settle before looking for a badge
        await act(async () => {
            await Promise.all(
                vi.mocked(api.getIncidentSummary).mock.results.map((result) => result.value),
            );
        });

        expect(screen.queryByTestId("incident-count-badge")).not.toBeInTheDocument();
        expect(screen.getByRole("link", { name: "Incidents" })).toHaveAttribute(
            "href",
            "/incidents",
        );
    });
});
