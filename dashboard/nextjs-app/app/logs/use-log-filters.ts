"use client";

import { useCallback, useEffect, useState } from "react";

export interface LogFilters {
    level?: string;
    service?: string;
    cluster_id?: number;
    is_anomaly?: boolean;
    min_confidence?: number;
    max_confidence?: number;
}

export interface LogFilterPreset {
    name: string;
    filters: LogFilters;
}

// A preset is stored with its filters in the same shareable URL form.
interface StoredPreset {
    name: string;
    params: string;
}

const STORAGE_KEY = "logs.filters";
const PRESETS_KEY = "logs.presets";
const FILTER_KEYS = [
    "level",
    "service",
    "cluster_id",
    "is_anomaly",
    "min_confidence",
    "max_confidence",
] as const;

// A confidence bound is only a real number from 0 to 1.
function parseConfidence(value: string | null): number | undefined {
    if (value === null || value.trim() === "") return undefined;
    const confidence = Number(value);
    return Number.isFinite(confidence) && confidence >= 0 && confidence <= 1
        ? confidence
        : undefined;
}

function parseFilters(params: URLSearchParams): LogFilters {
    const filters: LogFilters = {};
    const level = params.get("level");
    const service = params.get("service");
    const clusterId = params.get("cluster_id");
    const isAnomaly = params.get("is_anomaly");
    const minConfidence = parseConfidence(params.get("min_confidence"));
    const maxConfidence = parseConfidence(params.get("max_confidence"));

    if (level) filters.level = level;
    if (service) filters.service = service;
    if (clusterId && /^-?\d+$/.test(clusterId)) {
        const value = Number(clusterId);
        if (Number.isSafeInteger(value)) filters.cluster_id = value;
    }
    if (isAnomaly === "true" || isAnomaly === "false") {
        filters.is_anomaly = isAnomaly === "true";
    }
    // An inverted range matches nothing, so it is not restored as a filter.
    const inverted = minConfidence !== undefined && maxConfidence !== undefined && minConfidence > maxConfidence;
    if (!inverted) {
        if (minConfidence !== undefined) filters.min_confidence = minConfidence;
        if (maxConfidence !== undefined) filters.max_confidence = maxConfidence;
    }

    return filters;
}

function serializeFilters(filters: LogFilters) {
    const params = new URLSearchParams();
    if (filters.level) params.set("level", filters.level);
    if (filters.service) params.set("service", filters.service);
    if (filters.cluster_id !== undefined) params.set("cluster_id", String(filters.cluster_id));
    if (filters.is_anomaly !== undefined) params.set("is_anomaly", String(filters.is_anomaly));
    if (filters.min_confidence !== undefined) {
        params.set("min_confidence", String(filters.min_confidence));
    }
    if (filters.max_confidence !== undefined) {
        params.set("max_confidence", String(filters.max_confidence));
    }
    return params;
}

function readPresets(): StoredPreset[] {
    try {
        const stored: unknown = JSON.parse(window.localStorage.getItem(PRESETS_KEY) || "[]");
        return Array.isArray(stored) ? stored.filter(isStoredPreset) : [];
    } catch {
        // Unavailable storage or damaged data leaves no presets to offer.
        return [];
    }
}

function isStoredPreset(entry: unknown): entry is StoredPreset {
    if (typeof entry !== "object" || entry === null) return false;
    const { name, params } = entry as Partial<StoredPreset>;
    return typeof name === "string" && typeof params === "string";
}

function writePresets(presets: StoredPreset[]): boolean {
    try {
        window.localStorage.setItem(PRESETS_KEY, JSON.stringify(presets));
        return true;
    } catch {
        // Storage can be unavailable or full in privacy-restricted browser contexts.
        return false;
    }
}

function toPresets(stored: StoredPreset[]): LogFilterPreset[] {
    return stored.map(({ name, params }) => ({
        name,
        filters: parseFilters(new URLSearchParams(params)),
    }));
}

/** Presets the browser kept for this dashboard, or none when none can be read. */
export function loadFilterPresets(): LogFilterPreset[] {
    return toPresets(readPresets());
}

/** Store a preset, replacing one saved under the same name. Null when it was not stored. */
export function saveFilterPreset(name: string, filters: LogFilters): LogFilterPreset[] | null {
    const others = readPresets().filter((preset) => preset.name !== name);
    const preset: StoredPreset = { name, params: serializeFilters(filters).toString() };
    return writePresets([...others, preset]) ? loadFilterPresets() : null;
}

/** Remove a preset and return the presets that remain. */
export function deleteFilterPreset(name: string): LogFilterPreset[] {
    writePresets(readPresets().filter((preset) => preset.name !== name));
    return loadFilterPresets();
}

function persistFilters(filters: LogFilters) {
    const filterParams = serializeFilters(filters);

    try {
        window.sessionStorage.setItem(STORAGE_KEY, filterParams.toString());
    } catch {
        // Storage can be unavailable in privacy-restricted browser contexts.
    }

    const url = new URL(window.location.href);
    FILTER_KEYS.forEach((key) => url.searchParams.delete(key));
    filterParams.forEach((value, key) => url.searchParams.set(key, value));
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
}

export function useLogFilters() {
    const [filters, setFilters] = useState<LogFilters>({});
    const [initialized, setInitialized] = useState(false);

    useEffect(() => {
        const urlParams = new URLSearchParams(window.location.search);
        const hasUrlFilters = FILTER_KEYS.some((key) => urlParams.has(key));
        let savedParams = "";

        if (!hasUrlFilters) {
            try {
                savedParams = window.sessionStorage.getItem(STORAGE_KEY) || "";
            } catch {
                // Start with no filters when session storage is unavailable.
            }
        }

        const initialFilters = parseFilters(hasUrlFilters ? urlParams : new URLSearchParams(savedParams));
        persistFilters(initialFilters);
        setFilters(initialFilters);
        setInitialized(true);
    }, []);

    const updateFilters = useCallback((nextFilters: LogFilters) => {
        persistFilters(nextFilters);
        setFilters(nextFilters);
    }, []);

    return { filters, updateFilters, initialized };
}
