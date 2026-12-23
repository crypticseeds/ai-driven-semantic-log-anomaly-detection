"use client";

import { useEffect, useState } from "react";
import { ChevronDown, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import {
    deleteFilterPreset,
    LogFilterPreset,
    LogFilters,
    loadFilterPresets,
    saveFilterPreset,
} from "@/app/logs/use-log-filters";

interface FilterBuilderProps {
    filters: LogFilters;
    onFilterChange: (filters: LogFilters) => void;
}

interface ActiveFilter {
    key: keyof LogFilters;
    label: string;
}

function percent(confidence: number): string {
    return `${Math.round(confidence * 100)}%`;
}

function percentInput(confidence: number | undefined): string {
    return confidence === undefined ? "" : percent(confidence).slice(0, -1);
}

function describeFilters(filters: LogFilters): ActiveFilter[] {
    const active: ActiveFilter[] = [];
    if (filters.level) active.push({ key: "level", label: `Level: ${filters.level}` });
    if (filters.service) active.push({ key: "service", label: `Service: ${filters.service}` });
    if (filters.cluster_id !== undefined) {
        const name = filters.cluster_id === -1 ? "Outlier (Noise)" : filters.cluster_id;
        active.push({ key: "cluster_id", label: `Cluster: ${name}` });
    }
    if (filters.is_anomaly !== undefined) {
        active.push({
            key: "is_anomaly",
            label: filters.is_anomaly ? "Anomalies only" : "Normal only",
        });
    }
    if (filters.min_confidence !== undefined) {
        active.push({
            key: "min_confidence",
            label: `Confidence ≥ ${percent(filters.min_confidence)}`,
        });
    }
    if (filters.max_confidence !== undefined) {
        active.push({
            key: "max_confidence",
            label: `Confidence ≤ ${percent(filters.max_confidence)}`,
        });
    }
    return active;
}

// Confidence bounds are typed as percentages: an empty bound leaves that end of the
// range open, and anything that is not a number from 0 to 100 is invalid.
function percentToConfidence(text: string): number | undefined | null {
    if (text.trim() === "") return undefined;
    const value = Number(text);
    return Number.isFinite(value) && value >= 0 && value <= 100 ? value / 100 : null;
}

function confidenceRange(minimum: string, maximum: string) {
    const min = percentToConfidence(minimum);
    const max = percentToConfidence(maximum);
    if (min === null || max === null) {
        return {
            min_confidence: undefined,
            max_confidence: undefined,
            error: "Confidence must be a number from 0 to 100.",
        };
    }
    if (min !== undefined && max !== undefined && min > max) {
        return {
            min_confidence: undefined,
            max_confidence: undefined,
            error: "Minimum confidence cannot exceed maximum confidence.",
        };
    }
    return { min_confidence: min, max_confidence: max, error: null };
}

export function FilterBuilder({ filters, onFilterChange }: FilterBuilderProps) {
    const [open, setOpen] = useState(false);
    const [minimum, setMinimum] = useState("");
    const [maximum, setMaximum] = useState("");
    const [rangeError, setRangeError] = useState<string | null>(null);
    const [presets, setPresets] = useState<LogFilterPreset[]>([]);
    const [presetName, setPresetName] = useState("");
    const [presetMessage, setPresetMessage] = useState<string | null>(null);

    useEffect(() => {
        setPresets(loadFilterPresets());
    }, []);

    const active = describeFilters(filters);

    const toggleOpen = () => {
        // Reopening shows the applied range, not what was typed last time.
        if (!open) {
            setMinimum(percentInput(filters.min_confidence));
            setMaximum(percentInput(filters.max_confidence));
            setRangeError(null);
            setPresetMessage(null);
        }
        setOpen(!open);
    };

    const applyRange = () => {
        const range = confidenceRange(minimum, maximum);
        setRangeError(range.error);
        if (range.error) return;
        onFilterChange({
            ...filters,
            min_confidence: range.min_confidence,
            max_confidence: range.max_confidence,
        });
    };

    const savePreset = () => {
        if (presetName.trim() === "") {
            setPresetMessage("Enter a preset name.");
            return;
        }
        if (active.length === 0) {
            setPresetMessage("Set filters before saving a preset.");
            return;
        }
        const stored = saveFilterPreset(presetName.trim(), filters);
        setPresetMessage(stored ? `Saved preset "${presetName.trim()}".` : "The preset could not be saved.");
        if (stored) {
            setPresets(stored);
            setPresetName("");
        }
    };

    return (
        <div>
            <div
                role="region"
                aria-label="Active filters"
                className="flex flex-wrap items-center gap-2 px-4 py-2 border-b border-border bg-muted/30 text-xs"
            >
                <Button
                    variant="outline"
                    size="sm"
                    className="h-7"
                    aria-expanded={open}
                    onClick={toggleOpen}
                >
                    <ChevronDown className={cn("mr-1 h-3.5 w-3.5", open && "rotate-180")} />
                    Advanced filters
                </Button>
                {active.map(({ key, label }) => (
                    <span
                        key={key}
                        className="inline-flex items-center gap-1 rounded-sm bg-primary/10 px-2 py-0.5 text-primary"
                    >
                        {label}
                        <button
                            type="button"
                            aria-label={`Remove ${label}`}
                            className="rounded-sm hover:bg-primary/20"
                            onClick={() => onFilterChange({ ...filters, [key]: undefined })}
                        >
                            <X className="h-3 w-3" />
                        </button>
                    </span>
                ))}
                {active.length > 0 && (
                    <Button variant="ghost" size="sm" className="h-6 px-2" onClick={() => onFilterChange({})}>
                        Clear all
                    </Button>
                )}
            </div>
            {open && (
                <div className="space-y-3 px-4 py-3 border-b border-border bg-muted/20 text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                        <label htmlFor="confidence-minimum">Minimum confidence</label>
                        <Input
                            id="confidence-minimum"
                            type="number"
                            min={0}
                            max={100}
                            value={minimum}
                            onChange={(event) => setMinimum(event.target.value)}
                            className="h-8 w-20"
                        />
                        <label htmlFor="confidence-maximum">Maximum confidence</label>
                        <Input
                            id="confidence-maximum"
                            type="number"
                            min={0}
                            max={100}
                            value={maximum}
                            onChange={(event) => setMaximum(event.target.value)}
                            className="h-8 w-20"
                        />
                        <span className="text-muted-foreground">%</span>
                        <Button size="sm" className="h-8" onClick={applyRange}>
                            Apply
                        </Button>
                    </div>
                    {rangeError && (
                        <p role="alert" className="text-destructive">
                            {rangeError}
                        </p>
                    )}
                    <div className="space-y-2">
                        <p className="font-medium text-foreground">Saved presets</p>
                        <ul className="flex flex-wrap gap-2">
                            {presets.map((preset) => (
                                <li key={preset.name} className="inline-flex items-center rounded-sm border border-border">
                                    <Button
                                        variant="ghost"
                                        size="sm"
                                        className="h-7 rounded-r-none px-2"
                                        onClick={() => onFilterChange(preset.filters)}
                                    >
                                        {preset.name}
                                    </Button>
                                    <Button
                                        variant="ghost"
                                        size="sm"
                                        className="h-7 w-7 rounded-l-none px-0"
                                        aria-label={`Delete preset ${preset.name}`}
                                        onClick={() => setPresets(deleteFilterPreset(preset.name))}
                                    >
                                        <Trash2 className="h-3.5 w-3.5" />
                                    </Button>
                                </li>
                            ))}
                        </ul>
                        <div className="flex items-center gap-2">
                            <Input
                                aria-label="Preset name"
                                placeholder="Preset name"
                                value={presetName}
                                onChange={(event) => setPresetName(event.target.value)}
                                className="h-8 w-40"
                            />
                            <Button size="sm" className="h-8" onClick={savePreset}>
                                Save preset
                            </Button>
                        </div>
                        {presetMessage && (
                            <p role="status" className="text-muted-foreground">
                                {presetMessage}
                            </p>
                        )}
                    </div>
                </div>
            )}
        </div>
    );
}
