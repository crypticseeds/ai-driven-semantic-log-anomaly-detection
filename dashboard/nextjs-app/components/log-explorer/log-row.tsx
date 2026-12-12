"use client";

import { LogEntry } from "@/lib/api";
import { cn } from "@/lib/utils";
import { AlertTriangle, ChevronRight, Info, AlertCircle, Bug, Shield, Check, Copy } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";

interface LogRowProps {
    log: LogEntry;
}

const LEVEL_ICONS: Record<string, any> = {
    INFO: Info,
    WARN: AlertTriangle,
    ERROR: AlertCircle,
    DEBUG: Bug,
};

const LEVEL_COLORS: Record<string, string> = {
    INFO: "text-blue-500",
    WARN: "text-yellow-500",
    ERROR: "text-red-500",
    DEBUG: "text-gray-500",
};

const LEVEL_BG: Record<string, string> = {
    INFO: "bg-blue-500/10",
    WARN: "bg-yellow-500/10",
    ERROR: "bg-red-500/10",
    DEBUG: "bg-gray-500/10",
}

const JSON_TOKEN_PATTERN = /("(?:\\.|[^"\\])*"(?:\s*:)?|\btrue\b|\bfalse\b|\bnull\b|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;

const JSON_TOKEN_COLORS: Record<string, string> = {
    key: "text-sky-600 dark:text-sky-400",
    string: "text-emerald-600 dark:text-emerald-400",
    number: "text-amber-600 dark:text-amber-400",
    boolean: "text-violet-600 dark:text-violet-400",
    null: "text-rose-600 dark:text-rose-400",
};

function jsonTokenType(token: string) {
    if (token.startsWith('"')) return token.endsWith(":") ? "key" : "string";
    if (token === "true" || token === "false") return "boolean";
    if (token === "null") return "null";
    if (/^-?\d/.test(token)) return "number";
    return null;
}

function JsonSyntaxHighlighting({ metadata }: { metadata: Record<string, any> }) {
    const json = JSON.stringify(metadata, null, 2);

    return (
        <pre
            aria-label="Log metadata JSON"
            className="text-muted-foreground bg-muted p-2 rounded block w-full max-w-full max-h-80 overflow-auto whitespace-pre text-xs"
        >
            <code>
                {json.split(JSON_TOKEN_PATTERN).map((token, index) => {
                    const type = jsonTokenType(token);
                    return type ? (
                        <span key={index} data-json-token={type} className={JSON_TOKEN_COLORS[type]}>
                            {token}
                        </span>
                    ) : token;
                })}
            </code>
        </pre>
    );
}

