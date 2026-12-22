import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { API_BASE_URL } from "@/lib/api";
import { FakeWebSocket } from "./fake-websocket";
import { useLiveLogFeed } from "./use-live-log-feed";

const logEvent = (sequence: number, message: string) => ({
    type: "log",
    sequence,
    log: {
        id: `00000000-0000-4000-8000-00000000000${sequence}`,
        timestamp: "2026-12-22T10:00:00",
        level: "ERROR",
        service: "api",
        message,
        metadata: {},
        pii_redacted: false,
        created_at: "2026-12-22T10:00:00.000001",
        is_anomaly: false,
        anomaly_score: null,
    },
});

async function renderLiveFeed() {
    const onLogs = vi.fn();
    const onReset = vi.fn();
    const hook = renderHook(() => useLiveLogFeed({ onLogs, onReset }));
    // Let the effect open the first connection.
    await act(async () => {});
    return { hook, onLogs, onReset };
}

function openConnection(index = FakeWebSocket.instances.length - 1) {
    const socket = FakeWebSocket.instances[index];
    act(() => socket.open());
    return socket;
}

describe("useLiveLogFeed", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        FakeWebSocket.reset();
        vi.stubGlobal("WebSocket", FakeWebSocket);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it("connects to the backend live feed and reloads when it has no snapshot yet", async () => {
        const { hook, onReset } = await renderLiveFeed();

        expect(FakeWebSocket.instances).toHaveLength(1);
        expect(FakeWebSocket.instances[0].url).toBe(
            `${API_BASE_URL.replace(/^http/, "ws")}/api/v1/logs/live`,
        );

        const socket = openConnection();
        socket.receive({ type: "reset", sequence: 41 });
        expect(onReset).toHaveBeenCalledTimes(1);
        hook.unmount();
    });

    it("renders newly ingested logs and ignores anything it has already rendered", async () => {
        const { hook, onLogs, onReset } = await renderLiveFeed();
        const socket = openConnection();
        socket.receive({ type: "reset", sequence: 41 });

        socket.receive(logEvent(42, "first"));
        socket.receive(logEvent(42, "first"));
        socket.receive(logEvent(41, "older"));

        expect(onLogs).toHaveBeenCalledTimes(1);
        expect(onLogs).toHaveBeenCalledWith([
            {
                id: "00000000-0000-4000-8000-0000000000042",
                timestamp: "2026-12-22T10:00:00",
                level: "ERROR",
                service: "api",
                message: "first",
                metadata: {},
                pii_redacted: false,
                created_at: "2026-12-22T10:00:00.000001",
                is_anomaly: false,
            },
        ]);
        expect(onReset).toHaveBeenCalledTimes(1);
        hook.unmount();
    });

    it("reloads through REST when events were missed while disconnected", async () => {
        const { hook, onLogs, onReset } = await renderLiveFeed();
        const socket = openConnection();
        socket.receive({ type: "reset", sequence: 41 });

        socket.receive(logEvent(44, "gap"));

        expect(onLogs).not.toHaveBeenCalled();
        expect(onReset).toHaveBeenCalledTimes(2);
        hook.unmount();
    });

    it("reconnects with the last rendered sequence and growing delays", async () => {
        const { hook } = await renderLiveFeed();
        const first = openConnection();
        first.receive({ type: "reset", sequence: 41, epoch: "process-a" });
        first.receive(logEvent(42, "rendered"));

        act(() => first.close());
        expect(hook.result.current.status).toBe("retrying");
        expect(FakeWebSocket.instances).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(1000);
        expect(FakeWebSocket.instances).toHaveLength(2);
        expect(FakeWebSocket.instances[1].url).toBe(
            `${API_BASE_URL.replace(/^http/, "ws")}/api/v1/logs/live?last_sequence=42&last_epoch=process-a`,
        );

        openConnection(1);
        act(() => FakeWebSocket.instances[1].close());
        await vi.advanceTimersByTimeAsync(1999);
        expect(FakeWebSocket.instances).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(FakeWebSocket.instances).toHaveLength(3);
        expect(hook.result.current.status).toBe("retrying");
        hook.unmount();
    });

    it("tells the backend which feed numbered its sequence and reloads after a restart", async () => {
        const { hook, onLogs, onReset } = await renderLiveFeed();
        const first = openConnection();
        first.receive({ type: "reset", sequence: 41, epoch: "process-a" });
        first.receive(logEvent(42, "rendered"));

        // The backend restarts while disconnected. Its new process numbers its
        // own events from 1 again, so its sequence 43 is not the next one here.
        act(() => first.close());
        await vi.advanceTimersByTimeAsync(1000);
        const second = openConnection(1);
        second.receive({ type: "reset", sequence: 7, epoch: "process-b" });
        second.receive(logEvent(8, "after restart"));

        expect(onReset).toHaveBeenCalledTimes(2);
        expect(onLogs).toHaveBeenCalledTimes(2);
        expect(onLogs).toHaveBeenLastCalledWith([expect.objectContaining({ message: "after restart" })]);

        // Later reconnects name the new feed (the second retry waits 2s).
        act(() => second.close());
        await vi.advanceTimersByTimeAsync(2000);
        expect(FakeWebSocket.instances[2].url).toBe(
            `${API_BASE_URL.replace(/^http/, "ws")}/api/v1/logs/live?last_sequence=8&last_epoch=process-b`,
        );
        hook.unmount();
    });

    it("retries within the same bounds when the browser refuses to create the socket", async () => {
        // Some browsers throw synchronously, for example on a malformed URL.
        const construct = vi.fn(function refused() {
            throw new Error("WebSocket construction failed");
        });
        vi.stubGlobal("WebSocket", construct);
        const { hook } = await renderLiveFeed();

        expect(construct).toHaveBeenCalledTimes(1);
        expect(hook.result.current.status).toBe("retrying");

        for (let attempt = 0; attempt < 5; attempt += 1) {
            await vi.advanceTimersByTimeAsync(60_000);
        }
        await vi.advanceTimersByTimeAsync(10 * 60_000);

        expect(construct).toHaveBeenCalledTimes(6);
        expect(hook.result.current.status).toBe("paused");

        act(() => hook.result.current.resume());
        expect(construct).toHaveBeenCalledTimes(7);
        expect(hook.result.current.status).toBe("retrying");
        hook.unmount();
    });

    it("goes live when the socket can be created on a later attempt", async () => {
        class RefusingFirstWebSocket extends FakeWebSocket {
            static refused = false;

            constructor(url: string) {
                if (!RefusingFirstWebSocket.refused) {
                    RefusingFirstWebSocket.refused = true;
                    throw new Error("WebSocket construction failed");
                }
                super(url);
            }
        }
        vi.stubGlobal("WebSocket", RefusingFirstWebSocket);
        const { hook } = await renderLiveFeed();

        expect(hook.result.current.status).toBe("retrying");
        expect(FakeWebSocket.instances).toHaveLength(0);

        await vi.advanceTimersByTimeAsync(1000);
        expect(FakeWebSocket.instances).toHaveLength(1);
        openConnection();
        expect(hook.result.current.status).toBe("live");
        hook.unmount();
    });

    it("stops reconnecting after bounded retries until the user resumes", async () => {
        const { hook } = await renderLiveFeed();

        // The connection keeps dropping, so no retry budget is earned back.
        for (let attempt = 0; attempt < 6; attempt += 1) {
            act(() => openConnection().close());
            await vi.advanceTimersByTimeAsync(60_000);
        }
        await vi.advanceTimersByTimeAsync(10 * 60_000);

        expect(FakeWebSocket.instances).toHaveLength(6);
        expect(hook.result.current.status).toBe("paused");

        act(() => hook.result.current.resume());
        expect(FakeWebSocket.instances).toHaveLength(7);
        expect(hook.result.current.status).toBe("connecting");
        hook.unmount();
    });

    it("earns retry budget back from a connection that stayed up", async () => {
        const { hook } = await renderLiveFeed();

        for (let drop = 0; drop < 8; drop += 1) {
            openConnection();
            await vi.advanceTimersByTimeAsync(60_000);
            act(() => FakeWebSocket.instances.at(-1)!.close());
            await vi.advanceTimersByTimeAsync(1000);
        }

        expect(hook.result.current.status).not.toBe("paused");
        expect(FakeWebSocket.instances).toHaveLength(9);
        hook.unmount();
    });

    it("closes the connection on unmount without reconnecting", async () => {
        const { hook } = await renderLiveFeed();
        const socket = openConnection();

        hook.unmount();
        await vi.advanceTimersByTimeAsync(10 * 60_000);

        expect(socket.onclose).toBeNull();
        expect(FakeWebSocket.instances).toHaveLength(1);
    });
});
