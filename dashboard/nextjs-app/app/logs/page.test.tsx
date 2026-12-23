import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, LogEntry, LogSearchParams } from "@/lib/api";
import { FakeWebSocket } from "@/components/log-explorer/fake-websocket";
import LogsPage from "./page";

Object.assign(globalThis, { React });

vi.mock("@/components/log-explorer/volume-chart", () => ({
    VolumeChart: () => <div />,
}));

vi.mock("@/components/ui/connection-status", () => ({
    ConnectionStatus: () => <div />,
}));

const facetLog: LogEntry = {
    id: "6f9b2a3c-1234-5678-9abc-def012345678",
    timestamp: "2026-12-12T10:11:12.345Z",
    service: "api",
    level: "ERROR",
    message: "Request failed",
    cluster_id: 7,
    is_anomaly: true,
    metadata: {},
};

function expectLogFetch(filters: LogSearchParams) {
    return waitFor(() => {
        expect(api.searchLogs).toHaveBeenCalledWith({
            ...filters,
            limit: 100,
            offset: 0,
        });
    });
}

describe("LogsPage filter persistence", () => {
    beforeEach(() => {
        window.history.replaceState(null, "", "/logs");
        window.sessionStorage.clear();
        vi.spyOn(api, "searchLogs").mockResolvedValue({
            logs: [facetLog],
            total: 1,
            limit: 100,
            offset: 0,
        });
        // The log view opens a live feed; keep it scripted instead of touching the network.
        FakeWebSocket.reset();
        vi.stubGlobal("WebSocket", FakeWebSocket);
    });

    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it("restores every supported filter from a shareable URL ahead of saved filters", async () => {
        window.sessionStorage.setItem("logs.filters", "service=saved-service&level=DEBUG");
        window.history.replaceState(
            null,
            "",
            "/logs?service=worker&level=WARN&cluster_id=-1&is_anomaly=false",
        );

        render(<LogsPage />);

        await expectLogFetch({ service: "worker", level: "WARN", cluster_id: -1, is_anomaly: false });
        expect(api.searchLogs).not.toHaveBeenCalledWith({ limit: 100, offset: 0 });
    });

    it("restores remembered session filters when the URL has no filter parameters", async () => {
        window.sessionStorage.setItem("logs.filters", "service=api&level=ERROR&cluster_id=7&is_anomaly=true");

        render(<LogsPage />);

        await expectLogFetch({ service: "api", level: "ERROR", cluster_id: 7, is_anomaly: true });
        await waitFor(() => {
            expect(new URLSearchParams(window.location.search).get("service")).toBe("api");
        });
    });

    it("updates shareable URL parameters and session storage when filters change", async () => {
        window.history.replaceState(null, "", "/logs?campaign=trial#results");
        render(<LogsPage />);

        fireEvent.click(await screen.findByRole("button", { name: /^api/ }));

        await waitFor(() => {
            expect(new URLSearchParams(window.location.search).get("service")).toBe("api");
        });
        expect(new URLSearchParams(window.location.search).get("campaign")).toBe("trial");
        expect(window.location.hash).toBe("#results");
        expect(new URLSearchParams(window.sessionStorage.getItem("logs.filters") || "").get("service")).toBe("api");

        fireEvent.click(screen.getByRole("button", { name: "Clear" }));

        await waitFor(() => {
            expect(new URLSearchParams(window.location.search).has("service")).toBe(false);
        });
        expect(new URLSearchParams(window.location.search).get("campaign")).toBe("trial");
        expect(window.sessionStorage.getItem("logs.filters")).toBe("");
    }, 15000);

    it("ignores malformed URL values without falling back to saved filters", async () => {
        window.sessionStorage.setItem("logs.filters", "level=ERROR");
        window.history.replaceState(null, "", "/logs?cluster_id=not-a-number&is_anomaly=maybe");

        render(<LogsPage />);

        await expectLogFetch({});
        expect(window.sessionStorage.getItem("logs.filters")).toBe("");
    }, 15000);

    it("ignores confidence bounds outside the valid range without falling back to saved filters", async () => {
        window.sessionStorage.setItem("logs.filters", "level=ERROR");
        window.history.replaceState(
            null,
            "",
            "/logs?min_confidence=1.5&max_confidence=abc&max_confidence=0.9",
        );

        render(<LogsPage />);

        await expectLogFetch({});
        expect(window.sessionStorage.getItem("logs.filters")).toBe("");
    }, 15000);

    it("ignores an inverted confidence range in the URL", async () => {
        window.history.replaceState(null, "", "/logs?min_confidence=0.8&max_confidence=0.2");

        render(<LogsPage />);

        await expectLogFetch({});
    }, 15000);

    it("restores a confidence range from the URL and keeps it in the shareable URL", async () => {
        window.history.replaceState(null, "", "/logs?min_confidence=0.5&max_confidence=0.8");

        render(<LogsPage />);

        await expectLogFetch({ min_confidence: 0.5, max_confidence: 0.8 });
        const shared = new URLSearchParams(window.location.search);
        expect(shared.get("min_confidence")).toBe("0.5");
        expect(shared.get("max_confidence")).toBe("0.8");
        expect(window.sessionStorage.getItem("logs.filters")).toBe("min_confidence=0.5&max_confidence=0.8");
    }, 15000);

    it("renders logs streamed over the live feed in the log view", async () => {
        const streamedLog: LogEntry = {
            id: "0d4c3b2a-1234-5678-9abc-def012345678",
            timestamp: "2026-12-12T10:12:13.000Z",
            service: "worker",
            level: "ERROR",
            message: "Streamed failure",
            metadata: {},
        };
        // The backend commits a streamed row before publishing it, so the reload
        // the feed triggers on connect already returns it.
        let snapshots = 0;
        vi.mocked(api.searchLogs).mockImplementation(async () => {
            snapshots += 1;
            const logs = snapshots === 1 ? [facetLog] : [streamedLog, facetLog];
            return { logs, total: logs.length, limit: 100, offset: 0 };
        });

        render(<LogsPage />);

        await expectLogFetch({});
        const socket = FakeWebSocket.instances[0];
        act(() => socket.open());
        act(() => socket.receive({ type: "reset", sequence: 1 }));
        act(() => {
            socket.receive({
                type: "log",
                sequence: 2,
                log: {
                    ...streamedLog,
                    pii_redacted: false,
                    created_at: "2026-12-12T10:12:13.000001",
                    is_anomaly: false,
                    anomaly_score: null,
                },
            });
        });

        expect(await screen.findByText("Streamed failure")).toBeInTheDocument();
        expect(screen.getByRole("status")).toHaveTextContent("Live");
    });
});
