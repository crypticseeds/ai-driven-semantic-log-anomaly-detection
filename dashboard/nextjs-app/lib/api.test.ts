/**
 * Tests for API client response transformation
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Mock the API module to test the transformation function
// We need to access the internal transformation function for testing
const mockBackendResponse = {
    results: [
        {
            id: "test-id-1",
            timestamp: "2024-01-15T10:30:00Z",
            level: "INFO",
            service: "test-service",
            message: "Test log message",
            metadata: { key: "value" }
        }
    ],
    total: 1,
    limit: 100,
    offset: 0,
    has_more: false,
    search_type: "text"
};

const mockInvalidResponse = {
    logs: [  // Wrong field name
        {
            id: "test-id-1",
            timestamp: "2024-01-15T10:30:00Z",
            level: "INFO",
            service: "test-service",
            message: "Test log message"
        }
    ],
    total: 1,
    limit: 100,
    offset: 0
};

// Since the transformation function is not exported, we'll test it through the API
// This is an integration test that verifies the transformation works end-to-end
describe('API Response Transformation', () => {
    beforeEach(() => {
        // Reset any mocks
        vi.clearAllMocks();
        
        // Mock console methods to avoid noise in tests
        vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    it('should handle volume API response correctly', async () => {
        const mockVolumeResponse = {
            volume_data: [
                {
                    timestamp: "2024-01-15T10:30:00Z",
                    count: 25,
                    level_breakdown: {
                        ERROR: 2,
                        WARN: 5,
                        INFO: 15,
                        DEBUG: 3
                    }
                },
                {
                    timestamp: "2024-01-15T10:35:00Z",
                    count: 18,
                    level_breakdown: {
                        ERROR: 1,
                        WARN: 3,
                        INFO: 12,
                        DEBUG: 2
                    }
                }
            ],
            total_logs: 43,
            time_range: {
                start_time: "2024-01-15T10:30:00Z",
                end_time: "2024-01-15T11:30:00Z",
                hours: 1,
                bucket_minutes: 5
            },
            filters: {
                level: null,
                service: null
            }
        };

        // Mock fetch to return our test data
        global.fetch = vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            statusText: 'OK',
            headers: new Headers({
                'content-type': 'application/json'
            }),
            json: async () => mockVolumeResponse
        });

        const { api } = await import('./api');
        const result = await api.getLogVolume({ hours: 1, bucket_minutes: 5 });

        expect(result).toEqual(mockVolumeResponse);
        expect(result.volume_data).toHaveLength(2);
        expect(result.total_logs).toBe(43);
        expect(result.volume_data[0].count).toBe(25);
        expect(result.volume_data[0].level_breakdown?.ERROR).toBe(2);

        const [url, options] = vi.mocked(global.fetch).mock.calls[0];
        const requestUrl = new URL(String(url));
        expect(requestUrl.pathname).toBe('/api/v1/logs/volume');
        expect(requestUrl.searchParams.get('hours')).toBe('1');
        expect(requestUrl.searchParams.get('bucket_minutes')).toBe('5');
        expect(options?.method ?? 'GET').toBe('GET');
    });

    it('should handle backend response with results field', async () => {
        // Mock fetch to return the backend format
        global.fetch = vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            statusText: 'OK',
            headers: new Headers({ 'content-type': 'application/json' }),
            json: () => Promise.resolve(mockBackendResponse)
        });

        const { api } = await import('./api');
        
        const result = await api.searchLogs({ limit: 100 });
        
        expect(result).toHaveProperty('logs');
        expect(result.logs).toHaveLength(1);
        expect(result.logs[0]).toMatchObject({
            id: "test-id-1",
            level: "INFO",
            service: "test-service",
            message: "Test log message"
        });
        expect(result.total).toBe(1);
        expect(result.limit).toBe(100);
        expect(result.offset).toBe(0);
    });

    it('should handle backend response with logs field (backward compatibility)', async () => {
        // Mock fetch to return response with 'logs' instead of 'results'
        global.fetch = vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            statusText: 'OK',
            headers: new Headers({ 'content-type': 'application/json' }),
            json: () => Promise.resolve(mockInvalidResponse)
        });

        const { api } = await import('./api');
        
        const result = await api.searchLogs({ limit: 100 });
        
        // Should still work by using the 'logs' field
        expect(result).toHaveProperty('logs');
        expect(result.logs).toHaveLength(1);
        expect(console.warn).toHaveBeenCalledWith(
            expect.stringContaining('Backend returned logs field instead of results')
        );
    });

    it('should handle malformed log entries gracefully', async () => {
        const malformedResponse = {
            results: [
                {
                    id: "valid-id",
                    timestamp: "2024-01-15T10:30:00Z",
                    level: "INFO",
                    service: "test-service",
                    message: "Valid log"
                },
                {
                    // Missing required fields
                    id: "",
                    level: "ERROR"
                    // Missing timestamp, service, message
                },
                null, // Invalid entry
                {
                    id: "another-valid-id",
                    timestamp: "2024-01-15T10:31:00Z",
                    level: "WARN",
                    service: "another-service",
                    message: "Another valid log"
                }
            ],
            total: 3,
            limit: 100,
            offset: 0
        };

        global.fetch = vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            statusText: 'OK',
            headers: new Headers({ 'content-type': 'application/json' }),
            json: () => Promise.resolve(malformedResponse)
        });

        const { api } = await import('./api');
        
        const result = await api.searchLogs({ limit: 100 });
        
        // Should return valid entries (including the one with fallback values)
        expect(result.logs.length).toBeGreaterThanOrEqual(2);
        expect(result.logs[0].id).toBe("valid-id");
        expect(result.logs.find(log => log.id === "another-valid-id")).toBeDefined();
        
        // Should have logged warnings about invalid entries
        expect(console.warn).toHaveBeenCalledWith(
            expect.stringContaining('missing valid id field')
        );
    });

    it('should handle completely invalid response format', async () => {
        global.fetch = vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            statusText: 'OK',
            headers: new Headers({ 'content-type': 'application/json' }),
            json: () => Promise.resolve("invalid response")
        });

        const { api } = await import('./api');
        
        try {
            await api.searchLogs({ limit: 100 });
            expect.fail('Expected API call to throw an error');
        } catch (error: unknown) {
            expect(error).toBeInstanceOf(Error);
            if (error instanceof Error) {
                expect(error.message).toContain('API Response Format Error');
            }
        }
    });

    it('should handle network errors with helpful messages', async () => {
        global.fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));

        const { api } = await import('./api');
        
        await expect(api.searchLogs({ limit: 100 })).rejects.toThrow(
            'Network error: Unable to connect to http://localhost:8000. This is likely a CORS or connectivity issue.'
        );
    });

    it('should handle API errors with enhanced context', async () => {
        global.fetch = vi.fn().mockResolvedValue({
            ok: false,
            status: 500,
            statusText: 'Internal Server Error',
            headers: new Headers({ 'content-type': 'application/json' }),
            json: () => Promise.resolve({ detail: 'Database connection failed' })
        });

        const { api } = await import('./api');
        
        await expect(api.searchLogs({ limit: 100 })).rejects.toThrow(/API Error: 500/);
    });
});

describe('Agent analysis streaming', () => {
    const log = {
        id: 'log-1',
        timestamp: '2026-12-12T10:00:00Z',
        level: 'ERROR' as const,
        service: 'database',
        message: 'Database connection failed'
    };
    const encoder = new TextEncoder();

    it('dispatches real chunks before completion and parses split/coalesced frames', async () => {
        let streamController!: ReadableStreamDefaultController<Uint8Array>;
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                streamController = controller;
            }
        });
        global.fetch = vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            statusText: 'OK',
            headers: new Headers({ 'content-type': 'text/event-stream' }),
            body
        });

        const { api } = await import('./api');
        const events: Array<Record<string, string>> = [];
        const completion = api.streamAnomalyAnalysis(log, event => {
            events.push(event);
        });

        streamController.enqueue(encoder.encode(
            'event: status\ndata: {"message":"Analyzing log..."}\n\n' +
            'event: token\ndata: {"content":"Hel'
        ));
        await vi.waitFor(() => {
            expect(events).toEqual([{ type: 'status', message: 'Analyzing log...' }]);
        });

        streamController.enqueue(encoder.encode(
            'lo"}\n\n' +
            'event: token\r\ndata: {"content":" world"}\r\n\r\n'
        ));
        await vi.waitFor(() => {
            expect(events).toEqual([
                { type: 'status', message: 'Analyzing log...' },
                { type: 'token', content: 'Hello' },
                { type: 'token', content: ' world' }
            ]);
        });

        streamController.enqueue(encoder.encode('event: done\ndata: {}\n\n'));
        streamController.close();
        await completion;
        expect(events).toEqual([
            { type: 'status', message: 'Analyzing log...' },
            { type: 'token', content: 'Hello' },
            { type: 'token', content: ' world' },
            { type: 'done' }
        ]);

        const [url, options] = vi.mocked(global.fetch).mock.calls[0];
        const requestUrl = new URL(String(url));
        expect(requestUrl.pathname).toBe('/api/v1/agent/analyze-anomaly/stream');
        expect(requestUrl.searchParams.get('log_message')).toBe(log.message);
        expect(requestUrl.searchParams.get('log_level')).toBe(log.level);
        expect(requestUrl.searchParams.get('log_service')).toBe(log.service);
        expect(options?.method).toBe('POST');
    });

    it('rejects non-success responses without reading a stream', async () => {
        global.fetch = vi.fn().mockResolvedValue({
            ok: false,
            status: 503,
            statusText: 'Service Unavailable',
            headers: new Headers({ 'content-type': 'application/json' }),
            json: async () => ({ detail: 'LLM unavailable' })
        });

        const { api } = await import('./api');
        await expect(api.streamAnomalyAnalysis(log, vi.fn())).rejects.toMatchObject({
            name: 'APIError',
            status: 503
        });
    });

    it('rejects server error events after delivering the error', async () => {
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(encoder.encode(
                    'event: error\ndata: {"message":"Analysis stream failed. Please try again."}\n\n'
                ));
                controller.close();
            }
        });
        global.fetch = vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            statusText: 'OK',
            headers: new Headers({ 'content-type': 'text/event-stream' }),
            body
        });

        const { api } = await import('./api');
        const onEvent = vi.fn();
        await expect(api.streamAnomalyAnalysis(log, onEvent)).rejects.toThrow(
            'Analysis stream failed. Please try again.'
        );
        expect(onEvent).toHaveBeenCalledWith({
            type: 'error',
            message: 'Analysis stream failed. Please try again.'
        });
    });

    it('reassembles multi-byte characters split across chunk boundaries', async () => {
        const frame = encoder.encode('event: token\ndata: {"content":"🙂 ok"}\n\n');
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(frame.slice(0, 32));
                controller.enqueue(frame.slice(32));
                controller.enqueue(encoder.encode('event: done\ndata: {}\n\n'));
                controller.close();
            }
        });
        global.fetch = vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            statusText: 'OK',
            headers: new Headers({ 'content-type': 'text/event-stream' }),
            body
        });

        const { api } = await import('./api');
        const onEvent = vi.fn();
        await api.streamAnomalyAnalysis(log, onEvent);
        expect(onEvent.mock.calls.map(([event]) => event)).toEqual([
            { type: 'token', content: '🙂 ok' },
            { type: 'done' }
        ]);
    });

    it('rejects malformed frames instead of ending the stream silently', async () => {
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(encoder.encode('event: token\ndata: {"content":"ok"}\n\n'));
                controller.enqueue(encoder.encode('event: token\ndata: not-json\n\n'));
                controller.close();
            }
        });
        global.fetch = vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            statusText: 'OK',
            headers: new Headers({ 'content-type': 'text/event-stream' }),
            body
        });

        const { api } = await import('./api');
        const onEvent = vi.fn();
        await expect(api.streamAnomalyAnalysis(log, onEvent)).rejects.toThrow();
        expect(onEvent.mock.calls.map(([event]) => event)).toEqual([{ type: 'token', content: 'ok' }]);
    });

    it('rejects a stream that ends without a terminal event', async () => {
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(encoder.encode('event: token\ndata: {"content":"partial"}\n\n'));
                controller.close();
            }
        });
        global.fetch = vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            statusText: 'OK',
            headers: new Headers({ 'content-type': 'text/event-stream' }),
            body
        });

        const { api } = await import('./api');
        const onEvent = vi.fn();
        await expect(api.streamAnomalyAnalysis(log, onEvent)).rejects.toThrow(
            'Agent analysis stream ended before completion'
        );
        expect(onEvent).toHaveBeenCalledExactlyOnceWith({ type: 'token', content: 'partial' });
    });

    it('passes the abort signal and releases the reader when cancelled', async () => {
        const abortController = new AbortController();
        const read = vi.fn(() => new Promise((_, reject) => {
            abortController.signal.addEventListener('abort', () => {
                reject(new DOMException('The request was aborted', 'AbortError'));
            });
        }));
        const releaseLock = vi.fn();
        global.fetch = vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            statusText: 'OK',
            headers: new Headers({ 'content-type': 'text/event-stream' }),
            body: {
                getReader: () => ({
                    read,
                    cancel: vi.fn().mockResolvedValue(undefined),
                    releaseLock
                })
            }
        });

        const { api } = await import('./api');
        const completion = api.streamAnomalyAnalysis(log, vi.fn(), abortController.signal);
        await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
        abortController.abort();

        await expect(completion).rejects.toMatchObject({ name: 'AbortError' });
        expect(releaseLock).toHaveBeenCalledOnce();
        expect(vi.mocked(global.fetch).mock.calls[0][1]?.signal).toBe(abortController.signal);
    });
});

describe('Dashboard API read and error paths', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('returns a single log from getLog', async () => {
        const logResponse = {
            id: 'log-1',
            timestamp: '2024-01-15T10:30:00Z',
            level: 'ERROR',
            service: 'database',
            message: 'Connection refused',
            metadata: { attempt: 3 },
            pii_redacted: false,
            pii_entities_detected: {},
            created_at: '2024-01-15T10:30:01Z'
        };
        global.fetch = vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            statusText: 'OK',
            headers: new Headers({ 'content-type': 'application/json' }),
            json: async () => logResponse
        });

        const { api } = await import('./api');
        const result = await api.getLog('log-1');

        expect(result).toEqual(logResponse);
        const [url, options] = vi.mocked(global.fetch).mock.calls[0];
        const requestUrl = new URL(String(url));
        expect(requestUrl.pathname).toBe('/api/v1/logs/log-1');
        expect(options?.method ?? 'GET').toBe('GET');
    });

    it('adds endpoint and log id context to getLog HTTP errors', async () => {
        global.fetch = vi.fn().mockResolvedValue({
            ok: false,
            status: 404,
            statusText: 'Not Found',
            headers: new Headers({ 'content-type': 'application/json' }),
            json: async () => ({ detail: 'Log entry not found' })
        });

        const { api } = await import('./api');
        const error = await api.getLog('missing-log').catch(caught => caught);

        expect(error).toMatchObject({
            name: 'APIError',
            status: 404,
            statusText: 'Not Found'
        });
        expect(error.data).toMatchObject({
            detail: 'Log entry not found',
            endpoint: '/logs/missing-log',
            logId: 'missing-log'
        });
    });

    it('reports malformed JSON from getLog', async () => {
        global.fetch = vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            statusText: 'OK',
            headers: new Headers({ 'content-type': 'application/json' }),
            json: async () => {
                throw new SyntaxError('Unexpected token < in JSON');
            }
        });

        const { api } = await import('./api');

        await expect(api.getLog('log-1')).rejects.toThrow(
            'Network error: Unexpected token < in JSON'
        );
    });

    it('adds endpoint and query context to getLogVolume HTTP errors without retrying 4xx', async () => {
        global.fetch = vi.fn().mockResolvedValue({
            ok: false,
            status: 404,
            statusText: 'Not Found',
            headers: new Headers({ 'content-type': 'application/json' }),
            json: async () => ({ detail: 'Volume endpoint not found' })
        });

        const { api } = await import('./api');
        const error = await api.getLogVolume({ hours: 2, level: 'ERROR' }).catch(caught => caught);

        expect(error).toMatchObject({
            name: 'APIError',
            status: 404,
            statusText: 'Not Found'
        });
        expect(error.data).toMatchObject({
            detail: 'Volume endpoint not found',
            endpoint: '/logs/volume',
            params: { hours: '2', level: 'ERROR' },
            suggestion: 'The volume endpoint may not be available. Check if the backend is running.'
        });
        expect(vi.mocked(global.fetch)).toHaveBeenCalledOnce();
    });

    it('rejects a null payload from getLogVolume after retries', async () => {
        vi.useFakeTimers();
        try {
            global.fetch = vi.fn().mockResolvedValue({
                ok: true,
                status: 200,
                statusText: 'OK',
                headers: new Headers({ 'content-type': 'application/json' }),
                json: async () => null
            });

            const { api } = await import('./api');
            const rejection = api.getLogVolume({ hours: 1 }).catch(caught => caught);

            await vi.advanceTimersByTimeAsync(3000);
            const error = await rejection;

            expect(error).toBeInstanceOf(Error);
            expect(error.message).toContain('Received null or undefined response from server');
            expect(vi.mocked(global.fetch)).toHaveBeenCalledTimes(3);
        } finally {
            vi.useRealTimers();
        }
    });

    it('returns the analysis response from analyzeAnomaly', async () => {
        const analysisResponse = {
            log_id: 'log-1',
            analysis: 'Database connection failures correlate with pool exhaustion.',
            root_cause: 'Connection pool exhausted',
            confidence: 0.92,
            recommended_actions: ['Increase connection pool size']
        };
        global.fetch = vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            statusText: 'OK',
            headers: new Headers({ 'content-type': 'application/json' }),
            json: async () => analysisResponse
        });

        const { api } = await import('./api');
        const result = await api.analyzeAnomaly('log-1');

        expect(result).toEqual(analysisResponse);
        const [url, options] = vi.mocked(global.fetch).mock.calls[0];
        const requestUrl = new URL(String(url));
        expect(requestUrl.pathname).toBe('/api/v1/agent/analyze-anomaly/log-1');
        expect(options?.method).toBe('POST');
    });

    it('throws APIError with response details for analyzeAnomaly HTTP errors', async () => {
        global.fetch = vi.fn().mockResolvedValue({
            ok: false,
            status: 503,
            statusText: 'Service Unavailable',
            headers: new Headers({ 'content-type': 'application/json' }),
            json: async () => ({ detail: 'Analysis service unavailable' })
        });

        const { api } = await import('./api');
        const error = await api.analyzeAnomaly('log-1').catch(caught => caught);

        expect(error).toMatchObject({
            name: 'APIError',
            status: 503,
            statusText: 'Service Unavailable'
        });
        expect(error.data).toMatchObject({
            detail: 'Analysis service unavailable',
            endpoint: '/agent/analyze-anomaly/log-1'
        });
    });

    it('reports malformed JSON from analyzeAnomaly', async () => {
        global.fetch = vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            statusText: 'OK',
            headers: new Headers({ 'content-type': 'application/json' }),
            json: async () => {
                throw new SyntaxError('Unexpected end of JSON input');
            }
        });

        const { api } = await import('./api');

        await expect(api.analyzeAnomaly('log-1')).rejects.toThrow(
            'Network error: Unexpected end of JSON input'
        );
    });
});