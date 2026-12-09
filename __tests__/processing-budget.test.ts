import { describe, it, expect } from 'vitest';
import {
    ProcessingTimeoutError,
    PROCESSING_BUDGET_MS,
    MEDIA_PROCESSING_BUDGET_MS,
    createProcessingBudget,
    isProcessingAbort,
    combineAbortSignals,
} from '../lib/processing-budget';

describe('processing-budget', () => {
    it('exposes 50s default and 240s media processing budgets', () => {
        expect(PROCESSING_BUDGET_MS).toBe(50_000);
        expect(MEDIA_PROCESSING_BUDGET_MS).toBe(240_000);
    });

    it('returns false for provider-style AbortError when budget signal is still live', () => {
        const controller = new AbortController();
        const providerTimeout = new DOMException('aborted', 'AbortError');
        expect(isProcessingAbort(providerTimeout, controller.signal)).toBe(false);
    });

    it('returns true for AbortError when budget signal is aborted', () => {
        const controller = new AbortController();
        controller.abort();
        const providerTimeout = new DOMException('aborted', 'AbortError');
        expect(isProcessingAbort(providerTimeout, controller.signal)).toBe(true);
    });

    it('returns true for ProcessingTimeoutError', () => {
        expect(isProcessingAbort(new ProcessingTimeoutError())).toBe(true);
    });

    it('createProcessingBudget(20) aborts its signal', async () => {
        const budget = createProcessingBudget(20);
        try {
            await new Promise<void>((resolve) => {
                if (budget.signal.aborted) {
                    resolve();
                    return;
                }
                budget.signal.addEventListener('abort', () => resolve(), { once: true });
            });
            expect(budget.signal.aborted).toBe(true);
            expect(budget.signal.reason).toBeInstanceOf(ProcessingTimeoutError);
        } finally {
            budget.clear();
        }
    });

    it('combineAbortSignals(a, b) aborts when either source aborts', () => {
        const a1 = new AbortController();
        const b1 = new AbortController();
        const combined1 = combineAbortSignals(a1.signal, b1.signal);
        expect(combined1.aborted).toBe(false);
        a1.abort();
        expect(combined1.aborted).toBe(true);

        const a2 = new AbortController();
        const b2 = new AbortController();
        const combined2 = combineAbortSignals(a2.signal, b2.signal);
        expect(combined2.aborted).toBe(false);
        b2.abort();
        expect(combined2.aborted).toBe(true);
    });
});
