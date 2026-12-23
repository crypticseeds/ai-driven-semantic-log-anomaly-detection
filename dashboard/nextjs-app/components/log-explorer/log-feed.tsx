"use client";

import { LogRow } from "./log-row";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import { AlertCircle } from "lucide-react";
import { useEffect, useRef, useState, useCallback, useMemo } from "react";
import { api, APIError, LogEntry } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { RefreshCw } from "lucide-react";
import { cn } from "@/lib/utils";
import { useLiveLogFeed } from "./use-live-log-feed";

// The view keeps at most one REST page of entries; older live rows drop off the bottom.
const MAX_LOGS = 100;

interface LogFeedProps {
    filters?: {
        level?: string;
        service?: string;
        cluster_id?: number;
        is_anomaly?: boolean;
        min_confidence?: number;
        max_confidence?: number;
        query?: string;
    };
}

// A live entry can only be matched against what is known at ingestion time;
// cluster, anomaly and confidence filters need the detection results and wait
// for the REST snapshot.
function matchesFilters(log: LogEntry, filters: LogFeedProps["filters"]): boolean {
    if (!filters) return true;
    if (
        filters.cluster_id !== undefined ||
        filters.is_anomaly !== undefined ||
        filters.min_confidence !== undefined ||
        filters.max_confidence !== undefined
    ) {
        return false;
    }
    if (filters.level && log.level.toUpperCase() !== filters.level.toUpperCase()) return false;
    if (filters.service && !log.service.toLowerCase().includes(filters.service.toLowerCase())) {
        return false;
    }
    if (filters.query && !log.message.toLowerCase().includes(filters.query.toLowerCase())) {
        return false;
    }
    return true;
}