export function LogRow({ log }: LogRowProps) {
    const [expanded, setExpanded] = useState(false);
    const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "error">("idle");
    const Icon = LEVEL_ICONS[log.level] || Info;
    const colorClass = LEVEL_COLORS[log.level] || "text-gray-500";
    const bgClass = LEVEL_BG[log.level] || "bg-gray-500/10";

    const hasPII = log.pii_entities_detected && Object.keys(log.pii_entities_detected).length > 0;
    const displayMessage = log.redacted_message || log.message;

    const copyLogDetails = async (event: React.MouseEvent<HTMLButtonElement>) => {
        event.stopPropagation();
        setCopyStatus("idle");

        const details = [
            `Message: ${log.message}`,
            `Timestamp: ${log.timestamp}`,
            `Service: ${log.service}`,
            `Level: ${log.level}`,
        ].join("\n");

        try {
            if (!navigator.clipboard?.writeText) throw new Error("Clipboard API unavailable");
            await navigator.clipboard.writeText(details);
            setCopyStatus("copied");
        } catch {
            setCopyStatus("error");
        }
    };

    return (
        <div className={cn(
            "border-b border-border hover:bg-muted/50 transition-all duration-150 font-mono text-sm group",
            log.is_anomaly && "bg-destructive/5 hover:bg-destructive/10",
            expanded && "bg-muted/30"
        )}>
            <div
                className="flex items-center gap-x-4 py-2.5 px-4 cursor-pointer"
                onClick={() => setExpanded(!expanded)}
            >
                <ChevronRight className={cn(
                    "w-4 h-4 text-muted-foreground transition-transform duration-200 shrink-0",
                    expanded && "rotate-90"
                )} />

                <div className="w-24 shrink-0 text-muted-foreground text-xs font-mono hidden lg:block" title={log.id}>
                    {log.id.slice(0, 8)}...
                </div>

                <div className="w-32 shrink-0 text-muted-foreground text-xs">
                    {new Date(log.timestamp).toLocaleTimeString()}
                </div>

                <div className={cn("w-16 shrink-0 font-bold flex items-center gap-1", colorClass)}>
                    <Icon className={cn("h-3.5 w-3.5", colorClass)} />
                    {log.level}
                </div>

                <div className="w-32 shrink-0 text-foreground truncate hidden md:block" title={log.service}>
                    {log.service}
                </div>

                <div className="flex-1 truncate text-foreground/90 flex items-center gap-2">
                    {log.is_anomaly && (
                        <span className="inline-flex items-center rounded-sm bg-destructive/20 px-1.5 py-0.5 text-xs font-medium text-destructive ring-1 ring-inset ring-destructive/30 shrink-0">
                            ANOMALY
                        </span>
                    )}
                    {hasPII && (
                        <span className="inline-flex items-center gap-1 rounded-sm bg-blue-500/20 px-1.5 py-0.5 text-xs font-medium text-blue-600 dark:text-blue-400 ring-1 ring-inset ring-blue-500/30 shrink-0">
                            <Shield className="h-3 w-3" />
                            PII
                        </span>
                    )}
                    <span className="truncate">{displayMessage}</span>
                </div>

                <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-label="Copy full log details"
                    title="Copy message, timestamp, service, and level"
                    onClick={copyLogDetails}
                    className="ml-auto h-7 shrink-0 px-2 text-xs text-muted-foreground"
                >
                    {copyStatus === "copied" ? <Check className="h-3.5 w-3.5 text-emerald-500" /> :
                        copyStatus === "error" ? <AlertCircle className="h-3.5 w-3.5 text-destructive" /> :
                            <Copy className="h-3.5 w-3.5" />}
                    <span aria-live="polite">
                        {copyStatus === "copied" ? "Copied" : copyStatus === "error" ? "Copy failed" : "Copy"}
                    </span>
                </Button>
            </div>

            {expanded && (
                <div
                    role="region"
                    aria-label="Full log details"
                    className="px-10 py-4 bg-muted/20 border-t border-border/50 text-xs space-y-3 animate-in slide-in-from-top-2 duration-200 max-h-[60vh] overflow-y-auto"
                >
                    <div className="grid grid-cols-[120px_minmax(0,1fr)] gap-3">
                        <span className="text-muted-foreground font-semibold">ID:</span>
                        <span 
                            className="text-foreground font-mono cursor-pointer hover:bg-muted/50 px-1 py-0.5 rounded transition-colors select-all" 
                            title="Click to select full ID"
                            onClick={(e) => {
                                e.stopPropagation();
                                const selection = window.getSelection();
                                const range = document.createRange();
                                range.selectNodeContents(e.currentTarget);
                                selection?.removeAllRanges();
                                selection?.addRange(range);
                            }}
                        >
                            {log.id}
                        </span>

                        <span className="text-muted-foreground font-semibold">Timestamp:</span>
                        <time className="text-foreground font-mono" dateTime={log.timestamp}>{log.timestamp}</time>

                        <span className="text-muted-foreground font-semibold">Service:</span>
                        <span className="text-foreground">{log.service}</span>

                        <span className="text-muted-foreground font-semibold">Level:</span>
                        <span className={cn("font-bold", colorClass)}>{log.level}</span>

                        <span className="text-muted-foreground font-semibold">Message:</span>
                        <span className="text-foreground whitespace-pre-wrap break-words">{displayMessage}</span>

                        {log.redacted_message && log.message !== log.redacted_message && (
                            <>
                                <span className="text-muted-foreground font-semibold">Original:</span>
                                <span className="text-foreground/70 whitespace-pre-wrap break-words italic">
                                    {log.message}
                                </span>
                            </>
                        )}

                        {log.cluster_id !== undefined && (
                            <>
                                <span className="text-muted-foreground font-semibold">Cluster ID:</span>
                                <span className="text-foreground">{log.cluster_id === -1 ? "Outlier (Noise)" : log.cluster_id}</span>
                            </>
                        )}

                        {log.anomaly_score !== undefined && (
                            <>
                                <span className="text-muted-foreground font-semibold">Anomaly Score:</span>
                                <span className="text-foreground">{log.anomaly_score}</span>
                            </>
                        )}

                        {log.detection_method !== undefined && (
                            <>
                                <span className="text-muted-foreground font-semibold">Detection Method:</span>
                                <span className="text-foreground">{log.detection_method}</span>
                            </>
                        )}

                        {log.llm_reasoning !== undefined && (
                            <>
                                <span className="text-muted-foreground font-semibold">LLM Reasoning:</span>
                                <span className="text-foreground whitespace-pre-wrap break-words">{log.llm_reasoning}</span>
                            </>
                        )}

                        {log.llm_validated !== undefined && (
                            <>
                                <span className="text-muted-foreground font-semibold">LLM Validated:</span>
                                <span className="text-foreground">{log.llm_validated ? "Yes" : "No"}</span>
                            </>
                        )}

                        {log.hybrid_tier !== undefined && (
                            <>
                                <span className="text-muted-foreground font-semibold">Hybrid Tier:</span>
                                <span className="text-foreground">{log.hybrid_tier}</span>
                            </>
                        )}

                        {log.created_at !== undefined && (
                            <>
                                <span className="text-muted-foreground font-semibold">Created At:</span>
                                <time className="text-foreground font-mono" dateTime={log.created_at}>{log.created_at}</time>
                            </>
                        )}

                        {log.pii_redacted !== undefined && (
                            <>
                                <span className="text-muted-foreground font-semibold">PII Redacted:</span>
                                <span className="text-foreground">{log.pii_redacted ? "Yes" : "No"}</span>
                            </>
                        )}

                        {hasPII && (
                            <>
                                <span className="text-muted-foreground font-semibold">PII Detected:</span>
                                <div className="flex flex-wrap gap-1">
                                    {Object.entries(log.pii_entities_detected || {}).map(([type, count]) => (
                                        <span key={type} className="inline-flex items-center rounded px-2 py-0.5 bg-blue-500/20 text-blue-600 dark:text-blue-400 text-xs">
                                            {type}: {count}
                                        </span>
                                    ))}
                                </div>
                            </>
                        )}

                        <span className="text-muted-foreground font-semibold">Metadata:</span>
                        <JsonSyntaxHighlighting metadata={log.metadata || {}} />
                    </div>
                </div>
            )}
        </div>
    );
}
