import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LogEntry } from "@/lib/api";
import { LogRow } from "./log-row";

Object.assign(globalThis, { React });

const log: LogEntry = {
    id: "6f9b2a3c-1234-5678-9abc-def012345678",
    timestamp: "2026-12-12T10:11:12.345Z",
    service: "payments-api",
    level: "ERROR",
    message: "Payment failed for request req-123\nRetrying will not duplicate the charge.",
    redacted_message: "Payment failed for request [REDACTED]\nRetrying will not duplicate the charge.",
    cluster_id: 4,
    anomaly_score: 0.12345,
    is_anomaly: true,
    detection_method: "hybrid",
    llm_reasoning: "The error rate and semantic signature both differ from baseline.",
    llm_validated: false,
    hybrid_tier: "tier2",
    created_at: "2026-12-12T10:11:13.000Z",
    pii_redacted: true,
    pii_entities_detected: { request_id: 1 },
    metadata: {
        request_id: "req-123",
        duration_ms: 125.5,
        retry: true,
        missing_value: null,
        context: { region: "eu-west-1" },
    },
};

describe("LogRow", () => {
    beforeEach(() => {
        Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: { writeText: vi.fn().mockResolvedValue(undefined) },
        });
    });

    it("copies the complete original message, timestamp, service, and level with confirmation", async () => {
        render(<LogRow log={log} />);

        fireEvent.click(screen.getByRole("button", { name: "Copy full log details" }));

        expect(await screen.findByText("Copied")).toBeInTheDocument();
        expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
            "Message: Payment failed for request req-123\n" +
                "Retrying will not duplicate the charge.\n" +
                "Timestamp: 2026-12-12T10:11:12.345Z\n" +
                "Service: payments-api\n" +
                "Level: ERROR",
        );
    });

    it("reports clipboard failures instead of claiming success", async () => {
        vi.mocked(navigator.clipboard.writeText).mockRejectedValueOnce(new Error("Permission denied"));
        render(<LogRow log={log} />);

        fireEvent.click(screen.getByRole("button", { name: "Copy full log details" }));

        expect(await screen.findByText("Copy failed")).toBeInTheDocument();
        expect(screen.queryByText("Copied")).not.toBeInTheDocument();
    });

    it("expands to a scrollable full-detail view with every available metadata field", () => {
        render(<LogRow log={log} />);

        fireEvent.click(screen.getByText(/Payment failed for request/));

        expect(screen.getByRole("region", { name: "Full log details" })).toHaveClass("overflow-y-auto");
        expect(screen.getByText("Detection Method:")).toBeInTheDocument();
        expect(screen.getByText("hybrid")).toBeInTheDocument();
        expect(screen.getByText("LLM Reasoning:")).toBeInTheDocument();
        expect(screen.getByText(log.llm_reasoning!)).toBeInTheDocument();
        expect(screen.getByText("LLM Validated:")).toBeInTheDocument();
        expect(screen.getByText("No")).toBeInTheDocument();
        expect(screen.getByText("Hybrid Tier:")).toBeInTheDocument();
        expect(screen.getByText("tier2")).toBeInTheDocument();
        expect(screen.getByText("Created At:")).toBeInTheDocument();
        expect(screen.getByText(log.created_at!)).toBeInTheDocument();
        expect(screen.getByText("PII Redacted:")).toBeInTheDocument();
        expect(screen.getByText("Yes")).toBeInTheDocument();
        expect(screen.getByText("0.12345")).toBeInTheDocument();
    });

    it("preserves formatted JSON and highlights keys and scalar value types", () => {
        render(<LogRow log={log} />);

        fireEvent.click(screen.getByText(/Payment failed for request/));

        const metadata = screen.getByLabelText("Log metadata JSON");
        expect(metadata.tagName).toBe("PRE");
        expect(metadata).toHaveClass("overflow-auto", "whitespace-pre");
        expect(metadata.textContent).toBe(JSON.stringify(log.metadata, null, 2));

        const tokenTypes = Array.from(metadata.querySelectorAll("[data-json-token]")).map(
            (token) => token.getAttribute("data-json-token"),
        );
        expect(tokenTypes).toEqual(expect.arrayContaining(["key", "string", "number", "boolean", "null"]));
    });
});
