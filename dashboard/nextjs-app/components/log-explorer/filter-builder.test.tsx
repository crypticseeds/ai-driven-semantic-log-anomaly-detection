import React, { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LogFilters } from "@/app/logs/use-log-filters";
import { FilterBuilder } from "./filter-builder";

Object.assign(globalThis, { React });

const PRESETS_KEY = "logs.presets";

let onChange: ReturnType<typeof vi.fn<(filters: LogFilters) => void>>;

function Harness({ initial = {} }: { initial?: LogFilters }) {
    const [filters, setFilters] = useState<LogFilters>(initial);
    return (
        <FilterBuilder
            filters={filters}
            onFilterChange={(next) => {
                onChange(next);
                setFilters(next);
            }}
        />
    );
}

function openBuilder() {
    fireEvent.click(screen.getByRole("button", { name: "Advanced filters" }));
}

function enterConfidence(minimum: string, maximum: string) {
    fireEvent.change(screen.getByLabelText("Minimum confidence"), { target: { value: minimum } });
    fireEvent.change(screen.getByLabelText("Maximum confidence"), { target: { value: maximum } });
}

describe("FilterBuilder", () => {
    beforeEach(() => {
        onChange = vi.fn();
        window.localStorage.clear();
    });

    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
    });

    it("applies a valid confidence range and lists it with the other active filters", () => {
        render(<Harness initial={{ level: "ERROR" }} />);
        openBuilder();
        enterConfidence("50", "80");
        fireEvent.click(screen.getByRole("button", { name: "Apply" }));

        expect(onChange).toHaveBeenCalledWith({ level: "ERROR", min_confidence: 0.5, max_confidence: 0.8 });
        expect(screen.getByText("Level: ERROR")).toBeInTheDocument();
        expect(screen.getByText("Confidence ≥ 50%")).toBeInTheDocument();
        expect(screen.getByText("Confidence ≤ 80%")).toBeInTheDocument();
    });

    it("clears the confidence range when both bounds are left empty", () => {
        render(<Harness initial={{ min_confidence: 0.5, max_confidence: 0.8 }} />);
        openBuilder();
        enterConfidence("", "");
        fireEvent.click(screen.getByRole("button", { name: "Apply" }));

        expect(onChange).toHaveBeenCalledWith({ min_confidence: undefined, max_confidence: undefined });
        expect(screen.queryByText("Confidence ≥ 50%")).toBeNull();
    });

    it("rejects a confidence bound outside 0 to 100", () => {
        render(<Harness />);
        openBuilder();
        enterConfidence("120", "");
        fireEvent.click(screen.getByRole("button", { name: "Apply" }));

        expect(screen.getByRole("alert")).toHaveTextContent("Confidence must be a number from 0 to 100.");
        expect(onChange).not.toHaveBeenCalled();
    });

    it("rejects a minimum confidence above the maximum", () => {
        render(<Harness />);
        openBuilder();
        enterConfidence("80", "50");
        fireEvent.click(screen.getByRole("button", { name: "Apply" }));

        expect(screen.getByRole("alert")).toHaveTextContent(
            "Minimum confidence cannot exceed maximum confidence.",
        );
        expect(onChange).not.toHaveBeenCalled();
    });

    it("removes one filter from its active-filter chip", () => {
        render(<Harness initial={{ level: "ERROR", min_confidence: 0.5 }} />);

        fireEvent.click(screen.getByRole("button", { name: "Remove Level: ERROR" }));

        expect(onChange).toHaveBeenCalledWith({ level: undefined, min_confidence: 0.5 });
        expect(screen.queryByText("Level: ERROR")).toBeNull();
        expect(screen.getByText("Confidence ≥ 50%")).toBeInTheDocument();
    });

    it("clears every filter at once", () => {
        render(<Harness initial={{ level: "ERROR", min_confidence: 0.5 }} />);

        fireEvent.click(screen.getByRole("button", { name: "Clear all" }));

        expect(onChange).toHaveBeenCalledWith({});
        expect(screen.queryByText("Level: ERROR")).toBeNull();
        expect(screen.queryByText("Confidence ≥ 50%")).toBeNull();
    });

    it("saves the active filters as a named preset that a fresh page can apply", () => {
        render(<Harness initial={{ level: "ERROR", min_confidence: 0.5 }} />);
        openBuilder();
        fireEvent.change(screen.getByLabelText("Preset name"), { target: { value: "High confidence" } });
        fireEvent.click(screen.getByRole("button", { name: "Save preset" }));
        cleanup();

        // A new mount reads the presets the browser kept, as after a reload.
        render(<Harness />);
        openBuilder();
        fireEvent.click(screen.getByRole("button", { name: "High confidence" }));

        expect(onChange).toHaveBeenCalledWith({ level: "ERROR", min_confidence: 0.5 });
        expect(screen.getByText("Level: ERROR")).toBeInTheDocument();
        expect(screen.getByText("Confidence ≥ 50%")).toBeInTheDocument();
    });

    it("replaces a preset that is saved again under the same name", () => {
        window.localStorage.setItem(
            PRESETS_KEY,
            JSON.stringify([{ name: "Watch", params: "level=DEBUG" }]),
        );
        render(<Harness initial={{ level: "ERROR" }} />);
        openBuilder();
        fireEvent.change(screen.getByLabelText("Preset name"), { target: { value: "Watch" } });
        fireEvent.click(screen.getByRole("button", { name: "Save preset" }));

        expect(JSON.parse(window.localStorage.getItem(PRESETS_KEY) || "[]")).toEqual([
            { name: "Watch", params: "level=ERROR" },
        ]);
        expect(screen.getAllByRole("button", { name: "Watch" })).toHaveLength(1);
    });

    it("deletes a saved preset", () => {
        window.localStorage.setItem(
            PRESETS_KEY,
            JSON.stringify([
                { name: "Watch", params: "level=ERROR" },
                { name: "Other", params: "service=api" },
            ]),
        );
        render(<Harness />);
        openBuilder();

        fireEvent.click(screen.getByRole("button", { name: "Delete preset Watch" }));

        expect(screen.queryByRole("button", { name: "Watch" })).toBeNull();
        expect(JSON.parse(window.localStorage.getItem(PRESETS_KEY) || "[]")).toEqual([
            { name: "Other", params: "service=api" },
        ]);
    });

    it("asks for a name when saving a preset without one", () => {
        render(<Harness initial={{ level: "ERROR" }} />);
        openBuilder();
        fireEvent.click(screen.getByRole("button", { name: "Save preset" }));

        expect(screen.getByRole("status")).toHaveTextContent("Enter a preset name.");
        expect(window.localStorage.getItem(PRESETS_KEY)).toBeNull();
    });

    it("asks for filters when saving a preset without any active filter", () => {
        render(<Harness />);
        openBuilder();
        fireEvent.change(screen.getByLabelText("Preset name"), { target: { value: "Empty" } });
        fireEvent.click(screen.getByRole("button", { name: "Save preset" }));

        expect(screen.getByRole("status")).toHaveTextContent("Set filters before saving a preset.");
        expect(window.localStorage.getItem(PRESETS_KEY)).toBeNull();
    });

    it("reports a preset that the browser could not store", () => {
        vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
            throw new Error("QuotaExceededError");
        });
        render(<Harness initial={{ level: "ERROR" }} />);
        openBuilder();
        fireEvent.change(screen.getByLabelText("Preset name"), { target: { value: "Watch" } });
        fireEvent.click(screen.getByRole("button", { name: "Save preset" }));

        expect(screen.getByRole("status")).toHaveTextContent("The preset could not be saved.");
    });

    it("ignores damaged saved presets", () => {
        window.localStorage.setItem(
            PRESETS_KEY,
            JSON.stringify([{ name: "Broken" }, { name: "Watch", params: "level=ERROR" }]),
        );
        render(<Harness />);
        openBuilder();

        expect(screen.getByRole("button", { name: "Watch" })).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Broken" })).toBeNull();
    });
});
