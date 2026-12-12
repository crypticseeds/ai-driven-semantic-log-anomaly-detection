"use client";

import { useCallback, useEffect, useState } from "react";

export interface LogFilters {
    level?: string;
    service?: string;
    cluster_id?: number;
    is_anomaly?: boolean;
}

const STORAGE_KEY = "logs.filters";
const FILTER_KEYS = ["level", "service", "cluster_id", "is_anomaly"] as const;

function parseFilters(params: URLSearchParams): LogFilters {
    const filters: LogFilters = {};
    const level = params.get("level");
    const service = params.get("service");
    const clusterId = params.get("cluster_id");
    const isAnomaly = params.get("is_anomaly");

    if (level) filters.level = level;
    if (service) filters.service = service;
    if (clusterId && /^-?\d+$/.test(clusterId)) {
        const value = Number(clusterId);
        if (Number.isSafeInteger(value)) filters.cluster_id = value;
    }
    if (isAnomaly === "true" || isAnomaly === "false") {
        filters.is_anomaly = isAnomaly === "true";
    }

    return filters;
}

function serializeFilters(filters: LogFilters) {
    const params = new URLSearchParams();
    if (filters.level) params.set("level", filters.level);
    if (filters.service) params.set("service", filters.service);
    if (filters.cluster_id !== undefined) params.set("cluster_id", String(filters.cluster_id));
    if (filters.is_anomaly !== undefined) params.set("is_anomaly", String(filters.is_anomaly));
    return params;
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
