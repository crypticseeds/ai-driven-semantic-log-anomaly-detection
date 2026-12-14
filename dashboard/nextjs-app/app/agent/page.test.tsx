import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AgentPage from './page';
import { api } from '@/lib/api';
import type { AgentAnalysisStreamEvent, LogEntry } from '@/lib/api';

vi.mock('@/lib/api', async importOriginal => {
    const actual = await importOriginal<typeof import('@/lib/api')>();
    return {
        ...actual,
        api: {
            ...actual.api,
            analyzeAnomaly: vi.fn(),
            getLog: vi.fn(),
            streamAnomalyAnalysis: vi.fn()
        }
    };
});

const log: LogEntry = {
    id: 'log-1',
    timestamp: '2026-12-12T10:00:00Z',
    level: 'ERROR',
    service: 'database',
    message: 'Database connection failed'
};

const mockGetLog = vi.mocked(api.getLog);
const mockAnalyzeAnomaly = vi.mocked(api.analyzeAnomaly);
const mockStream = vi.mocked(api.streamAnomalyAnalysis);

function startAnalysis() {
    fireEvent.change(screen.getByPlaceholderText('Enter log ID...'), {
        target: { value: log.id }
    });
    fireEvent.click(screen.getByRole('button', { name: 'Analyze' }));
}

describe('AgentPage streaming analysis', () => {
    beforeEach(() => {
        mockGetLog.mockReset().mockResolvedValue(log);
        mockAnalyzeAnomaly.mockReset();
        mockStream.mockReset();
        vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('appends tokens and announces progress before the stream completes', async () => {
        let emit!: (event: AgentAnalysisStreamEvent) => void;
        let finish!: () => void;
        const completion = new Promise<void>(resolve => {
            finish = resolve;
        });
        mockStream.mockImplementation((_log, onEvent) => {
            emit = onEvent;
            return completion;
        });

        render(<AgentPage />);
        startAnalysis();
        await waitFor(() => expect(mockStream).toHaveBeenCalledOnce());

        act(() => emit({ type: 'status', message: 'Analyzing log...' }));
        expect(screen.getByRole('status')).toHaveTextContent('Analyzing log...');
        expect(screen.getByRole('progressbar', { name: 'Agent analysis progress' })).toBeInTheDocument();

        act(() => emit({ type: 'token', content: 'Hello' }));
        expect(screen.getByText('Hello')).toBeInTheDocument();
        expect(screen.getByRole('status')).toHaveTextContent('Streaming analysis...');

        act(() => emit({ type: 'token', content: ' world' }));
        expect(screen.getByText('Hello world')).toBeInTheDocument();
        expect(screen.getByRole('status')).toHaveTextContent('2 token updates received');

        await act(async () => {
            emit({ type: 'done' });
            finish();
            await completion;
        });
        await waitFor(() => expect(screen.getByRole('button', { name: 'Analyze' })).toBeEnabled());
        expect(screen.getByRole('status')).toHaveTextContent('Analysis complete');
    }, 15000);

    it('cancels the active stream without showing an error', async () => {
        let requestSignal: AbortSignal | undefined;
        mockStream.mockImplementation((_log, _onEvent, signal) => {
            requestSignal = signal;
            return new Promise<void>((_, reject) => {
                signal?.addEventListener('abort', () => {
                    reject(new DOMException('The request was aborted', 'AbortError'));
                });
            });
        });

        render(<AgentPage />);
        startAnalysis();
        const cancel = await screen.findByRole('button', { name: 'Cancel analysis' });
        fireEvent.click(cancel);

        await waitFor(() => expect(requestSignal?.aborted).toBe(true));
        expect(screen.getByRole('button', { name: 'Analyze' })).toBeEnabled();
        expect(screen.getByRole('status')).toHaveTextContent('Analysis cancelled');
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('keeps partial tokens and shows the server error when the stream fails mid-stream', async () => {
        mockStream.mockImplementation((_log, onEvent) => {
            onEvent({ type: 'token', content: 'Partial analysis' });
            onEvent({ type: 'error', message: 'Analysis stream failed. Please try again.' });
            return Promise.reject(new Error('Analysis stream failed. Please try again.'));
        });

        render(<AgentPage />);
        startAnalysis();

        expect(await screen.findByRole('alert')).toHaveTextContent(
            'Analysis stream failed. Please try again.'
        );
        expect(screen.getByText('Partial analysis')).toBeInTheDocument();
        expect(screen.queryByRole('status')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Analyze' })).toBeEnabled();
    });

    it('ignores late events from a replaced request', async () => {
        const emitters: Array<(event: AgentAnalysisStreamEvent) => void> = [];
        mockStream.mockImplementation((_log, onEvent, signal) => new Promise<void>((_, reject) => {
            emitters.push(onEvent);
            signal?.addEventListener('abort', () => {
                reject(new DOMException('The request was aborted', 'AbortError'));
            });
        }));

        render(<AgentPage />);
        startAnalysis();
        const cancel = await screen.findByRole('button', { name: 'Cancel analysis' });
        fireEvent.click(cancel);
        expect(screen.getByRole('status')).toHaveTextContent('Analysis cancelled');

        startAnalysis();
        await waitFor(() => expect(mockStream).toHaveBeenCalledTimes(2));
        await act(async () => {
            emitters[0]({ type: 'token', content: 'stale' });
            emitters[1]({ type: 'token', content: 'current' });
        });

        expect(screen.getByText('current')).toBeInTheDocument();
        expect(screen.queryByText(/stale/)).not.toBeInTheDocument();
        expect(screen.getByRole('status')).toHaveTextContent('1 token updates received');
    });

    it('aborts the active stream when unmounted', async () => {
        let requestSignal: AbortSignal | undefined;
        mockStream.mockImplementation((_log, _onEvent, signal) => {
            requestSignal = signal;
            return new Promise<void>(() => {});
        });

        const { unmount } = render(<AgentPage />);
        startAnalysis();
        await waitFor(() => expect(mockStream).toHaveBeenCalledOnce());
        unmount();

        expect(requestSignal?.aborted).toBe(true);
    });

    it('shows stream failures', async () => {
        mockStream.mockRejectedValue(new Error('Connection lost'));

        render(<AgentPage />);
        startAnalysis();

        expect(await screen.findByRole('alert')).toHaveTextContent(
            'Analysis failed. Please check your connection.'
        );
        expect(screen.getByRole('button', { name: 'Analyze' })).toBeEnabled();
    });
});
