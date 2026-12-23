import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, LogEntry, LogSearchResponse } from "@/lib/api";
import { FakeWebSocket } from "./fake-websocket";
import { LogFeed } from "./log-feed";

Object.assign(globalThis, { React });

const restLog = (id: string, message: string): LogEntry => ({
    id,
    timestamp: "2026-12-22T10:11:12.345Z",
    service: "api",
    level: "ERROR",
    message,
    metadata: {},
});

const liveEvent = (sequence: number, id: string, message: string, level = "ERROR") => ({
    type: "log",
    sequence,
    log: {
        id,
        timestamp: "2026-12-22T10:11:13.000Z",
        level,
        service: "api",
        message,
        metadata: {},
        pii_redacted: false,
        created_at: "2026-12-22T10:11:13.000001",
        is_anomaly: false,
        anomaly_score: null,
    },
});

function rowsInOrder(...messages: string[]) {
    const elements = messages.map((message) => screen.getByText(message));
    for (let index = 1; index < elements.length; index += 1) {
        const earlier = elements[index - 1];
        const later = elements[index];
        expect(earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
}

const REST_LOGS = [restLog("rest-1", "newer"), restLog("rest-2", "older")];

const liveLog = (id: string, message: string, level = "ERROR"): LogEntry => ({
    id,
    timestamp: "2026-12-22T10:11:13.000Z",
    service: "api",
    level: level as LogEntry["level"],
    message,
    metadata: {},
});

// The backend commits a row before publishing it, so every later REST snapshot includes it.
function snapshotIncludes(initial: LogEntry[], ...live: LogEntry[]) {
    let calls = 0;
    vi.mocked(api.searchLogs).mockImplementation(async () => {
        calls += 1;
        const logs = calls === 1 ? initial : [...live, ...initial];
        return { logs, total: logs.length, limit: 100, offset: 0 };
    });
}

async function renderFeed(filters = {}) {
    render(<LogFeed filters={filters} />);
    // The live status indicator is only rendered once the snapshot has loaded.
    await screen.findByRole("status");
    const socket = FakeWebSocket.instances[0];
    act(() => socket.open());
    return socket;
}

describe("LogFeed live updates", () => {
    beforeEach(() => {
        FakeWebSocket.reset();
        vi.stubGlobal("WebSocket", FakeWebSocket);
        vi.spyOn(api, "searchLogs").mockResolvedValue({
            logs: REST_LOGS,
            total: 2,
            limit: 100,
            offset: 0,
        });
    });

    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it("renders newly ingested logs above the loaded snapshot", async () => {
        const socket = await renderFeed();

        // The feed has no snapshot of its own yet, so it reloads through REST.
        act(() => socket.receive({ type: "reset", sequence: 1 }));
        await waitFor(() => expect(api.searchLogs).toHaveBeenCalledTimes(2));
        act(() => socket.receive(liveEvent(2, "live-1", "streamed")));

        await screen.findByText("streamed");
        rowsInOrder("streamed", "newer", "older");
        expect(screen.getByRole("status")).toHaveTextContent("Live");
    });

    it("does not render a log twice when it arrives over both paths", async () => {
        snapshotIncludes(REST_LOGS, liveLog("live-1", "streamed"));
        const socket = await renderFeed();
        act(() => socket.receive({ type: "reset", sequence: 1 }));

        act(() => socket.receive(liveEvent(2, "live-1", "streamed")));
        act(() => socket.receive(liveEvent(2, "live-1", "streamed")));
        act(() => socket.receive(liveEvent(3, "live-1", "streamed")));

        await screen.findByText("streamed");
        expect(screen.getAllByText("streamed")).toHaveLength(1);
    });

    it("keeps a live log that arrived while its reset reload was in flight", async () => {
        const snapshot = { logs: REST_LOGS, total: 2, limit: 100, offset: 0 };
        let finishReload: (value: LogSearchResponse) => void = () => {};
        vi.mocked(api.searchLogs)
            .mockResolvedValueOnce(snapshot)
            .mockReturnValueOnce(new Promise<LogSearchResponse>((resolve) => (finishReload = resolve)));
        const socket = await renderFeed();
        act(() => socket.receive({ type: "reset", sequence: 1 }));
        await waitFor(() => expect(api.searchLogs).toHaveBeenCalledTimes(2));

        // The server takes the reload's snapshot before this row is stored.
        act(() => socket.receive(liveEvent(2, "live-1", "streamed")));
        expect(await screen.findByText("streamed")).toBeInTheDocument();

        await act(async () => {
            finishReload(snapshot);
        });

        await screen.findByText("older");
        rowsInOrder("streamed", "newer", "older");
        expect(screen.getAllByText("streamed")).toHaveLength(1);
    });

    it("only renders live logs that match the active filters", async () => {
        const socket = await renderFeed({ level: "ERROR" });
        act(() => socket.receive({ type: "reset", sequence: 1 }));

        act(() => socket.receive(liveEvent(2, "live-info", "routine", "INFO")));
        act(() => socket.receive(liveEvent(3, "live-error", "exploded")));

        await screen.findByText("exploded");
        expect(screen.queryByText("routine")).toBeNull();
    });

    it("leaves anomaly and cluster filtered views to the REST snapshot", async () => {
        const socket = await renderFeed({ is_anomaly: true });
        act(() => socket.receive({ type: "reset", sequence: 1 }));

        act(() => socket.receive(liveEvent(2, "live-1", "streamed")));
        await act(async () => {});

        expect(screen.queryByText("streamed")).toBeNull();
    });

    it("leaves confidence filtered views to the REST snapshot", async () => {
        const socket = await renderFeed({ min_confidence: 0.5 });
        act(() => socket.receive({ type: "reset", sequence: 1 }));

        act(() => socket.receive(liveEvent(2, "live-1", "streamed")));
        await act(async () => {});

        expect(screen.queryByText("streamed")).toBeNull();
    });

    it("fills an empty view as soon as the first log is ingested", async () => {
        snapshotIncludes([], liveLog("live-1", "first ever"));
        const socket = await renderFeed();
        expect(await screen.findByText("No logs found")).toBeInTheDocument();
        act(() => socket.receive({ type: "reset", sequence: 1 }));

        act(() => socket.receive(liveEvent(2, "live-1", "first ever")));

        await screen.findByText("first ever");
        expect(screen.queryByText("No logs found")).toBeNull();
    });

    it("reconnects after a disconnect and lets the user resume a paused feed", async () => {
        const socket = await renderFeed();

        vi.useFakeTimers();
        try {
            act(() => socket.close());
            expect(screen.getByRole("status")).toHaveTextContent("Reconnecting");

            await act(async () => {
                await vi.advanceTimersByTimeAsync(1000);
            });
            expect(FakeWebSocket.instances).toHaveLength(2);

            for (let attempt = 0; attempt < 5; attempt += 1) {
                act(() => FakeWebSocket.instances.at(-1)!.close());
                await act(async () => {
                    await vi.advanceTimersByTimeAsync(60_000);
                });
            }
            expect(FakeWebSocket.instances).toHaveLength(6);
            fireEvent.click(screen.getByRole("button", { name: "Resume live updates" }));
            expect(FakeWebSocket.instances).toHaveLength(7);
        } finally {
            vi.useRealTimers();
        }
    });
});
