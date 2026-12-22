"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { API_BASE_URL, LogEntry } from "@/lib/api";

export type LiveFeedStatus = "connecting" | "live" | "retrying" | "paused";

const MAX_RETRIES = 5;
const MAX_RETRY_DELAY_MS = 30_000;
// A connection must stay open this long to earn its retry budget back,
// so a server that accepts and immediately drops connections cannot loop forever.
const STABLE_CONNECTION_MS = 30_000;

interface UseLiveLogFeedOptions {
    /** Newly ingested entries to render, oldest first. */
    onLogs: (logs: LogEntry[]) => void;
    /** The view missed events and must reload its snapshot through REST. */
    onReset: () => void;
}

interface FeedState {
    lastSequence: number | null;
    /** Feed that numbered `lastSequence`; each backend process has its own. */
    epoch: string | null;
    retries: number;
    paused: boolean;
    stopped: boolean;
    timer: ReturnType<typeof setTimeout> | null;
    socket: WebSocket | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
}

function toLogEntry(log: Record<string, unknown>): LogEntry {
    // Same field treatment as a REST search result for the same row.
    return {
        id: String(log.id),
        timestamp: String(log.timestamp),
        level: log.level as LogEntry["level"],
        service: String(log.service ?? "unknown"),
        message: String(log.message ?? ""),
        metadata: isRecord(log.metadata) ? log.metadata : {},
        pii_redacted: log.pii_redacted === true,
        created_at: typeof log.created_at === "string" ? log.created_at : undefined,
        is_anomaly: false,
    };
}

export function useLiveLogFeed({ onLogs, onReset }: UseLiveLogFeedOptions) {
    const [status, setStatus] = useState<LiveFeedStatus>("connecting");
    // Latest callbacks, so the socket is not re-opened on every render.
    const onLogsRef = useRef(onLogs);
    const onResetRef = useRef(onReset);
    onLogsRef.current = onLogs;
    onResetRef.current = onReset;
    const state = useRef<FeedState>({
        lastSequence: null,
        epoch: null,
        retries: 0,
        paused: false,
        stopped: false,
        timer: null,
        socket: null,
    });

    const receive = useCallback((message: unknown) => {
        if (!isRecord(message) || typeof message.sequence !== "number") return;
        const current = state.current;
        if (message.type === "reset") {
            current.lastSequence = message.sequence;
            current.epoch = typeof message.epoch === "string" ? message.epoch : null;
            onResetRef.current();
            return;
        }
        if (message.type !== "log" || !isRecord(message.log)) return;
        // Anything at or below the last rendered sequence was already received.
        if (current.lastSequence !== null && message.sequence <= current.lastSequence) return;
        const missedEvents = current.lastSequence !== null && message.sequence > current.lastSequence + 1;
        current.lastSequence = message.sequence;
        if (missedEvents) {
            onResetRef.current();
            return;
        }
        onLogsRef.current([toLogEntry(message.log)]);
    }, []);

    const connect = useCallback(() => {
        const current = state.current;
        const url = `${API_BASE_URL.replace(/^http/, "ws")}/api/v1/logs/live`;
        const { lastSequence, epoch } = current;
        // A sequence only means something to the feed that numbered it; after a
        // backend restart it names a different event, so the backend reloads us.
        const resume =
            lastSequence !== null && epoch !== null
                ? `?last_sequence=${lastSequence}&last_epoch=${epoch}`
                : "";
        const retry = () => {
            const retries = current.retries;
            if (retries >= MAX_RETRIES) {
                current.paused = true;
                setStatus("paused");
                return;
            }
            current.retries = retries + 1;
            setStatus("retrying");
            current.timer = setTimeout(connect, Math.min(1000 * 2 ** retries, MAX_RETRY_DELAY_MS));
        };
        let openedAt: number | null = null;
        let socket: WebSocket;
        try {
            socket = new WebSocket(url + resume);
        } catch {
            // The browser refused to create the socket, which is as good as a
            // connection that dropped.
            retry();
            return;
        }
        current.socket = socket;
        current.paused = false;
        socket.onopen = () => {
            openedAt = Date.now();
            setStatus("live");
        };
        socket.onmessage = (event) => {
            try {
                receive(JSON.parse(event.data));
            } catch {
                // Ignore frames that are not valid feed events.
            }
        };
        socket.onclose = () => {
            if (current.stopped || current.socket !== socket) return;
            const stayedUp = openedAt !== null && Date.now() - openedAt >= STABLE_CONNECTION_MS;
            if (stayedUp) current.retries = 0;
            retry();
        };
    }, [receive]);

    const resume = useCallback(() => {
        const current = state.current;
        if (!current.paused) return;
        current.retries = 0;
        current.paused = false;
        setStatus("connecting");
        connect();
    }, [connect]);

    useEffect(() => {
        const current = state.current;
        current.stopped = false;
        connect();
        return () => {
            current.stopped = true;
            if (current.timer) clearTimeout(current.timer);
            current.timer = null;
            // Detach handlers first so closing cannot schedule a reconnect.
            if (current.socket) {
                current.socket.onclose = null;
                current.socket.close();
            }
            current.socket = null;
        };
    }, [connect]);

    return { status, resume };
}