export function LogFeed({ filters = {} }: LogFeedProps) {
    const [logs, setLogs] = useState<LogEntry[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [refreshing, setRefreshing] = useState(false);
    // Snapshot reloads in flight, each collecting the ids of rows delivered live
    // since its request was sent. Its snapshot was taken before those rows were stored.
    const syncing = useRef<Set<string>[]>([]);

    // Stabilize filters object to prevent unnecessary re-renders
    const stableFilters = useMemo(() => filters, [filters]);

    const fetchLogs = useCallback(async (mode: "load" | "refresh" | "sync" = "load") => {
        // A reset reload must not erase rows that reach the browser while it runs.
        const liveDuringSync = mode === "sync" ? new Set<string>() : null;
        try {
            if (liveDuringSync) syncing.current.push(liveDuringSync);
            if (mode === "refresh") setRefreshing(true);
            else if (mode === "load") setLoading(true);
            setError(null);

            const response = await api.searchLogs({
                ...stableFilters,
                limit: 100,
                offset: 0,
            });

            const snapshot = response.logs || [];
            if (liveDuringSync) {
                // Such rows are newer than the snapshot; absent ones stay above it.
                const listed = new Set(snapshot.map((log) => log.id));
                setLogs((current) => [
                    ...current.filter((log) => liveDuringSync.has(log.id) && !listed.has(log.id)),
                    ...snapshot,
                ].slice(0, MAX_LOGS));
            } else {
                setLogs(snapshot);
            }
        } catch (err) {
            let message = "Failed to load logs. Please check your connection.";
            
            if (err instanceof APIError) {
                message = `Failed to load logs: ${err.statusText}`;
                if (err.data?.suggestion) {
                    message += ` ${err.data.suggestion}`;
                }
            } else if (err instanceof Error) {
                if (err.message.includes('API Response Format Error')) {
                    message = "Data format mismatch detected. The backend response format may have changed.";
                } else if (err.message.includes('Network error')) {
                    message = err.message;
                } else {
                    message = `Error: ${err.message}`;
                }
            }
            
            setError(message);
            console.error("Error fetching logs:", err);
            
            // Log additional debug information in development
            if (process.env.NODE_ENV === 'development') {
                console.error("Debug info:", {
                    errorType: err?.constructor?.name,
                    errorMessage: err instanceof Error ? err.message : 'Unknown error',
                    errorData: err instanceof APIError ? err.data : undefined,
                    filters: stableFilters,
                });
            }
        } finally {
            syncing.current = syncing.current.filter((ids) => ids !== liveDuringSync);
            setLoading(false);
            setRefreshing(false);
        }
    }, [stableFilters]);

    useEffect(() => {
        fetchLogs();
    }, [fetchLogs]);

    const { status: liveStatus, resume: resumeLiveFeed } = useLiveLogFeed({
        onLogs: useCallback(
            (incoming: LogEntry[]) => {
                const fresh = incoming.filter((log) => matchesFilters(log, stableFilters));
                syncing.current.forEach((ids) => fresh.forEach((log) => ids.add(log.id)));
                setLogs((current) => {
                    const known = new Set(current.map((log) => log.id));
                    const unseen = fresh.filter((log) => !known.has(log.id));
                    return unseen.length ? [...unseen, ...current].slice(0, MAX_LOGS) : current;
                });
            },
            [stableFilters],
        ),
        // A snapshot reload replaces the list, so rows already shown are not repeated.
        onReset: useCallback(() => fetchLogs("sync"), [fetchLogs]),
    });

    if (loading) {
        return (
            <div className="flex-1 flex flex-col h-full min-h-0 bg-background">
                <div className="flex items-center px-4 h-10 border-b border-border bg-muted/10 text-xs font-semibold text-muted-foreground">
                    <div className="w-10"></div>
                    <div className="w-24 hidden lg:block">ID</div>
                    <div className="w-32">Time</div>
                    <div className="w-16">Level</div>
                    <div className="w-32 hidden md:block">Service</div>
                    <div className="flex-1">Message</div>
                </div>
                <div className="flex-1 p-4 space-y-2">
                    {Array.from({ length: 10 }).map((_, i) => (
                        <div key={i} className="flex items-center gap-4">
                            <Skeleton className="w-10 h-8" />
                            <Skeleton className="w-24 h-8 hidden lg:block" />
                            <Skeleton className="w-32 h-8" />
                            <Skeleton className="w-16 h-8" />
                            <Skeleton className="w-32 h-8 hidden md:block" />
                            <Skeleton className="flex-1 h-8" />
                        </div>
                    ))}
                </div>
            </div>
        );
    }

    if (error) {
        return (
            <div className="flex-1 flex flex-col h-full min-h-0 bg-background items-center justify-center p-8">
                <div className="flex flex-col items-center gap-4 max-w-md text-center">
                    <AlertCircle className="h-12 w-12 text-destructive" />
                    <div>
                        <h3 className="font-semibold text-lg mb-1">Failed to load logs</h3>
                        <p className="text-sm text-muted-foreground">{error}</p>
                    </div>
                    <Button onClick={() => fetchLogs()} variant="outline">
                        <RefreshCw className="mr-2 h-4 w-4" />
                        Retry
                    </Button>
                </div>
            </div>
        );
    }

    return (
        <div className="flex-1 flex flex-col h-full min-h-0 bg-background">
            {/* Feed Header */}
            <div className="flex items-center px-4 h-10 border-b border-border bg-muted/10 text-xs font-semibold text-muted-foreground sticky top-0 z-10 backdrop-blur-sm">
                <div className="w-10"></div>
                <div className="w-24 hidden lg:block">ID</div>
                <div className="w-32">Time</div>
                <div className="w-16">Level</div>
                <div className="w-32 hidden md:block">Service</div>
                <div className="flex-1">Message</div>
                {liveStatus === "paused" ? (
                    <Button
                        variant="ghost"
                        size="sm"
                        onClick={resumeLiveFeed}
                        className="h-6 px-2 ml-auto text-xs"
                    >
                        Resume live updates
                    </Button>
                ) : (
                    <span
                        role="status"
                        className={cn(
                            "flex items-center gap-1.5 ml-auto text-xs font-medium",
                            liveStatus === "live" ? "text-green-500" : "text-yellow-500"
                        )}
                    >
                        <span
                            className={cn(
                                "h-1.5 w-1.5 rounded-full",
                                liveStatus === "live" ? "bg-green-500" : "bg-yellow-500",
                                liveStatus !== "live" && "animate-pulse"
                            )}
                        />
                        {liveStatus === "live"
                            ? "Live"
                            : liveStatus === "connecting"
                              ? "Connecting"
                              : "Reconnecting"}
                    </span>
                )}
                <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => fetchLogs("refresh")}
                    disabled={refreshing}
                    className="h-6 w-6 p-0 ml-2"
                >
                    <RefreshCw className={refreshing ? "animate-spin" : ""} />
                </Button>
            </div>

            <ScrollArea className="flex-1 h-full">
                {logs.length === 0 ? (
                    <div className="flex items-center justify-center h-full p-8">
                        <div className="text-center max-w-md">
                            <div className="text-4xl mb-4">📋</div>
                            <h3 className="text-lg font-medium text-foreground mb-2">No logs found</h3>
                            <p className="text-sm text-muted-foreground mb-4">
                                {Object.keys(stableFilters).length > 0 
                                    ? "No logs match your current filters. Try adjusting your search criteria."
                                    : "No log data is currently available. This could mean there are no logs in the system or they haven't been processed yet."
                                }
                            </p>
                            <div className="space-y-2 text-xs text-muted-foreground">
                                <p>• Check if your log sources are configured correctly</p>
                                <p>• Verify that logs are being ingested into the system</p>
                                <p>• Try refreshing the page or adjusting your time range</p>
                            </div>
                        </div>
                    </div>
                ) : (
                    <div>
                        {logs.map(log => (
                            <LogRow key={log.id} log={log} />
                        ))}
                    </div>
                )}
            </ScrollArea>
        </div>
    );
}
